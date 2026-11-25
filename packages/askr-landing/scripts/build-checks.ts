/**
 * What the deployable landing must hold, as pure functions over the built files
 * and `vercel.json`: `check-build.ts` runs them after `vite build`.
 */

/** A CSP's directive names in order, repeats included. */
function directiveNames(policy: string): string[] {
  return policy
    .split(';')
    .map((part) => part.trim().split(/\s+/)[0]?.toLowerCase() ?? '')
    .filter((name) => name.length > 0);
}

/** A CSP as directive -> sources; a repeated directive keeps its first, as browsers do. */
export function parseCsp(policy: string): Map<string, string[]> {
  const directives = new Map<string, string[]>();
  for (const part of policy.split(';')) {
    const [name, ...sources] = part.trim().split(/\s+/);
    const key = name?.toLowerCase();
    if (key !== undefined && key.length > 0 && !directives.has(key)) {
      directives.set(key, sources);
    }
  }
  return directives;
}

interface HeaderRule {
  source: string;
  headers: { key: string; value: string }[];
}

const CSP_HEADER = 'content-security-policy';

function cspHeaders(rule: HeaderRule): string[] {
  return rule.headers
    .filter((header) => header.key.toLowerCase() === CSP_HEADER)
    .map((header) => header.value);
}

/**
 * Problems with which header rules set a CSP: only the rules for `sources`, one rule each with
 * one CSP. Any other rule that sets one, a second rule for the same source, or a second CSP in a
 * rule would add a policy the checks of each source's own never see.
 */
export function cspRuleProblems(
  vercel: { headers?: HeaderRule[] },
  sources: readonly string[],
): string[] {
  const rules = vercel.headers ?? [];
  const problems = rules
    .filter((rule) => !sources.includes(rule.source) && cspHeaders(rule).length > 0)
    .map((rule) => `a CSP on ${rule.source}: only ${sources.join(' and ')} may set one`);
  for (const source of sources) {
    const own = rules.filter((rule) => rule.source === source);
    if (own.length > 1) {
      problems.push(`${own.length} header rules for ${source}, must be one`);
    }
    const policies = own.flatMap(cspHeaders);
    if (policies.length > 1) {
      problems.push(`${policies.length} CSPs on ${source}, must be one`);
    }
  }
  return problems;
}

/** The CSP the header rule for `source` (by default every path) sets, or `undefined`. */
export function cspOfEveryPath(
  vercel: { headers?: HeaderRule[] },
  source = '/(.*)',
): string | undefined {
  const rule = vercel.headers?.find((candidate) => candidate.source === source);
  return rule === undefined ? undefined : cspHeaders(rule)[0];
}

/** Problems with the headers the rule for `source` (by default every path) must set, by exact value. */
export function headerProblems(
  vercel: { headers?: HeaderRule[] },
  required: Record<string, string>,
  source = '/(.*)',
): string[] {
  const rule = vercel.headers?.find((candidate) => candidate.source === source);
  return Object.entries(required).flatMap(([key, value]) => {
    const found = rule?.headers.find((header) => header.key.toLowerCase() === key.toLowerCase());
    return found?.value === value
      ? []
      : [`${key} on ${source} is "${found?.value ?? '(missing)'}", must be "${value}"`];
  });
}

/**
 * Problems with a CSP that must hold `expected` exactly, directive by directive, and nothing
 * else: a directive not expected (`script-src-elem`, `frame-src`...) could widen what loads.
 */
export function cspProblems(
  policy: string | undefined,
  expected: Record<string, string[]>,
  source = '/(.*)',
): string[] {
  if (policy === undefined) {
    return [`no Content-Security-Policy on ${source}`];
  }
  const directives = parseCsp(policy);
  const names = directiveNames(policy);
  const problems: string[] = [
    ...[...directives.keys()]
      .filter((name) => !Object.hasOwn(expected, name))
      .map((name) => `${name} on ${source} is not allowed`),
    ...[...directives.keys()]
      .filter((name) => names.filter((entry) => entry === name).length > 1)
      .map((name) => `${name} on ${source} is set more than once`),
  ];
  for (const [name, sources] of Object.entries(expected)) {
    const found = directives.get(name);
    if (found === undefined || found.join(' ') !== sources.join(' ')) {
      problems.push(
        `${name} on ${source} is "${found?.join(' ') ?? '(missing)'}", must be "${sources.join(' ')}"`,
      );
    }
  }
  return problems;
}

/** Problems with the built page: inline scripts or styles, or anything loaded from another origin. */
export function htmlProblems(html: string): string[] {
  const problems: string[] = [];
  for (const match of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
    const attributes = match[1] ?? '';
    if (!/\bsrc=/.test(attributes) || (match[2] ?? '').trim().length > 0) {
      problems.push('an inline <script>');
    }
  }
  if (/<style\b|\sstyle=/i.test(html)) {
    problems.push('an inline style');
  }
  // Every tag but a link someone follows (`<a>`): those load nothing.
  const loading = html.replace(/<a\b[^>]*>/gi, '');
  for (const match of loading.matchAll(/\b(?:src|href)=["']?([^"'\s>]+)/gi)) {
    const url = match[1] ?? '';
    if (!url.startsWith('/') || url.startsWith('//')) {
      problems.push(`loads ${url} from another origin`);
    }
  }
  return problems;
}

const EMPTY_ROOT = '<div id="root"></div>';

/** The built page with `markup` inside its empty `#root`; throws when the page has none. */
export function withPrerendered(html: string, markup: string): string {
  if (html.split(EMPTY_ROOT).length !== 2) {
    throw new Error('the page has no single empty #root to prerender into');
  }
  // A function, so a `$` in the markup is never read as a replacement pattern.
  return html.replace(EMPTY_ROOT, () => `<div id="root">${markup}</div>`);
}

/** Problems with how Vercel serves the pages: `/privacy` and `/terms-of-service` need `cleanUrls`. */
export function cleanUrlProblems(vercel: { cleanUrls?: boolean }): string[] {
  return vercel.cleanUrls === true
    ? []
    : ['vercel.json must set cleanUrls: true, or /privacy and /terms-of-service are not served'];
}

/** Problems with the set of built pages: every source page built, and nothing else. */
export function pageSetProblems(
  builtFiles: readonly string[],
  sourceFiles: readonly string[],
): string[] {
  return [
    ...sourceFiles
      .filter((file) => !builtFiles.includes(file))
      .map((file) => `${file} was not built`),
    ...builtFiles
      .filter((file) => !sourceFiles.includes(file))
      .map((file) => `${file} is built but has no source page`),
  ];
}

/** Problems with the built `llms.txt`: it must be there, exactly as the page's constants render it. */
export function llmsTxtProblems(built: string | undefined, expected: string): string[] {
  if (built === undefined) {
    return ['dist/llms.txt was not built'];
  }
  return built === expected ? [] : ['dist/llms.txt differs from renderLlmsTxt()'];
}

/** Problems with a built page's styles: it must link its stylesheet, or it renders unstyled. */
export function stylesheetProblems(html: string): string[] {
  return /<link\b[^>]*\brel=["']?stylesheet\b/i.test(html) ? [] : ['no stylesheet'];
}

interface PathRule {
  source: string;
  destination: string;
}

/** Problems with the rules `vercel.json` must hold exactly, source to destination. */
export function routeProblems(
  rules: readonly PathRule[] | undefined,
  required: readonly PathRule[],
  kind: string,
): string[] {
  return required.flatMap((rule) =>
    rules?.some(
      (candidate) => candidate.source === rule.source && candidate.destination === rule.destination,
    ) === true
      ? []
      : [`no ${kind} ${rule.source} -> ${rule.destination}`],
  );
}
