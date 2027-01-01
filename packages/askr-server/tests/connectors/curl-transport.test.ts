import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { type Server, createServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { createGzip, deflateSync, gzipSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { CONNECTOR_USER_AGENT } from '../../src/connectors/constants';
import {
  createCurlTransport,
  curlArgs,
  curlTransport,
  parseHead,
} from '../../src/connectors/curl-transport';
import {
  FetchGuardError,
  type ResolvedAddress,
  type Transport,
  type TransportResponse,
  guardedFetch,
  withCurlFallback,
} from '../../src/connectors/fetch-guard';
import { PUBLIC_IP } from './helpers';

// The same self-signed `shop.test` certificate as the Node transport tests.
const TLS_DIR = join(import.meta.dirname, 'fixtures', 'tls');
const CERT_FILE = join(TLS_DIR, 'shop-test.cert.pem');
const CERT = readFileSync(CERT_FILE, 'utf8');
const KEY = readFileSync(join(TLS_DIR, 'shop-test.key.pem'), 'utf8');
const LOOPBACK: ResolvedAddress = { address: '127.0.0.1', family: 4 };
const BOMB_CAP = 64 * 1024;
const TEXT = 'decoded text '.repeat(50);

interface Seen {
  url: string | undefined;
  host: string | undefined;
  servername: string | undefined;
  remoteAddress: string | undefined;
  userAgent: string | undefined;
  acceptEncoding: string | undefined;
}

let server: Server;
let port = 0;
const seen: Seen[] = [];
let bombProduced = 0;
let tcpConnections = 0;
let streamClosed: Promise<void> = Promise.resolve();
let scratch = '';

function endless(response: ServerResponse, encoding?: string): void {
  response.writeHead(200, {
    'content-type': 'text/plain',
    ...(encoding === undefined ? {} : { 'content-encoding': encoding }),
  });
  const zeros = new Readable({
    read() {
      bombProduced += 64 * 1024;
      this.push(Buffer.alloc(64 * 1024));
    },
  });
  streamClosed = new Promise((resolve) => {
    response.on('close', () => {
      zeros.destroy();
      resolve();
    });
  });
  (encoding === 'gzip' ? zeros.pipe(createGzip()) : zeros).pipe(response);
}

function hang(response: ServerResponse): void {
  response.writeHead(200, { 'content-type': 'text/plain' });
  response.write('start');
  streamClosed = new Promise((resolve) => response.on('close', () => resolve()));
}

function handle(request: IncomingMessage, response: ServerResponse): void {
  const servername: unknown = Reflect.get(request.socket, 'servername');
  seen.push({
    url: request.url,
    host: request.headers.host,
    servername: typeof servername === 'string' ? servername : undefined,
    remoteAddress: request.socket.remoteAddress,
    userAgent: request.headers['user-agent'],
    acceptEncoding: request.headers['accept-encoding'],
  });
  switch (request.url) {
    case '/gzip':
      response.writeHead(200, { 'content-type': 'text/plain', 'content-encoding': 'gzip' });
      return void response.end(gzipSync(TEXT));
    case '/deflate':
      response.writeHead(200, { 'content-type': 'text/plain', 'content-encoding': 'deflate' });
      return void response.end(deflateSync(TEXT));
    case '/limited':
      response.writeHead(429, { 'retry-after': '60', 'x-twice': ['a', 'b'] });
      return void response.end('slow down');
    case '/moved':
      response.writeHead(302, { location: '/elsewhere' });
      return void response.end();
    case '/bomb':
      return endless(response, 'gzip');
    case '/hang':
      return hang(response);
    default:
      response.writeHead(200, { 'content-type': 'text/plain' });
      response.end('hello from the pinned address');
  }
}

beforeAll(async () => {
  server = createServer({ key: KEY, cert: CERT }, handle);
  server.on('connection', () => {
    tcpConnections += 1;
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') {
    throw new Error('the test server has no port');
  }
  port = address.port;
  scratch = mkdtempSync(join(tmpdir(), 'askr-curl-'));
});

afterAll(async () => {
  rmSync(scratch, { recursive: true, force: true });
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

const testTransport = createCurlTransport({ caFile: CERT_FILE });

async function read(response: TransportResponse): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of response.body) {
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString('utf8');
}

function get(
  transport: Transport,
  url: string,
  headers: Record<string, string> = {},
  signal: AbortSignal = AbortSignal.timeout(10_000),
) {
  return transport({
    url: new URL(url),
    address: LOOPBACK,
    headers: { 'accept-encoding': 'gzip, deflate, br', ...headers },
    signal,
  });
}

/** A stand-in curl: a shell script writing `stdout` and `stderr` as given, then exiting with `code`. */
function fakeCurl(name: string, stdout: string, stderr: string, code: number): string {
  const path = join(scratch, name);
  const printf = (text: string): string => `printf '%s' '${text.replace(/'/gu, `'\\''`)}'`;
  writeFileSync(
    path,
    `#!/bin/sh\n${printf(stdout)}\n${printf(stderr)} >&2\nexit ${String(code)}\n`,
  );
  chmodSync(path, 0o755);
  return path;
}

describe('curlTransport (a real TLS connection to a local server)', () => {
  it('connects to the pinned address for a hostname DNS cannot resolve, with our user agent', async () => {
    // `.test` never resolves (RFC 6761): the only way to reach the server is `--connect-to`.
    const response = await get(testTransport, `https://shop.test:${port}/`, {
      'user-agent': CONNECTOR_USER_AGENT,
    });
    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toBe('text/plain');
    expect(await read(response)).toBe('hello from the pinned address');
    const last = seen.at(-1);
    expect(last?.host).toBe(`shop.test:${port}`);
    expect(last?.servername).toBe('shop.test');
    expect(last?.remoteAddress).toBe('127.0.0.1');
    expect(last?.userAgent).toBe(CONNECTOR_USER_AGENT);
    // curl's own Accept-Encoding (what it can decode), not the caller's.
    expect(last?.acceptEncoding).not.toContain('br, ');
  });

  it('still verifies the certificate against the URL hostname, not the pinned address', async () => {
    await expect(get(testTransport, `https://other.test:${port}/`)).rejects.toThrow(
      /certificate|SSL|subject|match/iu,
    );
  });

  it('the production transport trusts only the system store', async () => {
    await expect(get(curlTransport, `https://shop.test:${port}/`)).rejects.toThrow(
      /certificate|SSL|self.signed|verify/iu,
    );
  });

  it.each(['gzip', 'deflate'])('decodes a %s body', async (encoding) => {
    const response = await get(testTransport, `https://shop.test:${port}/${encoding}`);
    expect(await read(response)).toBe(TEXT);
  });

  it('returns a refusal with its headers, repeated ones joined', async () => {
    const response = await get(testTransport, `https://shop.test:${port}/limited`);
    expect(response.status).toBe(429);
    expect(response.headers['retry-after']).toBe('60');
    expect(response.headers['x-twice']).toBe('a, b');
    expect(await read(response)).toBe('slow down');
  });

  it('returns a redirect instead of following it', async () => {
    const before = seen.length;
    const response = await get(testTransport, `https://shop.test:${port}/moved`);
    expect(response.status).toBe(302);
    expect(response.headers['location']).toBe('/elsewhere');
    await read(response);
    expect(seen.slice(before).map((entry) => entry.url)).toEqual(['/moved']);
  });

  it('pins a hostname starting with a dash, which --resolve would read as a removal', async () => {
    const before = tcpConnections;
    const response = await createCurlTransport({ caFile: CERT_FILE })({
      url: new URL(`https://-x.shop.test:${port}/`),
      address: LOOPBACK,
      headers: {},
      signal: AbortSignal.timeout(10_000),
    }).then(
      (answer) => answer,
      (error: unknown) => error,
    );
    // The fixture certificate is for shop.test only: reaching the TLS check proves the connection
    // went to the pinned local server instead of failing DNS.
    expect(response).toBeInstanceOf(Error);
    expect(String(response)).not.toMatch(/resolve host/iu);
    expect(tcpConnections).toBe(before + 1);
  });

  it('refuses a header that would break the curl argument', async () => {
    await expect(
      get(testTransport, `https://shop.test:${port}/`, { 'x-evil': 'a\r\nhost: other' }),
    ).rejects.toThrow(/Refusing to send the header/u);
    await expect(
      get(testTransport, `https://shop.test:${port}/`, { 'x evil': 'a' }),
    ).rejects.toThrow(/Refusing to send the header/u);
  });

  it('rejects at once when the signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      get(testTransport, `https://shop.test:${port}/`, {}, controller.signal),
    ).rejects.toThrow(/aborted/u);
  });
});

describe('guardedFetch over the curl transport', () => {
  /** Stands in for port 443 and a public answer: the guard passes, the connection goes to the local server. */
  const toLocalServer: Transport = (request) => {
    const url = new URL(request.url);
    url.port = String(port);
    return testTransport({ ...request, url, address: LOOPBACK });
  };
  const deps = { resolve: async () => [PUBLIC_IP], transport: toLocalServer };

  it('reads a compressed page whole', async () => {
    const response = await guardedFetch(
      'https://shop.test/gzip',
      { maxBytes: BOMB_CAP, timeoutMs: 10_000 },
      deps,
    );
    expect(response.status).toBe(200);
    expect(response.body).toBe(TEXT);
  });

  it('stops a gzip bomb at maxBytes of decoded data and ends the curl process', async () => {
    bombProduced = 0;
    const started = Date.now();
    const failure = await guardedFetch(
      'https://shop.test/bomb',
      { maxBytes: BOMB_CAP, timeoutMs: 20_000 },
      deps,
    ).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(FetchGuardError);
    expect(failure instanceof FetchGuardError && failure.code).toBe('too_large');
    await streamClosed;
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(bombProduced).toBeLessThan(64 * 1024 * 1024);
  });

  it('times out a body that never ends and drops the connection', async () => {
    const failure = await guardedFetch(
      'https://shop.test/hang',
      { maxBytes: BOMB_CAP, timeoutMs: 1_000 },
      deps,
    ).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(failure instanceof FetchGuardError && failure.code).toBe('timeout');
    await streamClosed;
  });
});

describe('curl process handling (a stand-in curl)', () => {
  const request = (): Parameters<Transport>[0] => ({
    url: new URL('https://shop.test/'),
    address: LOOPBACK,
    headers: {},
    signal: AbortSignal.timeout(10_000),
  });

  it('skips an informational head and reads the final one', async () => {
    const curlPath = fakeCurl(
      'early-hints',
      'HTTP/1.1 103 Early Hints\r\nlink: </a.css>\r\n\r\nHTTP/2 200\r\ncontent-type: text/html\r\n\r\n<p>ok</p>',
      '',
      0,
    );
    const response = await createCurlTransport({ curlPath })(request());
    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toBe('text/html');
    expect(response.headers['link']).toBeUndefined();
    expect(await read(response)).toBe('<p>ok</p>');
  });

  it('rejects with curl error output when it fails before a head', async () => {
    const curlPath = fakeCurl('no-head', '', 'curl: (6) Could not resolve host: shop.test', 6);
    await expect(createCurlTransport({ curlPath })(request())).rejects.toThrow(
      'curl: (6) Could not resolve host: shop.test',
    );
  });

  it('names the exit code when curl fails silently', async () => {
    const curlPath = fakeCurl('silent', '', '', 7);
    await expect(createCurlTransport({ curlPath })(request())).rejects.toThrow(
      'curl exited with code 7',
    );
  });

  it('fails the body when curl breaks off after the head', async () => {
    const curlPath = fakeCurl(
      'cut',
      'HTTP/2 200\r\ncontent-type: text/plain\r\n\r\npart',
      'curl: (92) HTTP/2 stream was not closed cleanly',
      92,
    );
    const response = await createCurlTransport({ curlPath })(request());
    await expect(read(response)).rejects.toThrow('curl: (92) HTTP/2 stream was not closed cleanly');
  });

  it('rejects an unreadable head', async () => {
    const curlPath = fakeCurl('garbage', 'not http\r\n\r\nbody', '', 0);
    await expect(createCurlTransport({ curlPath })(request())).rejects.toThrow(
      /unreadable response head/u,
    );
  });

  it('rejects a head longer than the cap', async () => {
    const curlPath = fakeCurl('long-head', `HTTP/2 200\r\nx: ${'a'.repeat(70 * 1024)}`, '', 0);
    await expect(createCurlTransport({ curlPath })(request())).rejects.toThrow(/too long/u);
  });

  it('reports a missing binary with ENOENT', async () => {
    const failure = await createCurlTransport({ curlPath: join(scratch, 'missing') })(
      request(),
    ).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(failure instanceof Error && Reflect.get(failure, 'code')).toBe('ENOENT');
  });
});

describe('withCurlFallback', () => {
  const request = (): Parameters<Transport>[0] => ({
    url: new URL('https://shop.test/'),
    address: LOOPBACK,
    headers: {},
    signal: AbortSignal.timeout(10_000),
  });
  const answer: TransportResponse = {
    status: 200,
    headers: {},
    body: [],
    discard: () => undefined,
  };

  it('uses the fallback from the first read that finds curl missing, warning once', async () => {
    const missing = createCurlTransport({ curlPath: join(scratch, 'missing') });
    const fallback = vi.fn<Transport>(async () => answer);
    const warn = vi.fn();
    const transport = withCurlFallback(missing, fallback, warn);
    expect(await transport(request())).toBe(answer);
    expect(await transport(request())).toBe(answer);
    expect(fallback).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('passes other curl failures on without falling back', async () => {
    const failing: Transport = async () => {
      throw new Error('curl: (28) Operation timed out');
    };
    const fallback = vi.fn<Transport>(async () => answer);
    const transport = withCurlFallback(failing, fallback, vi.fn());
    await expect(transport(request())).rejects.toThrow('Operation timed out');
    expect(fallback).not.toHaveBeenCalled();
  });
});

describe('curlArgs and parseHead', () => {
  const signal = AbortSignal.timeout(10_000);

  it('reads no config, uses no proxy, allows only https and pins the address', () => {
    const args = curlArgs({
      url: new URL('https://shop.test/products.json?limit=250&page=1'),
      address: PUBLIC_IP,
      headers: { 'user-agent': CONNECTOR_USER_AGENT, 'accept-encoding': 'gzip' },
      signal,
    });
    expect(args[0]).toBe('-q');
    expect(args).toEqual(
      expect.arrayContaining(['--proto', '=https', '--noproxy', '*', '--globoff']),
    );
    expect(args).not.toContain('-L');
    expect(args).not.toContain('--location');
    expect(args[args.indexOf('--connect-to') + 1]).toBe(`::${PUBLIC_IP.address}:443`);
    expect(args).not.toContain('--resolve');
    expect(args).toContain(`user-agent: ${CONNECTOR_USER_AGENT}`);
    expect(args.some((arg) => arg.startsWith('accept-encoding'))).toBe(false);
    expect(args.at(-1)).toBe('https://shop.test/products.json?limit=250&page=1');
  });

  it('brackets an IPv6 address and pins a literal host too', () => {
    const v6: ResolvedAddress = { address: '2606:4700::1', family: 6 };
    for (const url of ['https://shop.test/', 'https://[2606:4700::1]/']) {
      const args = curlArgs({ url: new URL(url), address: v6, headers: {}, signal });
      expect(args[args.indexOf('--connect-to') + 1]).toBe('::[2606:4700::1]:443');
    }
  });

  it('never puts the hostname in the pinning argument, whatever it starts with', () => {
    for (const host of ['-x.shop.test', '+x.shop.test', 'x-.shop.test']) {
      const args = curlArgs({
        url: new URL(`https://${host}/`),
        address: PUBLIC_IP,
        headers: {},
        signal,
      });
      expect(args[args.indexOf('--connect-to') + 1]).toBe(`::${PUBLIC_IP.address}:443`);
      expect(args.filter((arg) => arg.includes(host))).toEqual([`https://${host}/`]);
    }
  });

  it('parses a head and refuses what is not one', () => {
    expect(parseHead('HTTP/1.1 404 Not Found\r\nContent-Type: text/html\r\nbad line')).toEqual({
      status: 404,
      headers: { 'content-type': 'text/html' },
    });
    expect(parseHead('SSH-2.0 hello')).toBeUndefined();
  });
});
