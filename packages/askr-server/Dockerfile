# syntax=docker/dockerfile:1
# The Askr server (9): gateway, agent workers, admin API and widget.js in one
# service. Build from the repository root:
#   docker build -f packages/askr-server/Dockerfile -t askr-server .
# Run next to Postgres and the relay:
#   docker run -d -e DATABASE_URL=... -e ASKR_MASTER_KEY_FILE=/run/secrets/askr_master_key \
#     -e ASKR_GATEWAY_SECRET=... -e ANTHROPIC_API_KEY=... -e ASKR_MODEL=... \
#     -e ASKR_PRICE_INPUT=... -e ASKR_PRICE_CACHED_INPUT=... -e ASKR_PRICE_CACHE_WRITE=... \
#     -e ASKR_PRICE_OUTPUT=... -e ASKR_TRUST_PROXY=1 -p 8787:8787 askr-server
# ASKR_PUBLIC_BASE (default https://app.askr.elisym.network): the public origin the admin's
# NIP-98 `u` is checked against; set it when the server answers on another host.
# Through OpenRouter instead: ASKR_OPENROUTER_MODEL and OPENROUTER_API_KEY (no ANTHROPIC_API_KEY
# or ASKR_MODEL); ASKR_EFFORT must stay unset then (the server refuses to start otherwise).
# ASKR_OPENROUTER_PROVIDERS is required with it: comma-separated OpenRouter host slugs, each a
# listed US or EU host (OPENROUTER_HOSTS in src/config.ts; a variant like fireworks/us is
# allowed), used with no fallback. China-hosted hosts (deepseek, siliconflow...) and unlisted
# ones refuse to start; so does ASKR_OPENROUTER_PROVIDERS without ASKR_OPENROUTER_MODEL.
# The default model, as evaluated:
#   -e ASKR_OPENROUTER_MODEL=deepseek/deepseek-v4.1-flash \
#   -e ASKR_OPENROUTER_PROVIDERS=together,fireworks,baseten,deepinfra \
#   -e ASKR_PRICE_INPUT=0.3 -e ASKR_PRICE_CACHED_INPUT=0.006 -e ASKR_PRICE_CACHE_WRITE=0.3 \
#   -e ASKR_PRICE_OUTPUT=1.2 -e ASKR_MAX_TOKENS=4096
#   -e ASKR_OPENROUTER_FALLBACKS='anthropic/claude-haiku-5.5|anthropic,amazon-bedrock|0.1|0.01|0.125|0.5;openai/gpt-oss-120b|together,groq|0.15|0.15|0.15|0.6'
# ASKR_OPENROUTER_FALLBACKS (optional): models to fall to, in order, when the main one errors
# (not when it answers), `;`-separated, each model|hosts|input|cached input|cache write|output.
# Every call tries the main model first; a fallback's answer is charged at its own price, and
# each must fit the turn reservation. A fall is logged with its error kind, no content.
# (USD per million tokens at those hosts; with no cache-write price given, set it to the
# input price. 4096 max tokens: a plan answer hit 2048; 8 x 4096 x 1.2 per million is 0.039 USD,
# within the 0.25 reservation.)
# Model turn budget: ASKR_MAX_TOKENS (per model call, thinking included; 2048 by default),
# ASKR_EFFORT (Anthropic: low by default, none for models without effort) and
# ASKR_TURN_RESERVE_USD (0.25 by default). The server refuses to start when 8 calls x
# ASKR_MAX_TOKENS x ASKR_PRICE_OUTPUT exceed the reservation: an Opus-priced model
# ($20 per million output) at the defaults does; lower ASKR_MAX_TOKENS or raise the reserve.
# A turn reserves only what is left of the plan's monthly budget (its only spend limit) when that
# is less; a tier whose monthly budget is below the reservation is warned about at startup.
# Anti-abuse is per visitor: the tier's --messages per chat per day, and ASKR_MESSAGES_PER_IP_PER_DAY
# (100 by default) asks per IPv4 address or IPv6 /56 per UTC day across every chat and store
# (counted under the day the session ticket was issued). Trade-off: visitors behind one NAT or
# sharing one /56 (an office, a carrier-grade NAT) share that limit; raise it if they hit it.
# Self-serve Free (6.1): ASKR_FREE_TIER names the tier (e.g. free; create it first with `tier set`)
# a pending, never-tiered store is put on when its owner chooses Free (the admin's Start on Free,
# or POST /v1/admin/store/plan). ASKR_FREE_PER_DAY (50 by default) caps those activations per
# rolling 24 hours on all instances, ASKR_FREE_MAX_ACTIVE (500 by default) the self-serve stores
# active on that tier. With ASKR_FREE_TIER unset, Free answers free_unavailable and only the
# operator activates stores. To turn Free off, unset all three: a cap set without the tier stops
# the server at startup, and so does any old ASKR_AUTO_TIER* name.
# Paid plans (6.1): ASKR_STRIPE_SECRET_KEY_FILE (a Stripe restricted key: Checkout Sessions,
# Customers and Customer portal write; Subscriptions, Products, Prices and Invoices read) and
# ASKR_STRIPE_WEBHOOK_SECRET_FILE (the webhook endpoint's signing secret), both Docker secret
# files like the master key. Stripe sends checkout.session.completed,
# customer.subscription.created/updated/deleted, invoice.paid and invoice.payment_failed to
# <ASKR_PUBLIC_BASE>/v1/stripe/webhook (API version 2026-10-28.endive). Neither set: billing is
# off, its routes answer billing_unavailable and paid plans go through us; only one set, or an
# empty file, stops the server. Each paid plan needs a tier of the same name (starter, growth,
# pro, scale): a checkout for a missing one is refused, a payment for one is retried by Stripe.
# Operator commands run in the same image:
#   docker run --rm -e DATABASE_URL=... -e ASKR_MASTER_KEY_FILE=... askr-server store list
ARG BUN_IMAGE=oven/bun:1.3.11-slim

# Build stage: compile from source (the widget and the admin are
# devDependencies of the server, so turbo builds them first).
FROM ${BUN_IMAGE} AS build
WORKDIR /app
COPY . .
RUN bun install --frozen-lockfile && bun run build --filter=@elisym/askr-server...

FROM ${BUN_IMAGE} AS runtime
WORKDIR /app

# Connectors read shops through curl (src/connectors/curl-transport.ts), with the system CAs.

# tini as PID 1: `docker stop` reaches the server's SIGTERM handler, which
# gives its leases up before exiting.
RUN apt-get update \
  && apt-get install -y --no-install-recommends tini curl ca-certificates \
  && rm -rf /var/lib/apt/lists/*

COPY package.json bun.lock turbo.json ./
COPY --parents packages/*/package.json ./

RUN bun install --frozen-lockfile --production \
  --filter @elisym/askr-server --filter @elisym/askr-agent --filter @elisym/askr \
  --filter @elisym/commerce --filter @elisym/pay-core

COPY --from=build /app/packages/pay-core/dist packages/pay-core/dist
COPY --from=build /app/packages/commerce/dist packages/commerce/dist
COPY --from=build /app/packages/askr/dist packages/askr/dist
COPY --from=build /app/packages/askr-agent/dist packages/askr-agent/dist
COPY --from=build /app/packages/askr-server/dist packages/askr-server/dist
COPY --from=build /app/packages/askr-widget/dist/widget.js packages/askr-server/widget/widget.js
COPY --from=build /app/packages/askr-admin/dist packages/askr-server/admin

ENV ASKR_WIDGET_FILE=/app/packages/askr-server/widget/widget.js
ENV ASKR_ADMIN_DIR=/app/packages/askr-server/admin
ENV PORT=8787
EXPOSE 8787
USER bun

ENTRYPOINT ["/usr/bin/tini", "--", "bun", "packages/askr-server/dist/main.js"]
