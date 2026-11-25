import { mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { deployProblems } from '../scripts/deploy-checks';
import { renderLlmsTxt } from '../src/llms-txt';

const PACKAGE = process.cwd();
const PAGES = ['index.html', 'privacy.html', 'storefront.html', 'terms-of-service.html'];
const STYLED =
  '<link rel="stylesheet" href="/assets/a.css"><script type="module" src="/assets/a.js"></script>';

let dist = '';
const vercel = () => JSON.parse(readFileSync(join(PACKAGE, 'vercel.json'), 'utf8'));
const problems = (config = vercel()) => deployProblems(dist, config, PAGES);

beforeEach(() => {
  dist = mkdtempSync(join(tmpdir(), 'askr-deploy-'));
  writeFileSync(join(dist, 'index.html'), `${STYLED}<div id="root"></div>`);
  for (const page of ['privacy.html', 'terms-of-service.html']) {
    writeFileSync(join(dist, page), `${STYLED}<div id="root"><h1>Legal</h1></div>`);
  }
  // The storefront is one shell for every store, filled in by its script.
  writeFileSync(join(dist, 'storefront.html'), `${STYLED}<div id="root"></div>`);
  writeFileSync(join(dist, 'llms.txt'), renderLlmsTxt());
});

afterEach(() => rmSync(dist, { recursive: true, force: true }));

describe('the deploy checks', () => {
  it('pass a good dist served by the real vercel.json', () => {
    expect(problems()).toEqual([]);
  });

  it('fail each page problem', () => {
    unlinkSync(join(dist, 'privacy.html'));
    expect(problems()).toContain('privacy.html was not built');
    writeFileSync(join(dist, 'privacy.html'), `${STYLED}<h1>x</h1>`);
    writeFileSync(join(dist, 'terms-of-service.html'), `${STYLED}<h2>x</h2>`);
    expect(problems()).toContain('terms-of-service.html: is not prerendered');
    writeFileSync(join(dist, 'terms-of-service.html'), '<h1>x</h1>');
    expect(problems()).toContain('terms-of-service.html: no stylesheet');
    writeFileSync(join(dist, 'index.html'), `${STYLED}<script>1</script>`);
    expect(problems()).toContain('index.html: an inline <script>');
  });

  it('fail each vercel.json problem', () => {
    const swapped = (from: string, to: string) =>
      JSON.parse(JSON.stringify(vercel()).replace(from, to));
    expect(problems({ ...vercel(), cleanUrls: false }).length).toBeGreaterThan(0);
    expect(problems(swapped("default-src 'none'", "default-src 'self'")).length).toBeGreaterThan(0);
    expect(problems(swapped('"no-referrer"', '"origin"')).length).toBeGreaterThan(0);
    expect(problems(swapped('"nosniff"', '"sniff"')).length).toBeGreaterThan(0);
  });

  it('serve the storefront under its own CSP, only through /s/ (2.1)', () => {
    const swapped = (from: string, to: string) =>
      JSON.parse(JSON.stringify(vercel()).replace(from, to));
    expect(problems(swapped('img-src https: data:', 'img-src *'))).toContain(
      'img-src on /s/(.*) is "*", must be "https: data:"',
    );
    expect(
      problems(
        swapped('wss://relay.elisym.network', 'wss://relay.elisym.network https://evil.example'),
      ),
    ).toHaveLength(1);
    // The landing keeps admitting no other origin.
    expect(
      problems(swapped("connect-src 'self'", 'connect-src https://app.askr.elisym.network')),
    ).toHaveLength(1);
    expect(problems(swapped('/((?!s/).*)', '/(.*)')).length).toBeGreaterThan(0);
    expect(problems({ ...vercel(), rewrites: [] })).toEqual([
      'no rewrite /s/:path* -> /storefront.html',
    ]);
    expect(problems(swapped('"/storefront.html"', '"/other.html"'))).toEqual([
      'no redirect /storefront.html -> /',
    ]);
  });

  const STOREFRONT_RULE = '/s/(.*)';
  /** The real vercel.json with the header rules changed by `change`. */
  function withHeaders(change: (rules: HeaderRule[]) => HeaderRule[]) {
    const config = vercel();
    return { ...config, headers: change(config.headers) };
  }
  interface HeaderRule {
    source: string;
    headers: { key: string; value: string }[];
  }
  const cspOf = (rules: HeaderRule[], source: string) =>
    rules.find((rule) => rule.source === source)?.headers[0]?.value ?? '';
  const withCsp = (rules: HeaderRule[], source: string, value: string) =>
    rules.map((rule) =>
      rule.source === source
        ? { ...rule, headers: [{ key: 'Content-Security-Policy', value }] }
        : rule,
    );

  it('fail a directive the storefront CSP does not expect, or one set twice (F1)', () => {
    const appended = withHeaders((rules) =>
      withCsp(
        rules,
        STOREFRONT_RULE,
        `${cspOf(rules, STOREFRONT_RULE)}; script-src-elem https: 'unsafe-inline'; frame-src *`,
      ),
    );
    expect(problems(appended)).toEqual([
      'script-src-elem on /s/(.*) is not allowed',
      'frame-src on /s/(.*) is not allowed',
    ]);
    // A browser takes the first of a repeated directive: a widening one first is not hidden.
    const repeated = withHeaders((rules) =>
      withCsp(rules, STOREFRONT_RULE, `script-src *; ${cspOf(rules, STOREFRONT_RULE)}`),
    );
    expect(problems(repeated)).toEqual([
      'script-src on /s/(.*) is set more than once',
      `script-src on /s/(.*) is "*", must be "'self'"`,
    ]);
    // Names are case-insensitive: `Script-Src` after `script-src` is the same directive again.
    const cased = withHeaders((rules) =>
      withCsp(rules, STOREFRONT_RULE, `${cspOf(rules, STOREFRONT_RULE)}; Script-Src *`),
    );
    expect(problems(cased)).toEqual(['script-src on /s/(.*) is set more than once']);
    const landing = withHeaders((rules) =>
      withCsp(rules, '/((?!s/).*)', `${cspOf(rules, '/((?!s/).*)')}; worker-src *`),
    );
    expect(problems(landing)).toEqual(['worker-src on /((?!s/).*) is not allowed']);
  });

  it('fail any other rule that sets a CSP, and a second rule or CSP for the two (F1)', () => {
    const extra = (source: string, key = 'Content-Security-Policy') =>
      withHeaders((rules) => [...rules, { source, headers: [{ key, value: 'default-src *' }] }]);
    const only = 'only /((?!s/).*) and /s/(.*) may set one';
    expect(problems(extra('/s/:path*'))).toEqual([`a CSP on /s/:path*: ${only}`]);
    expect(problems(extra('/(.*)', 'content-security-policy'))).toEqual([
      `a CSP on /(.*): ${only}`,
    ]);
    expect(problems(extra(STOREFRONT_RULE))).toEqual([
      '2 header rules for /s/(.*), must be one',
      '2 CSPs on /s/(.*), must be one',
    ]);
    const twoInOne = withHeaders((rules) =>
      rules.map((rule) =>
        rule.source === STOREFRONT_RULE
          ? {
              ...rule,
              headers: [...rule.headers, { key: 'Content-Security-Policy', value: 'img-src *' }],
            }
          : rule,
      ),
    );
    expect(problems(twoInOne)).toEqual(['2 CSPs on /s/(.*), must be one']);
    // A rule for the same paths that sets no CSP is still a second rule for them.
    expect(
      problems(
        withHeaders((rules) => [
          ...rules,
          { source: STOREFRONT_RULE, headers: [{ key: 'X-Frame-Options', value: 'DENY' }] },
        ]),
      ),
    ).toEqual(['2 header rules for /s/(.*), must be one']);
  });

  it('fail a storefront CSP that is missing, or without object-src', () => {
    const missing = withHeaders((rules) =>
      rules.map((rule) => (rule.source === STOREFRONT_RULE ? { ...rule, headers: [] } : rule)),
    );
    expect(problems(missing)).toEqual(['no Content-Security-Policy on /s/(.*)']);
    const swapped = JSON.parse(
      JSON.stringify(vercel()).replace(
        "form-action 'none'; base-uri 'none'; object-src 'none'",
        "form-action 'none'; base-uri 'none'",
      ),
    );
    expect(problems(swapped)).toEqual([`object-src on /s/(.*) is "(missing)", must be "'none'"`]);
  });

  it('fail a missing /storefront redirect, and a rewrite to anywhere but the shell', () => {
    const config = vercel();
    expect(
      problems({
        ...config,
        redirects: config.redirects.filter(
          (rule: { source: string }) => rule.source !== '/storefront',
        ),
      }),
    ).toEqual(['no redirect /storefront -> /']);
    expect(
      problems({
        ...config,
        rewrites: [{ source: '/s/:path*', destination: '/index.html' }],
      }),
    ).toEqual(['no rewrite /s/:path* -> /storefront.html']);
  });
});
