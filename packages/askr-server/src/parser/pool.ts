import { spawn } from 'node:child_process';
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import {
  ChildAnswerSchema,
  MAX_OUTPUT_BYTES,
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

export interface ParserPoolOptions {
  /** The child entry; the built `parser-child.js` next to this module by default. */
  entry?: string;
  /** The runtime that runs the child; this process's by default. */
  runtime?: string;
  /** Children at once per process (ASKR_PARSER_CONCURRENCY, 5.7). */
  concurrency?: number;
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
  private readonly timeoutMs: number;
  private readonly maxRssBytes: number;
  private readonly requireOomAdjust: boolean;

  constructor(options: ParserPoolOptions = {}) {
    this.entry = options.entry ?? fileURLToPath(new URL('./parser-child.js', import.meta.url));
    this.runtime = options.runtime ?? process.execPath;
    this.concurrency = Math.max(1, options.concurrency ?? 1);
    this.timeoutMs = options.timeoutMs ?? PARSE_TIMEOUT_MS;
    this.maxRssBytes = options.maxRssBytes ?? PARSE_MAX_RSS_BYTES;
    this.requireOomAdjust = options.requireOomAdjust ?? process.platform === 'linux';
  }

  /** Files waiting for a child, beyond those being parsed. */
  get queued(): number {
    return this.waiting.length;
  }

  async parse(bytes: Uint8Array, type: ParserFileType, file: number): Promise<ParseOutcome> {
    if (this.running >= this.concurrency) {
      await new Promise<void>((resolve) => this.waiting.push(resolve));
    }
    this.running += 1;
    try {
      return await this.runChild(bytes, type, file);
    } finally {
      this.running -= 1;
      this.waiting.shift()?.();
    }
  }

  private runChild(bytes: Uint8Array, type: ParserFileType, file: number): Promise<ParseOutcome> {
    return new Promise((resolve) => {
      const child = spawn(this.runtime, [this.entry, type, String(file)], {
        stdio: ['pipe', 'pipe', 'ignore'],
        env: { PATH: process.env.PATH ?? '' },
      });
      let settled = false;
      let output = '';
      let outputBytes = 0;
      const finish = (outcome: ParseOutcome) => {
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
        const answer = ChildAnswerSchema.safeParse(parsed);
        if (!answer.success) {
          finish({ ok: false, reason: 'unreadable' });
          return;
        }
        if (this.requireOomAdjust && !answer.data.oomAdjusted) {
          finish({ ok: false, reason: 'oom_adjust' });
          return;
        }
        finish(
          answer.data.ok
            ? { ok: true, file: answer.data.result }
            : { ok: false, reason: answer.data.error },
        );
      });
      child.stdin.on('error', () => undefined);
      child.stdin.end(Buffer.from(bytes));
    });
  }
}
