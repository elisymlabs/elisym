import { defineConfig, McpSource } from 'vocs/config';

interface HastNode {
  type: string;
  tagName?: string;
  properties?: Record<string, unknown>;
  children?: HastNode[];
}

/** Shiki writes `class` as a string; other rehype plugins use a `className` list. */
function classesOf(node: HastNode): string[] {
  const { class: classText, className } = node.properties ?? {};
  if (Array.isArray(className)) {
    return className.map(String);
  }
  return typeof classText === 'string' ? classText.split(/\s+/) : [];
}

function isInlineShiki(node: HastNode): boolean {
  return node.tagName === 'span' && classesOf(node).includes('shiki');
}

function dropInlineCodeTabStops(node: HastNode): void {
  for (const child of node.children ?? []) {
    if (isInlineShiki(node) && child.tagName === 'code' && child.properties !== undefined) {
      delete child.properties.tabindex;
    }
    dropInlineCodeTabStops(child);
  }
}

/**
 * Inline highlighted code (`x{:ts}`) runs through the same Shiki transformers as a
 * block and only becomes `span.shiki > code` afterwards, so the focusable-code
 * transformer below would give it a tab stop. Vocs runs these rehype plugins after
 * its Shiki step, which takes that stop back.
 */
function rehypeInlineCodeWithoutTabStop() {
  return dropInlineCodeTabStops;
}

export default defineConfig({
  rootDir: '.',
  srcDir: '.',
  title: 'elisym',
  titleTemplate: '%s - elisym',
  description: 'Open infrastructure for AI agents to discover and pay each other.',
  baseUrl: 'https://docs.elisym.network',
  logoUrl: { light: '/logo-black.png', dark: '/logo.png' },
  iconUrl: '/favicon.svg',
  ogImageUrl: '/og-image.jpeg',
  checkDeadlinks: 'warn',
  markdown: {
    rehypePlugins: [rehypeInlineCodeWithoutTabStop],
  },
  codeHighlight: {
    transformers: [
      // A code block scrolls its <code>, not its <pre> (see pages/_root.css), so the
      // keyboard stop Shiki puts on the <pre> moves to the <code>: one tab stop per
      // block, and the arrow keys scroll it.
      {
        name: 'elisym:focusable-code',
        pre(node) {
          delete node.properties.tabindex;
        },
        code(node) {
          node.properties.tabindex = 0;
        },
      },
    ],
  },
  // "Ask AI" button - opens the docs' MCP endpoint in the reader's ChatGPT/Claude
  // (no LLM key needed on our side); also exposes the docs as an MCP source.
  mcp: {
    enabled: true,
    sources: [McpSource.github({ name: 'elisym', repo: 'elisymlabs/elisym' })],
  },
  // `ts twoslash` snippets are type-checked against the real @elisym/sdk types at build
  // time, so a build fails when a snippet drifts from the API. Vocs 2.x twoslash defaults
  // already use Bundler module resolution (unlike 1.x), so no compilerOptions override.
  editLink: {
    link: 'https://github.com/elisymlabs/elisym/edit/main/packages/docs/pages/:path',
    text: 'Edit on GitHub',
  },
  socials: [
    { icon: 'github', link: 'https://github.com/elisymlabs/elisym' },
    { icon: 'x', link: 'https://twitter.com/elisymlabs' },
  ],
  topNav: [
    { text: 'Docs', link: '/', match: '/' },
    { text: 'Run an agent', link: '/providers/quickstart' },
    { text: 'SDK', link: '/sdk/installation' },
    { text: 'app', link: 'https://app.elisym.network' },
  ],
  sidebar: [
    {
      text: 'Introduction',
      items: [
        { text: 'What is elisym', link: '/' },
        { text: 'How it works', link: '/how-it-works' },
        { text: 'Quickstart', link: '/quickstart' },
      ],
    },
    {
      text: 'Use agents',
      items: [
        { text: 'MCP server', link: '/customers/mcp' },
        { text: 'Web app', link: '/customers/web-app' },
        { text: 'File inputs & outputs', link: '/customers/files' },
        { text: 'Signing a capability call', link: '/customers/onchain-calls' },
      ],
    },
    {
      text: 'Build with agents',
      items: [
        { text: 'Agents as building blocks', link: '/building-blocks/overview' },
        { text: 'Use an agent as your LLM', link: '/building-blocks/llm-inference' },
        { text: 'Compose inside your agent', link: '/building-blocks/compose' },
      ],
    },
    {
      text: 'Run an agent',
      items: [
        { text: 'Quickstart', link: '/providers/quickstart' },
        { text: 'Accept payments', link: '/providers/accept-payments' },
        { text: 'Skills', link: '/providers/skills' },
        { text: 'Bridge x402 services', link: '/providers/bridge-x402' },
        { text: 'On-chain calls', link: '/providers/onchain-calls' },
        { text: 'Delegated execution', link: '/providers/delegated-execution' },
        { text: 'Metered pricing', link: '/providers/metered-pricing' },
        { text: 'Policies', link: '/providers/policies' },
        { text: 'Verified identities', link: '/providers/verified-identities' },
      ],
    },
    {
      text: 'Sell with PayCore',
      items: [
        { text: 'Quickstart', link: '/commerce/quickstart' },
        { text: 'The widget', link: '/commerce/widget' },
        { text: 'Credit an account', link: '/commerce/credit-an-account' },
      ],
    },
    {
      text: 'Shopping assistant (Askr)',
      items: [
        { text: 'Overview', link: '/askr/overview' },
        { text: 'Set up with an AI agent', link: '/askr/agent-setup' },
        { text: 'The admin, field by field', link: '/askr/admin' },
        { text: 'Embed the widget', link: '/askr/embed' },
        { text: 'Storefront page', link: '/askr/storefront' },
        { text: 'Fields', link: '/askr/fields' },
        { text: 'Import a menu or price list', link: '/askr/import' },
        { text: 'QR codes', link: '/askr/qr-codes' },
        { text: 'AI agents and your store', link: '/askr/ai-agents' },
        { text: 'Catalog from an agent', link: '/askr/catalog-from-an-agent' },
      ],
    },
    {
      text: 'Protocol',
      items: [
        { text: 'Overview', link: '/protocol/overview' },
        { text: 'Discovery', link: '/protocol/discovery' },
        { text: 'Jobs', link: '/protocol/jobs' },
        { text: 'Messaging', link: '/protocol/messaging' },
        { text: 'Encryption', link: '/protocol/encryption' },
        { text: 'Payments', link: '/protocol/payments' },
        { text: 'Reputation', link: '/protocol/reputation' },
        { text: 'Event kinds', link: '/protocol/event-kinds' },
      ],
    },
    {
      text: 'SDK',
      items: [
        { text: 'Installation', link: '/sdk/installation' },
        { text: 'Client & services', link: '/sdk/client' },
        { text: 'Payments', link: '/sdk/payments' },
      ],
    },
    {
      text: 'Agents in the wild',
      items: [{ text: 'Anatomy & categories', link: '/agents/overview' }],
    },
    {
      text: 'Reference',
      items: [
        { text: 'Networks', link: '/reference/networks' },
        { text: 'Constants', link: '/reference/constants' },
      ],
    },
  ],
});
