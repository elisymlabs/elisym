# Deploying the PayCore server

One image (`packages/paycore-server/Dockerfile`) runs the server and the operator CLI. The server runs every hosted store's node in one process: each store it leases in Postgres gets its own relay pool and control queue, and its ledger lives in the `ledgers` row. Several instances may share one database: each store is served by one lease holder at a time.

Build from the repository root (`docker build` is not run in CI):

```bash
docker build -f packages/paycore-server/Dockerfile -t paycore-server .
```

## Settings

Read once at startup (`src/config.ts`); a bad value stops the process before anything starts. An empty variable counts as unset.

| Variable                                                    | Required | Meaning                                                                                                                                                                                                                                                                                                                                                                                          |
| ----------------------------------------------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `DATABASE_URL`                                              | yes      | Postgres connection string. Migrations run at startup (and before CLI commands other than `stats`).                                                                                                                                                                                                                                                                                              |
| `PAYCORE_MASTER_KEY_FILE`                                   | one of   | Path of the master key file (a Docker secret). Preferred.                                                                                                                                                                                                                                                                                                                                        |
| `PAYCORE_MASTER_KEY`                                        | one of   | The master key itself. Never both.                                                                                                                                                                                                                                                                                                                                                               |
| `PAYCORE_PUBLIC_BASE`                                       | yes      | The public origin (and path) the admin API answers on; NIP-98 `u` is checked against it. `https:`, or `http:` on localhost only. A trailing slash is ignored.                                                                                                                                                                                                                                    |
| `PORT`                                                      | no       | HTTP port, default `8790`.                                                                                                                                                                                                                                                                                                                                                                       |
| `PAYCORE_TRUST_PROXY`                                       | no       | `1` behind our proxy: the client address is the last `X-Forwarded-For` hop (rate limits). `0` or unset: the socket address.                                                                                                                                                                                                                                                                      |
| `PAYCORE_INBOX_RELAYS`                                      | no       | Comma-separated allowlist of inbox relays hosted stores may name (`wss:` on a public DNS name). Default `wss://relay.elisym.network`. A stored relay outside it is never connected to.                                                                                                                                                                                                           |
| `PAYCORE_OPERATOR`                                          | no       | The `operator` tag of every hosted store's 30490: a lowercase DNS name. Default: the host of `PAYCORE_PUBLIC_BASE`.                                                                                                                                                                                                                                                                              |
| `PAYCORE_REQUIRED_RELAY`                                    | no       | The offer relay every hosted store's newest events are mirrored to (a sweep every 15 min copies the exact signed events the default relays serve and it lacks). Must be one of the offer relays. Default `wss://relay.elisym.network`.                                                                                                                                                           |
| `PAYCORE_ADMIN_ORIGIN`                                      | no       | The hosted admin's origin, exactly as the browser sends it in `Origin` (e.g. `https://admin.elisym.network`: `https:`, or `http:` on localhost only; no path, no trailing slash, default port omitted, lowercase host). The admin API and `/v1/meta` answer that one origin with CORS headers; unset: no CORS headers at all. Any other spelling stops the boot.                                 |
| `PAYCORE_STORE_MOVES`                                       | no       | `1`: the store move routes are served (`POST /v1/admin/store/move/prepare`, `POST /v1/admin/store/move`) and `/v1/meta` says `storeMoves: true`, so the hosted admin offers Settings > Move store. `0` or unset: both routes answer 404. Turn it on only once every instance runs code with migration `0003_store_moves` (see "Moving a store to a new owner key").                              |
| `PAYCORE_CATALOG`                                           | no       | `1`: every store sells its owner's catalog (D11): profiles declare `['catalog','1']`, setup judges each product against every writer's versions, and each running store's catalog watcher records terms for every payable owner-catalog product. Default off (each store's own listings only). Turn on only after the checkout app is redeployed and the commerce, mcp and cli releases are out. |
| `PAYCORE_SOLANA_RPC_MAINNET` / `_DEVNET`                    | no       | The Solana rail's RPC per network (server-side key). Without it, Solana payouts on that network run off: the store is `degraded` with a `rail_unavailable` alert.                                                                                                                                                                                                                                |
| `PAYCORE_FEE_RPC_MAINNET` / `_DEVNET`                       | no       | Where the protocol fee config is read. Default: the Solana RPC of the network, else its public endpoint.                                                                                                                                                                                                                                                                                         |
| `PAYCORE_TEMPO_RPC_MAINNET` / `_DEVNET`                     | no       | The Tempo rail's RPC (Tempo mainnet on `mainnet`, Moderato on `devnet`).                                                                                                                                                                                                                                                                                                                         |
| `PAYCORE_EVM_RPC_{ETHEREUM,ARBITRUM,BASE}_{MAINNET,DEVNET}` | no       | USDC (EIP-3009) RPC per chain and network.                                                                                                                                                                                                                                                                                                                                                       |

Stores never name an RPC: every rail uses the operator's, each URL behind its own rate limiter (10 requests/s). The fee config reads have a limiter of their own on the fee config URL (a fixed 2 requests/s: a read is two calls, about once a minute per network), so the stores' traffic never delays them past their 10 s deadline. **A URL that is both a Solana rail's RPC and the fee config RPC can therefore receive up to 12 requests/s from one instance** (10 for the stores, 2 for the fee config), times the number of instances: size the RPC plan for that. Each store sweeps at its own fixed moment of every minute (derived from the owner key, the same across restarts), so the stores' sweeps do not reach the RPC as one burst and a store restarted often still sweeps every minute.

### What the boot checks

In this order, before any store starts: migrations, the master key, then the fee config of every **network in use** (the network of every store that is not `pending`, plus every network with an operator RPC configured). A fee config RPC serving another cluster stops the boot; one that cannot be reached is only logged and read again later. Then the EIP-3009 start check of every operator EVM chain of those networks: a wrong answer stops the boot, a transient one is retried in the background (payments on that chain are not scanned until it passes). Then the supervisor, the leases (LISTEN `paycore_stores`, renewed every 20 s), the owner event publisher, the required-relay mirror sweep (a first pass at once, then a tick every minute; each store is swept at most once per 15 min across all instances), the request pump (LISTEN `paycore_requests`, a 60 s poll) and HTTP.

`GET /healthz` answers `{"status":"ok"}` once the boot is done; use it as the container health check (the image has bun, not curl):

`GET /v1/meta` (public, no authorization) answers what the hosted admin reads before it signs in: `publicBase`, `operator`, per network the USD coins a payout may use (those whose rail has an operator RPC; the RPC URLs are never shown), the inbox relay allowlist and the product cap of a pending store.

### CORS for the hosted admin

With `PAYCORE_ADMIN_ORIGIN` set, every answer under `/v1/admin/` and `/v1/meta` to a request whose `Origin` is byte for byte that origin carries `access-control-allow-origin: <origin>`, `access-control-expose-headers: date` (the admin sets its NIP-98 clock from `Date`) and `vary: origin` - the early 401 (no NIP-98 header) and 413 (body over the cap) included. A preflight `OPTIONS` is answered `204` before any body or authorization check, adding `access-control-allow-methods: GET, POST, PUT, DELETE`, `access-control-allow-headers: authorization, content-type, x-new-owner-authorization` (the second NIP-98 header of a store move) and `access-control-max-age: 600`. No credentials. Any other origin gets no CORS headers (only `vary: origin`). A proxy in front must pass `OPTIONS` and the `Origin` header through and must not add CORS headers of its own. Smoke after deploy:

```sh
curl -si -X OPTIONS https://<public base host>/v1/admin/store -H 'Origin: https://admin.elisym.network' -H 'Access-Control-Request-Method: PUT' | grep -i '^access-control\|^HTTP'
curl -si -X OPTIONS https://<public base host>/v1/admin/store/move -H 'Origin: https://admin.elisym.network' -H 'Access-Control-Request-Method: POST' -H 'Access-Control-Request-Headers: authorization, content-type, x-new-owner-authorization' | grep -i '^access-control-allow-headers'   # names x-new-owner-authorization
curl -si https://<public base host>/v1/meta -H 'Origin: https://admin.elisym.network' | grep -i '^access-control\|^date'
curl -si https://<public base host>/v1/meta -H 'Origin: https://other.example' | grep -ci '^access-control'   # 0
```

In production set `PAYCORE_ADMIN_ORIGIN=https://admin.elisym.network` (the hosted admin, `packages/merchant-admin`, page `/hosted/`). The admin side is turned on in the same release window: its committed `PAYCORE_API_BASE` must equal this server's `PAYCORE_PUBLIC_BASE` and its `PAYCORE_OPERATOR` this server's operator (`packages/merchant-admin/DEPLOY.md`, "Hosted mode").

#### Admin smoke

The whole hosted flow runs in CI against the real admin API on pglite with the admin's own browser client (`tests/hosted-smoke.test.ts`: create, config with wallet proofs, both owner events, activation, a product, an order in the ledger, the orders view, a hand answer applied by a holder). After a deploy, check it live:

1. The `curl` lines above (CORS for the admin origin only, the move route's second header allowed, `Date` exposed).
2. Open `https://admin.elisym.network/hosted/`, sign in with a test owner key and create a store; the browser devtools show every call to the public base answered without a CORS error.
3. Run the manual devnet checklist in `packages/merchant-admin/DEPLOY.md` (Phantom and MetaMask proofs, owner events, activation with `store activate`, products, an order, the webhook secret).
4. Suspend the test store from Settings (or `store suspend`) when done.

```yaml
healthcheck:
  test:
    [
      'CMD',
      'bun',
      '-e',
      "fetch('http://127.0.0.1:8790/healthz').then((response) => process.exit(response.ok ? 0 : 1), () => process.exit(1))",
    ]
  interval: 10s
  timeout: 5s
  retries: 12
  start_period: 60s
```

## Master key

32 random bytes as 64 lowercase hex characters (`openssl rand -hex 32`), created once on the server and never committed or copied around. It seals every store key and webhook secret in Postgres (AES-256-GCM, bound to the store and purpose): **losing it loses every store**. Keep an offline copy apart from the database backups. Mount it as a Docker secret:

```yaml
services:
  paycore-server:
    environment:
      - PAYCORE_MASTER_KEY_FILE=/run/secrets/paycore_master_key
    secrets:
      - paycore_master_key
secrets:
  paycore_master_key:
    file: ./secrets/paycore_master_key # owner 1000:1000 (the image's `bun` user), mode 400
```

## Shutdown

`docker stop` sends SIGTERM (tini is PID 1 and forwards it). The server then, each step awaited before the next:

1. stops accepting HTTP and stops the lease loop (a lease round in progress is awaited, so no lease is taken after they are given up);
2. `pump.stop()` - no new request round; the round in progress and the drains it started finish;
3. `holder.idle()` - every drain, suspension round and offer check still running finishes;
4. the owner event publisher stops;
5. the mirror sweep stops: it claims no further store and abandons the one in progress at once (its reads and sends are dropped and its relay pool destroyed), so this step takes at most the one database call in flight; the abandoned store is swept again next period;
6. `supervisor.shutdown()` - every store node stops (each awaits its running task: a sweep, a webhook send, a save) and the leases are released, so another instance takes the stores at once;
7. the webhook slots and relay pools close, then the database.

A second SIGTERM / SIGINT kills the process at once. Set compose `stop_grace_period` **above the longest task**: a sweep on a slow RPC can take minutes. If Docker kills the process first, nothing is lost (every ledger change is saved before its effect is acted on), but the leases are not released and the stores wait out their 60 s TTL before another instance serves them.

```yaml
stop_grace_period: 5m
```

Measured with `scripts/load.ts` (fake chains, a 10 requests/s RPC URL, 200 stores): shutdown 10 ms and the longest sweep 45 ms once the stores' sweeps are spread over the minute (19 s and ~36 s while they all swept in the same second). A real sweep is its RPC calls times the RPC's latency, plus a backlog when the stores of one URL near its rate: 5m leaves wide headroom.

## Losing the database

The lease loop renews this instance's leases every 20 s; a lease runs out 60 s (`LEASE_TTL_SECS`) after the start of the round that renewed it, and another instance may then take the store. A renewal that fails is tried again 5 s later (not only at the next 20 s tick), so one transient failure, or one slow renewal, costs nothing. When no renewal has succeeded for 55 s since the start of the last one that did (the TTL less a 5 s margin: the database down, or a renewal still hanging), the server **stops every store node itself**, on a timer at that deadline, and logs `no lease renewed for <n> s: stopping every store until a renewal succeeds`: it does not wait for a node's next save to be refused. The process keeps running (HTTP, `/healthz`) and keeps trying; on the first renewal that succeeds it logs `leases renewed again: serving the leased stores` and starts the stores it leases again from the database (a store whose lease ran out comes back with a new epoch). A renewal answered only after that deadline counts as failed. Nothing is lost while stopped: buyers' messages wait on the relays and the listener resumes from its saved point; payments are found by the next sweep.

What this guarantees, and what it does not:

- **Ledger saves are fenced by the row version**: once another instance took a store and saved, a save by the old holder is refused and its node halts. Two instances never both write a store's ledger.
- The old holder stops its nodes 5 s before its leases run out by its own clock. If the two instances' clocks disagree by more than that margin (or the old process is frozen past it, e.g. a paused VM), both may serve a store for a short overlap: a buyer may get a reply twice, and a webhook may be sent twice. Keep the hosts' clocks in sync (NTP).
- Webhook receivers must treat the webhook `eventId` as idempotent anyway (a retry after a timeout, a restore, or such an overlap sends it again) and check the payment on-chain.

## Backups

- Nightly `pg_dump` of the database (RPO 24 h), kept off the host, e.g. `docker compose exec -T postgres pg_dump -U paycore -Fc paycore > paycore-$(date +%F).dump`. Restore with `pg_restore` into an empty database, with the same master key.
- A restore rolls the ledgers back to the dump. Orders paid after it are found again by the sweep from the chains, and a webhook sent after the dump may be sent again: receivers must treat the webhook `eventId` as idempotent and check the payment on-chain (the phase 2 docs say so to merchants).
- The master key is not in the dump (see above); a dump without it cannot open any store.

## Moving a store to a new owner key

A hosted store moves from its owner key O to a new key O' with both keys signing (a lost or leaked O is not covered: the operator handles that by hand). The store key S does not change, so orders, payments, the ledger, carts and Askr's config keep pointing at the same store.

- `POST /v1/admin/store/move/prepare` (NIP-98 by O), body `{ to, payouts }`: every active payout wallet proven again for O' (the same coin and address set as the active list, or the draft of a store never activated). Answers the unsigned templates `{ to, payto, auth, revocation, expiresAt }`: O''s payout list (10133) and hosted authorization (30490), and O's revocation of its 30490 (null when O never published one), kept 15 minutes.
- `POST /v1/admin/store/move`, body `{ to, payto, auth, revocation? }`: the three events signed (O' signs the first two, O the revocation), with two NIP-98 headers over the same URL, method and body: `Authorization` by O and `X-New-Owner-Authorization` by O'. Both ids are recorded only once both verify. One transaction rekeys every row of the store to O' (the foreign keys to `stores` cascade on update since `0003`), reseals the store key and the webhook secret for O', keeps O's owner events in `store_moves.old_events`, commits O''s events unrecorded, queues a `setup` request unless the store is pending (its activation runs the first setup pass) and writes a `moved` alert row on O (one per move, never seen by O'). The same body again answers `alreadyMoved`.
- Refusals (409): `moved` (O moved already; every other route answers it to O too, without naming O'), `taken` (O' has a store, moved one away, or is a store key), `key_in_use` (the relays serve a 10133 by O'), `busy` (a request of the store is pending), `stale` (an O 30490 dated at or after the revocation), `switching` (the last move has not switched yet), `payouts_differ` (not exactly the active payouts), `no_payouts` (the store has none), `bad_payouts` (a wallet proof for O', an operator RPC, the node's rules or a product price refused; with `problems`), `suspended`. The `stale` refusal also covers a new payout list dated at or before the active one.
- `store_moves` (one row per move, `from_owner` unique: O never opens a store here again) holds `switched_at`: until a setup pass got O''s 10133 and 30490 to a default relay and then a profile naming O', the store keeps selling on O's terms (the profile buyers read names O), the holder heals it with backoff (no alert, the status unchanged) and the owner cannot sign a new payout list. The publisher sends O's revocation only after the switch; the mirror sweeps O's events to the required relay until then, and only the revocation after.
- `store list` shows `moves:<n>` for a store that moved; `store activate|suspend|tier <O>` for a moved O answers the npub it is under now.

Rollout: migration `0003_store_moves` runs at startup (its `alter table`s wait at most 5 s for their locks: retry the deploy on a lock timeout). Keep `PAYCORE_STORE_MOVES` unset until every instance runs this release (an older instance's store creation does not know `store_moves`), then set it to `1` and restart.

## The owner catalog

With `PAYCORE_CATALOG=1` each running store also runs a catalog watcher: it subscribes to the owner catalog (the owner's 30497 and 30490 authorizations, their deletions by chunked `#a`, every writer's listings and deletions, the payout list) on every offer relay, with a dedicated unauthenticated pool per store, separate from the store's own pool (that one keeps the store's NIP-42 sockets to its inbox relays only). The pool is destroyed when the store's node stops. Each relay's stored history is read page by page (`until` windows of 250 events, a full second read writer by writer), so a relay's page cap never cuts a big catalog; one writer with 250 or more events in a single second cannot be read in full and leaves that relay not read through. The watcher counts as live only when the required relay, or every other offer relay, is read through. Off, no watcher runs and no such pool is opened.

The mirror sweep copies the owner catalog a buyer resolves through the store to the required relay, beside the store's own events: the owner's 30497s and its other stores' 30490s (any `d` but S, which is swept as the store's), their deletions, and every writer's listings and deletions of the `d`s the store knows (its products, its ledger and every `d` its watcher recorded). Other writers are the owner's catalog keys (Askr's server key, self-host and agent keys) and other stores of the owner. Another hosted store never shares an owner here (one store per owner key), so the other stores are self-hosted nodes or stores at another host: no sweep here covers their events, and a version or revocation of theirs that missed the required relay would leave buyers who read that relay alone on an older version. The send cap grows by 50 per other writer.

## Operator CLI

The same image with a subcommand runs the operator CLI on the same database and exits with its code (an unknown command prints the usage, `CLI_USAGE` in `src/cli.ts`):

```bash
docker compose exec paycore-server bun packages/paycore-server/dist/main.js store list
docker compose run --rm paycore-server tier set basic --max-products 20
docker compose run --rm paycore-server store activate <owner npub> --tier basic
docker compose run --rm paycore-server alert list
docker compose run --rm paycore-server stats
```

`store list|activate|suspend|tier` (`store tier <owner> <tier>` moves an active, degraded or halted store to another tier; refused while it has more products on sale than the new tier allows), `tier list|set|delete`, `alert list|clear`, `stats` (read-only), and `import <home> --tier <name> --node-stopped [--webhook-secret-file <path>]` to take over a stopped self-host merchant-node store (the home directory mounted into the container; its store key passphrase from `ELISYM_MERCHANT_PASSPHRASE(_FILE)`; the owner key is never read). `--node-stopped` is the operator's word that the self-host node no longer runs: two nodes on one ledger would double-serve orders.

Before an import:

- **Stop the self-host node yourself and make sure it stays stopped** (disable its service, remove its container). `--node-stopped` is required and is the only real check: import also reads the home's `run.lock`, but only its age - a lock refreshed in the last 90 s refuses the import (so wait 90 s after the node stopped), and an old or missing lock proves nothing. A home **copied from another machine** says nothing about the node still running there: stop that one before copying.
- **The container runs as uid 1000** (the image's `USER bun`): the mounted home must be readable by it. merchant-node writes `keys.json` (and often the ledger) with mode 0600 for its own user, so either mount a copy owned by 1000:1000, or run the import with `--user` set to the home's owner (`docker compose run --rm --user "$(stat -c %u:%g <home>)" paycore-server import ...`).
- **`keys.json` must be written by merchant-node 0.5.0 or later**: import reads the owner's public key from it (the owner key itself is never read or decrypted), and an older file does not name it, so the import is refused. Rewrite it first on the self-host machine with a current node (`elisym-merchant encrypt-keys`).
- The node's last `elisym-merchant setup` must be the one the relays serve: its ledger records the payout list the relays' newest 10133 carries (same date), else the import is refused.
