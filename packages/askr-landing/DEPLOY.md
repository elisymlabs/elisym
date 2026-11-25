# Deploying the Askr landing page

The landing page is a static page on `https://askr.elisym.network`. It runs no widget and no
demo: the Askr server (`packages/askr-server`) serves `widget.js`, the chat sessions and the
admin on `https://app.askr.elisym.network`, so the landing never shares an origin with the admin
that holds the store's secret key.

The one exception is the storefront, `/s/<slug>`: `vercel.json` rewrites every `/s/` path to one
shell page, `storefront.html`, whose bundle holds the widget and reads the store from
`https://app.askr.elisym.network` (never through a Vercel proxy, so the server's per-IP limits see
the visitor). `/s/` has its own CSP (the Askr API and relay, merchant images over `https:`);
every other path keeps the landing CSP. Only those two header rules may set a CSP, each with exactly
its expected directives. `/storefront` and `/storefront.html` redirect to `/`. A
Vercel deploy that lands before the server has the storefront API is harmless: the shell says the
store has no page yet. `scripts/deploy-checks.ts` holds all of this.

## The Vercel project (once)

| Setting          | Value                                                     |
| ---------------- | --------------------------------------------------------- |
| Git repository   | `elisymlabs/elisym`, production branch `main`             |
| Root Directory   | `packages/askr-landing`                                   |
| Framework Preset | Other (install, build and output come from `vercel.json`) |
| Domain           | `askr.elisym.network` (production)                        |

"Include files outside the Root Directory in the Build Step" stays on: install and build run
from the repository root (the workspace's lockfile and Turborepo live there). No
environment variables.

## After each deploy

```bash
for path in / /privacy /terms-of-service; do
  curl -sI "https://askr.elisym.network$path" | grep -i '^content-security-policy'
done
curl -sI https://askr.elisym.network/terms | grep -i '^location'   # /terms-of-service
```

All three lines must allow scripts, styles, media and connections from `'self'` only, and no frames.

## The legal pages

`/privacy` and `/terms-of-service` are their own HTML pages (`privacy.html`, `terms-of-service.html`,
served without `.html` by `cleanUrls`); the build writes their text into the HTML
(`scripts/prerender.tsx`), so they read in full without their script. The operator's tax number
and postal address are `LEGAL_NIF` and `LEGAL_ADDRESS` in `src/legal.ts`: empty strings are not
shown. When either page changes, change `LEGAL_LAST_UPDATED` there too.
