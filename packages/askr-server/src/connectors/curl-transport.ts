import { spawn } from 'node:child_process';
import type { Transport, TransportRequest, TransportResponse } from './fetch-guard';

/** The response head may be at most this long; a longer one fails the read. */
const MAX_HEAD_BYTES = 64 * 1024;
/** Only this much of curl's error output is kept for the message. */
const MAX_STDERR_BYTES = 4 * 1024;
const HEAD_END = Buffer.from('\r\n\r\n');
const STATUS_LINE_RE = /^HTTP\/[\d.]+ (\d{3})/u;
/** Header names and values are passed to curl as `-H` arguments: no line breaks or colons out of place. */
const HEADER_NAME_RE = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/u;
const HEADER_VALUE_RE = /^[^\r\n\0]*$/u;

export interface CurlTransportOptions {
  /** The curl binary; `curl` from PATH by default. */
  curlPath?: string;
  /**
   * A CA bundle file replacing the system trust store. Tests only (a local TLS server with a
   * fixture certificate); production never sets it.
   */
  caFile?: string;
}

interface Head {
  status: number;
  headers: Record<string, string | undefined>;
}

function hostForConnect(address: TransportRequest['address']): string {
  return address.family === 6 ? `[${address.address}]` : address.address;
}

function headerArgs(headers: Record<string, string>): string[] {
  const args: string[] = [];
  for (const [name, value] of Object.entries(headers)) {
    // curl decodes with --compressed (the encodings it was built with), so it sends its own
    // Accept-Encoding; the decoded body is what the caller caps, as with the Node transport.
    if (name.toLowerCase() === 'accept-encoding') {
      continue;
    }
    if (!HEADER_NAME_RE.test(name) || !HEADER_VALUE_RE.test(value)) {
      throw new Error(`Refusing to send the header ${JSON.stringify(name)}`);
    }
    args.push('--header', `${name}: ${value}`);
  }
  return args;
}

/** The curl arguments for one GET: no config file, no proxy, https only, no redirects followed. */
export function curlArgs(request: TransportRequest, options: CurlTransportOptions = {}): string[] {
  const { url, address } = request;
  const port = url.port === '' ? '443' : url.port;
  return [
    // `-q` must come first: it stops curl from reading a .curlrc.
    '-q',
    '--silent',
    '--show-error',
    '--globoff',
    '--proto',
    '=https',
    '--noproxy',
    '*',
    '--compressed',
    // The head goes to stdout before the body; redirects are returned, not followed (no -L).
    '--dump-header',
    '-',
    '--output',
    '-',
    // The connection goes to the checked address and nowhere else (no second DNS lookup).
    // `--connect-to` with an empty source matches any host, so the hostname is never parsed
    // here (`--resolve` reads a leading `-`, `+` or `*` in it as syntax, not as a name).
    '--connect-to',
    `::${hostForConnect(address)}:${port}`,
    ...(options.caFile === undefined ? [] : ['--cacert', options.caFile]),
    ...headerArgs(request.headers),
    '--url',
    url.toString(),
  ];
}

/** One head block (`HTTP/x status` and its headers), or undefined when it is not one. */
export function parseHead(block: string): Head | undefined {
  const [statusLine = '', ...lines] = block.split('\r\n');
  const match = STATUS_LINE_RE.exec(statusLine);
  if (!match?.[1]) {
    return undefined;
  }
  const headers: Record<string, string | undefined> = {};
  for (const line of lines) {
    const colon = line.indexOf(':');
    if (colon <= 0) {
      continue;
    }
    const name = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    const previous = headers[name];
    headers[name] = previous === undefined ? value : `${previous}, ${value}`;
  }
  return { status: Number(match[1]), headers };
}

/**
 * The curl transport: each read is a `curl` process pinned to the checked address with
 * `--connect-to`, so the DNS answer that passed the check is the one connected to. TLS verifies the
 * certificate against the URL's hostname (SNI is the hostname), with the system trust store.
 *
 * Why curl: some shops' bot protection (Shopify's storefronts among them) answers 429 to the
 * Bun runtime's own TLS client on server addresses, while curl with the same honest user agent
 * from the same address is answered. The guards stay in `guardedFetch` and this transport.
 */
export function createCurlTransport(options: CurlTransportOptions = {}): Transport {
  return (request) =>
    new Promise<TransportResponse>((resolve, reject) => {
      let args: string[];
      try {
        args = curlArgs(request, options);
      } catch (error) {
        reject(error);
        return;
      }
      // Only PATH: no proxy, CA or key-log variables reach curl.
      const child = spawn(options.curlPath ?? 'curl', args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { PATH: process.env['PATH'] ?? '/usr/bin:/bin' },
      });
      let stderr = '';
      let spawnError: Error | undefined;
      let discarded = false;
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk: string) => {
        if (stderr.length < MAX_STDERR_BYTES) {
          stderr += chunk.slice(0, MAX_STDERR_BYTES - stderr.length);
        }
      });
      const exited = new Promise<number | null>((settle) => {
        child.on('error', (error) => {
          spawnError = error;
          settle(null);
        });
        child.on('close', (code) => settle(code));
      });
      const kill = (): void => {
        discarded = true;
        child.stdout.destroy();
        child.kill('SIGKILL');
      };
      const onAbort = (): void => {
        kill();
        reject(new Error('The request was aborted'));
      };
      if (request.signal.aborted) {
        onAbort();
        return;
      }
      request.signal.addEventListener('abort', onAbort, { once: true });

      const failure = async (): Promise<Error> => {
        const code = await exited;
        if (spawnError !== undefined) {
          return spawnError;
        }
        const message = stderr.trim();
        return new Error(message === '' ? `curl exited with code ${String(code)}` : message);
      };

      const stdout = child.stdout[Symbol.asyncIterator]() as AsyncIterator<Buffer>;

      async function* body(rest: Buffer): AsyncGenerator<Uint8Array> {
        try {
          if (rest.byteLength > 0) {
            yield rest;
          }
          for (;;) {
            const step = await stdout.next();
            if (step.done) {
              break;
            }
            yield step.value;
          }
          const code = await exited;
          if (!discarded && code !== 0) {
            throw await failure();
          }
        } finally {
          request.signal.removeEventListener('abort', onAbort);
        }
      }

      async function readHead(): Promise<void> {
        let pending = Buffer.alloc(0);
        for (;;) {
          const end = pending.indexOf(HEAD_END);
          if (end >= 0) {
            const head = parseHead(pending.subarray(0, end).toString('latin1'));
            if (head === undefined) {
              throw new Error('curl returned an unreadable response head');
            }
            pending = pending.subarray(end + HEAD_END.byteLength);
            // An informational answer (100, 103) is followed by the real one.
            if (head.status >= 100 && head.status < 200) {
              continue;
            }
            resolve({ ...head, body: body(pending), discard: kill });
            return;
          }
          if (pending.byteLength > MAX_HEAD_BYTES) {
            throw new Error('The response head is too long');
          }
          const step = await stdout.next();
          if (step.done) {
            throw await failure();
          }
          pending = Buffer.concat([pending, step.value]);
        }
      }

      readHead().catch((error: unknown) => {
        request.signal.removeEventListener('abort', onAbort);
        kill();
        reject(error);
      });
    });
}

export const curlTransport: Transport = createCurlTransport();
