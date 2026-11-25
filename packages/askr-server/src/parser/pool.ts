import { execFile, spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import type { ZodType } from 'zod';
import type { EncodedMedia } from '../media/media';
import {
  ChildAnswerSchema,
  type ChildTask,
  MAX_OUTPUT_BYTES,
  MediaAnswerSchema,
  type ParsedFile,
  type ParserFileType,
} from './protocol';

/** A file's parse may take this long (5.7). */
export const PARSE_TIMEOUT_MS = 30_000;
/** A child above this resident memory is killed (5.7). */
export const PARSE_MAX_RSS_BYTES = 512 * 1024 * 1024;
const WATCH_EVERY_MS = 250;

export type ParseOutcome =
  | { ok: true; file: ParsedFile }
  | {
      ok: false;
      /** `timeout`, `memory`, `oom_adjust` (the child could not offer itself to the OOM killer), or the child's own reason. */
      reason: string;
    };

/** A child's answer of the agreed shape, or why there is none. */
type ChildOutcome<Answer> = { ok: true; value: Answer } | { ok: false; reason: string };

/** Every slot taken and `maxWaiting` files already waiting: the caller answers busy. */
export class ParserBusyError extends Error {
  constructor() {
    super('every parser is busy');
    this.name = 'ParserBusyError';
  }
}

/** The environment a child runs with: `PATH` only, never the server's secrets. */
export function childEnv(): Record<string, string> {
  return { PATH: process.env.PATH ?? '' };
}

export interface ParserPoolOptions {
  /** The child entry; the built `parser-child.js` next to this module by default. */
  entry?: string;
  /** The runtime that runs the child; this process's by default. */
  runtime?: string;
  /** Children at once per process (ASKR_PARSER_CONCURRENCY, 5.7). */
  concurrency?: number;
  /** Files that may wait for a slot; past it `ParserBusyError` is thrown. Unbounded by default. */
  maxWaiting?: number;
  timeoutMs?: number;
  maxRssBytes?: number;
  /**
   * Refuse a child's output when it could not set its OOM score: on Linux, where the server runs,
   * so under memory pressure the kernel kills a parser, never the server (N15).
   */
  requireOomAdjust?: boolean;
}

/** Resident memory of a process in bytes, or undefined once it is gone. */
async function rssOf(pid: number): Promise<number | undefined> {
  if (process.platform === 'linux') {
    try {
      const status = await readFile(`/proc/${pid}/status`, 'utf8');
      const kilobytes = /^VmRSS:\s+(\d+)\s+kB$/mu.exec(status)?.[1];
      return kilobytes === undefined ? undefined : Number(kilobytes) * 1024;
    } catch {
      return undefined;
    }
  }
  return new Promise((resolve) => {
    execFile('ps', ['-o', 'rss=', '-p', String(pid)], (error, stdout) => {
      const kilobytes = Number(stdout.trim());
      resolve(error || !Number.isFinite(kilobytes) ? undefined : kilobytes * 1024);
    });
  });
}

/**
 * Untrusted files parsed in child processes (5.7, N2, N15): at most `concurrency` at once, the
 * rest queued in order; each child gets 30 s and is killed above 512 MB resident memory (polled
 * every 250 ms), and its output is read only as one JSON line of the agreed shape.
 */
export class ParserPool {
  private running = 0;
  private readonly waiting: (() => void)[] = [];
  private readonly entry: string;
  private readonly runtime: string;
  private readonly concurrency: number;
  private readonly maxWaiting: number;
  private readonly timeoutMs: number;
  private readonly maxRssBytes: number;
  private readonly requireOomAdjust: boolean;

  constructor(options: ParserPoolOptions = {}) {
    this.entry = options.entry ?? fileURLToPath(new URL('./parser-child.js', import.meta.url));
    this.runtime = options.runtime ?? process.execPath;
    this.concurrency = Math.max(1, options.concurrency ?? 1);
    this.maxWaiting = Math.max(0, options.maxWaiting ?? Number.POSITIVE_INFINITY);
    this.timeoutMs = options.timeoutMs ?? PARSE_TIMEOUT_MS;
    this.maxRssBytes = options.maxRssBytes ?? PARSE_MAX_RSS_BYTES;
    this.requireOomAdjust = options.requireOomAdjust ?? process.platform === 'linux';
  }

  /** Files waiting for a child, beyond those being parsed. */
  get queued(): number {
    return this.waiting.length;
  }

  /** Children running now: never more than `concurrency`. */
  get active(): number {
    return this.running;
  }

  async parse(bytes: Uint8Array, type: ParserFileType, file: number): Promise<ParseOutcome> {
    const answer = await this.withSlot(() => this.runChild(bytes, type, file, ChildAnswerSchema));
    if (!answer.ok) {
      return answer;
    }
    return answer.value.ok
      ? { ok: true, file: answer.value.result }
      : { ok: false, reason: answer.value.error };
  }

  /**
   * Re-encode a media image in a child (5.6, 5.7, N15): a hostile image is decoded there, never
   * in the server. Undefined for anything that is not a readable image within the caps; throws
   * `ParserBusyError` when its queue is full.
   */
  async encodeMedia(bytes: Uint8Array): Promise<EncodedMedia | undefined> {
    const answer = await this.withSlot(() => this.runChild(bytes, 'media', 0, MediaAnswerSchema));
    if (!answer.ok || !answer.value.ok) {
      return undefined;
    }
    const { data, width, height } = answer.value.media;
    return { data: new Uint8Array(Buffer.from(data, 'base64')), width, height };
  }

  /**
   * Run `work` in one of the `concurrency` slots, in order. A finished job hands its slot straight
   * to the next waiter, so a caller arriving in between never finds a slot free that is promised.
   * With every slot taken and `maxWaiting` already waiting, `ParserBusyError`.
   */
  private async withSlot<Result>(work: () => Promise<Result>): Promise<Result> {
    if (this.running >= this.concurrency && this.waiting.length >= this.maxWaiting) {
      throw new ParserBusyError();
    }
    if (this.running >= this.concurrency) {
      // Woken with the slot already counted for it.
      await new Promise<void>((resolve) => this.waiting.push(resolve));
    } else {
      this.running += 1;
    }
    try {
      return await work();
    } finally {
      const next = this.waiting.shift();
      if (next === undefined) {
        this.running -= 1;
      } else {
        next();
      }
    }
  }

  private runChild<Answer extends { oomAdjusted: boolean }>(
    bytes: Uint8Array,
    task: ChildTask,
    file: number,
    schema: ZodType<Answer>,
  ): Promise<ChildOutcome<Answer>> {
    return new Promise((resolve) => {
      // The child gets no secret of the server: its path to find nothing else, and nothing more.
      const child = spawn(this.runtime, [this.entry, task, String(file)], {
        stdio: ['pipe', 'pipe', 'ignore'],
        env: childEnv(),
      });
      let settled = false;
      let output = '';
      let outputBytes = 0;
      const finish = (outcome: ChildOutcome<Answer>) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        clearInterval(watchdog);
        if (child.exitCode === null && child.signalCode === null) {
          child.kill('SIGKILL');
        }
        resolve(outcome);
      };
      const timer = setTimeout(() => finish({ ok: false, reason: 'timeout' }), this.timeoutMs);
      const watchdog = setInterval(() => {
        const pid = child.pid;
        if (pid === undefined) {
          return;
        }
        void rssOf(pid).then((rss) => {
          if (rss !== undefined && rss > this.maxRssBytes) {
            finish({ ok: false, reason: 'memory' });
          }
        });
      }, WATCH_EVERY_MS);
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => {
        outputBytes += Buffer.byteLength(chunk, 'utf8');
        if (outputBytes > MAX_OUTPUT_BYTES + 1024) {
          finish({ ok: false, reason: 'too_large' });
          return;
        }
        output += chunk;
      });
      child.on('error', () => finish({ ok: false, reason: 'spawn_failed' }));
      child.on('close', () => {
        let parsed: unknown;
        try {
          parsed = JSON.parse(output.trim());
        } catch {
          finish({ ok: false, reason: 'unreadable' });
          return;
        }
        const answer = schema.safeParse(parsed);
        if (!answer.success) {
          finish({ ok: false, reason: 'unreadable' });
          return;
        }
        if (this.requireOomAdjust && !answer.data.oomAdjusted) {
          finish({ ok: false, reason: 'oom_adjust' });
          return;
        }
        finish({ ok: true, value: answer.data });
      });
      child.stdin.on('error', () => undefined);
      child.stdin.end(Buffer.from(bytes));
    });
  }
}
