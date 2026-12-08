# Vendor-managed POC — phases 1 and 2 (simulation)

This implements the supplied vendor-managed roadmap through phase 2 **without collecting real money**. Phase 3 (cloud operations, production payments, legal terms, SLA and provider invoice reconciliation) is deliberately not implemented.

## Run

Requires Node 22+, Docker Compose, and the repo dependencies (`npm ci`). No local LLM is needed. On a small Docker VM, stop the platform and tenant services before image builds; do not remove volumes.

```bash
npm run platform:build
npm run platform:up
npm run tenant:create -- a
npm run tenant:create -- b
npm run tenant:create -- c
```

`platform:build` builds the API once for every customer, and the web once per brand, because the brand is compiled into the web app: the default brand, plus each `"brand"` a customer config in `deploy/tenants` names (customer B's is `acme`, so a demo can show two customers that look different). `tenant:create` refuses a brand whose image has not been built. `platform:up` generates `deploy/platform/.env` if missing, imports existing provider settings from the root `.env` once, and starts the corresponding optional proxies. With no provider keys, only mock models are entitled. A new tenant registered in the vendor console always starts **mock-only**.

| Interface | URL | Sign-in |
| --- | --- | --- |
| Vendor console | http://localhost:4070 | `vendor-admin` / `VENDOR_CONSOLE_PASSWORD` from `deploy/platform/.env` (Keycloak realm `vendor`) |
| Customer A | http://localhost:3100 | `tenant-admin` / `TENANT_ADMIN_PASSWORD` from `deploy/tenants/a.env`; users `user-1` / `USER_1_PASSWORD`, `user-2` / `USER_2_PASSWORD` |
| Customer B | http://localhost:3200 | Same usernames, unique passwords in `b.env` |
| Customer C | http://localhost:3300 | Same usernames, unique passwords in `c.env` |
| Keycloak admin | http://localhost:8180 | `admin` / `KEYCLOAK_ADMIN_PASSWORD` from platform `.env` |

These are the local addresses. To run the POC on a server for an internal demo, behind a TLS reverse proxy with its own host names, see [Deploying on a server](SERVER_DEPLOYMENT.md).

Secrets are generated randomly, stored owner-readable only, ignored by Git, and never printed by provisioning commands. Customer containers receive only their gateway credential, database password, image storage key pair and realm settings—not provider/master/vendor credentials. There are no demo users in new customer realms. On upgrading an existing POC realm, `admin`, `employee1`, and `employee2` are disabled (not deleted); their historical data is preserved. Each realm gets its own `tenant-admin` (ADMIN) plus the accounts listed under `users` in `deploy/tenants/<id>.json` (each `{ "username", "name", "roles" }`, roles from `ADMIN`/`USER`; the checked-in customers have `user-1` and `user-2` with `USER`). `tenant:create` creates missing accounts, keeps their app roles as listed and never changes an existing password; each password is `<USERNAME>_PASSWORD` in the customer's `.env`. The list stays in the provisioning script and is not sent to vendor-control.

The customer application's **Test credits & billing** menu (`/billing`, ADMIN only) shows available/reserved/spent credit, current sale prices, the latest 100 ledger entries and requests, and downloadable JSON SIM receipts. It refreshes every 5 seconds. Top-ups here only grant test credit, with no card, payment gateway, bank transfer or payment integration.

## Vendor operations

The vendor console (`apps/vendor-console`, http://localhost:4070) supports tenant balances/status, simulated costs and margins, test credit grants, suspension/resumption, today's model usage, current prices, immutable version history, request history, stale-reservation reconciliation, and per-customer knowledge and image limits.

Vendor staff sign in through the platform Keycloak's `vendor` realm, and only accounts with its `vendor-admin` realm role get in. `platform:up` creates the realm and one `vendor-admin` account with the password `VENDOR_CONSOLE_PASSWORD`; add more staff in Keycloak admin (realm `vendor` → Users) with that role. The console's own server holds no secret: the browser calls vendor-control's `/admin` API with the staff access token, and vendor-control accepts the console's origin only. Platform scripts keep using `VENDOR_ADMIN_KEY` as a Bearer token. To run the console with `next dev` (`npm run dev -w @enterprise/vendor-console`), stop the `platform-vendor-console-1` container first: both use port 4070, the address the realm and vendor-control expect.

Registering a tenant in the console creates a record and $2 opening test credit. Run the displayed `npm run tenant:create -- <id>` on the vendor host to generate the deployment config, provision its LiteLLM team/key and Keycloak realm, and start its own API/web/Postgres stack. This explicit host activation avoids exposing the Docker socket to a web service. Choose unique adjacent web/API ports. For custom model allowlists/rate shares, edit `deploy/tenants/<id>.json` and re-run the same command.

```bash
npm run tenant:status
npm run tenant:credits -- a 5
npm run tenant:rotate -- a
npm run tenant:down -- a
```

`tenant:rotate` issues a new team key, switches the ledger credential, saves the new tenant secret, revokes the old LiteLLM key and recreates the backend. It preserves credit/history. Suspension blocks new calls immediately but does not cancel already admitted work. `tenant:credits` appends a positive grant; the former `--set` override is intentionally removed. Fix an incorrect debit with a documented compensating grant, never by rewriting history.

`tenant:down` stops/removes containers but keeps their volumes. **Do not use `--remove` unless intentionally deleting that tenant's data and realm.** The central ledger is retained, and that tenant is suspended.

## Architecture and accounting

```text
Customer web → Customer API → vendor-control → LiteLLM → mock / credential proxies
                   │               │             │
              own Postgres    vendor schema    LiteLLM tables
                   │               └──── shared gateway Postgres ────┘
              Keycloak realm per tenant
```

- One deployment/database and one Keycloak realm per customer; one LiteLLM team per customer. The common image gets API/realm settings at runtime.
- Only `vendor-control` and Keycloak join `platform-shared`. LiteLLM, gateway Postgres and credential proxies are on the private gateway network. LiteLLM's admin port and the vendor console bind to host loopback only. No automatic paid/provider fallback is configured.
- **The authoritative balance is the central PostgreSQL ledger, not LiteLLM's asynchronously updated `spend`.** This intentionally strengthens the PDF's suggested `max_budget` approach: tenant key/team budgets are unset upstream to avoid two conflicting billing authorities. LiteLLM still enforces model entitlements and per-model RPM/TPM. Its YAML prices/spend are diagnostics only, not customer billing.
- Ledger amounts are integer billionths of a simulated USD; rates are USD per million tokens. Charges round up to a nanodollar. Database triggers reject updates/deletes of ledger entries and price versions. Each request captures its price version when admitted, so later changes never reprice history.
- Under a row lock per tenant, admission reserves a conservative input upper bound (the text's UTF-8 bytes plus framing, and the model's tokens per image) and the requested maximum output tokens. All pending reservations count against available credit. Insufficient credit fails with `402 CREDIT_EXHAUSTED` **before** inference. Models cannot consume another tenant's balance; retrying a submitted request ID is rejected with 409.
- Completed chat and embeddings settle returned token usage, release unused reservation, and append a debit before the response is finalized. If unusual tokenization exceeds the bound, the vendor absorbs the difference; customer balances never become negative.
- A definite upstream rejection (including rate limits) releases the reservation without a charge. If the connection fails and final usage is unknown, the reserved maximum is charged and explicitly labelled `ESTIMATED`. Client disconnects do not stop server-side metering. This is a POC accounting policy, **not invoice-grade provider reconciliation**.
- A process crash retains pending reservations rather than releasing potentially consumed credit. The console's **Settle stale reservations** action settles requests older than 5 minutes at their reserved maximum, visibly as estimates. Investigate first; issue a compensating grant if appropriate.
- Top-ups require an idempotency reference; repeating the same amount/reference returns the same receipt. A conflicting reuse is 409. All receipts are `SIM-*`, marked test-only and not tax invoices. There is no automatic renewal/reset/overdraft.
- Chat and embedding calls propagate `X-Request-Id`. Rate-limited embedding retries use a `:retryN` suffix and remain separately traceable. Tenant usage uses the central charge when returned, but **the central request ledger remains authoritative** for cancelled/interrupted work or pre-migration usage.
- Customer JSON APIs and CSV exports omit provider-cost/markup/margin snapshots. Only vendor admins see cost assumptions. Local customer pricing editors are disabled in vendor mode. The standalone developer stack retains its pricing simulator.

### Upgrade and migrations

`vendor-control` applies the additive, idempotent `apps/vendor-control/src/schema.sql` migration at startup in a separate `vendor` schema of gateway Postgres. It does not change LiteLLM tables. Tenant APIs continue to run existing Prisma migrations on startup; no new tenant Prisma migration is needed.

On first registration of an existing tenant, the remaining LiteLLM credit is imported as one **opening balance**, then future activity uses the new ledger. Old usage is not invented/backfilled as individual debits, and new aggregate totals start from that opening balance. Re-running `tenant:create`, restarting containers or rotating keys never adds opening credit twice. Existing tenant data/volumes are preserved.

### Pricing

The console supports `PERCENTAGE_MARKUP` and `FIXED_RATE`, with separate input/output rates and version history:

```text
PERCENTAGE_MARKUP: sale rate = simulated provider rate × (1 + markupPercent / 100)
FIXED_RATE:       sale rate = explicitly configured input/output rate
request debit:    (input tokens × input sale rate + output tokens × output sale rate) / 1,000,000
simulated margin: test-credit consumption − simulated provider cost
```

Markup is not gross-margin percentage. Cost assumptions are scenario values, not verified provider invoices. Sale input rates must be positive; embedding output rates may be zero. New versions apply immediately to new requests only. Existing seed rates mirror the earlier gateway YAML so the upgrade does not silently change the initial sale prices.

## Central knowledge base (RAG engine)

Every customer's documents live in one central service, `apps/rag-engine`, backed by `rag-db` (pgvector). Each customer only ever reaches its own data.

```text
Customer web /knowledge ─► Customer API ─(platform credential)─► rag-engine ─► rag-db (row-level security)
   upload, settings         extracts text, embeds via               stores, chunks, versions, searches
                            vendor-control (metered)                       │
                                                                           └─► vendor-control GET /customer/rag (tenant + limits)
Vendor console ─► vendor-control ─(RAG_ADMIN_KEY)─► rag-engine /admin (usage totals, purge)
```

- **Isolation.** The tenant is taken from the credential the customer API presents, never from a request field. Every query filters by tenant, and PostgreSQL row-level security binds the engine's role (`rag_app`: not a superuser, no BYPASSRLS) to the tenant of each transaction. A query without that context sees no rows, and composite foreign keys keep a passage inside its tenant. The vendor console only receives counts.
- **Vendor limits** (console → *Knowledge (RAG) limits*, stored in `vendor.tenants.rag`) control: on/off, embedding models (also limited by the tenant's model plan), file types (CSV, TXT, MD, PDF), maximum documents, file MB, stored text MB, passages per document and in total, and maximum top-K. `deploy/tenants/<id>.json` seeds them once; after that, re-running `tenant:create` or `tenant:rotate` keeps the console's values.
- **Customer settings** (customer app → *Knowledge base*, ADMIN only) control: embedding model, top-K, minimum score, chunk size (400–2000 characters) and overlap (≤ 40%), all within the vendor's limits. Lowered limits apply at once (the engine caches them for up to 30 s). Changing the model or chunking re-chunks the stored text into a new index version, and chat keeps the previous version until the new one is complete.
- **Files** are parsed in the customer's deployment by the existing bounded extractor, and only their text reaches the engine. PDF pages keep page numbers for citations. A CSV becomes one passage per row; the product catalog's columns keep the catalog passage format.
- **Embedding and credit.** The customer API embeds passages (`rag-index:<uuid>`) and questions (`<request>:retrieval`) through vendor-control, so they are charged to that customer's credit, count against its quotas and LiteLLM rate share, and appear in its usage and billing pages. With an external embedding model, the kill switch and sensitive-information review apply at upload, at model change and at search. Indexing pauses with a reason (credit used up, external providers paused, daily limit, rate limit). It resumes on retry, after a top-up, or when the limit resets.
- **Removal.** `tenant:down -- <id> --remove` also purges the customer's knowledge.

## Chat images

Customers attach images to chats for the models the vendor allows them. The chat rules (sizes, limits per chat, how images are sent) are in [CHAT_ATTACHMENTS.md](CHAT_ATTACHMENTS.md#images); this section covers the platform.

```text
Customer web ─► Customer API ─► own SeaweedFS (storage network of that customer only)
                    │
                    └─ image parts (base64) ─► vendor-control ─► LiteLLM ─► mock / gemini-proxy /
                                               checks the image limits,     groq-proxy / openrouter-proxy
                                               reserves the model's tokens per image
```

- **Storage per customer.** Every customer deployment runs its own SeaweedFS, with its own volume, on an internal network that only its API joins. `tenant:create` generates its key pair once into `deploy/tenants/<id>.env` (never printed). For an existing customer, re-running `tenant:create` adds the storage and keeps the customer's data; `tenant:rotate` and `tenant:down` also add the key pair when it is missing, because Compose needs it to read the file. `tenant:down` keeps the images and `--remove` deletes them. Each customer's SeaweedFS uses about 150 MiB of memory when idle.
- **Vendor limits** (console → *Image limits*, stored in `vendor.tenants.images`) control: on/off, the vision models (`local-mock`, `google-gemini`, `groq-vision`, `openrouter-free`, also limited by the customer's model plan) and the images per chat (1–6). A model never takes more images than its own limit, whatever the customer's: 2 for `groq-vision`, 4 for `openrouter-free`, 6 for the others. New customers start with `local-mock` only and 6 images. `deploy/tenants/<id>.json` seeds them once, like the knowledge limits.
- **Customer API.** vendor-control's `GET /v1/models` marks each model that may receive images for that customer with `"capabilities": ["vision"]`, `"max_images"` (the lower of the customer's and the model's images per chat) and `"image_tokens"` (what vendor-control reserves per image). The customer app offers images only for those models, and no more than `max_images` a chat; its context check and quotas count `image_tokens` per image.
- **Admission.** `/v1/chat/completions` accepts a body of at most 8 MB (every other route keeps 512 KB) and image parts only as JPEG, PNG or WebP data URLs, checked by their first bytes. Images for a model outside the customer's limits, or more than the lower of the customer's and the model's images per chat, are refused with `403 image_access_denied` before any reservation and without a charge.
- **Credit.** An image is billed as input tokens at the model's input sale rate, with no separate price. Admission reserves the model's tokens per image on top of the text bound: 1,120 for `local-mock` and `google-gemini` (Gemini 3's default media resolution), 2,048 for `groq-vision` and `openrouter-free` (see [Vision models](CHAT_ATTACHMENTS.md#vision-models)). Settlement uses the provider's returned `prompt_tokens`. Request rows keep no content, so the platform never stores an image.
- **Groq and OpenRouter.** The platform's groq-proxy also allows `GROQ_VISION_MODEL` (default `qwen/qwen3.8-27b`, a Groq Preview model), which LiteLLM routes as `groq-vision`; `openrouter-free` reads images through the same free router. `groq-vision` starts with a placeholder price like `groq-llama`'s until a price is agreed, and the console can add a new version.
  - Only customer A's checked-in file has `groq-vision` in its plan and allows images for it and `openrouter-free`. Customers B and C keep `local-mock` and `google-gemini`, so a demo can show two customers with different models.
  - For a customer A registered before, re-running `tenant:create -- a` adds `groq-vision` to its plan and rate limits; its image limits, which the file seeds only once, are changed in the console.
  - In the customer app, *Qwen3.8 27B (Groq)* starts disabled and `ADMIN`-only until the customer's administrator changes it.

## Quotas and no-paid-call boundaries

The three checked-in tenant configs divide sample per-minute limits and daily external request/token limits. **These are example allocations, not authoritative current provider quotas.** Check the relevant provider console before enabling external models. Shared account quotas and other API users can still cause 429 responses; applications do not retry with paid fallbacks.

**Groq vision share.** Groq's free tier allows 8,000 tokens a minute for `qwen/qwen3.8-27b` across the whole account, and one image with its prompt takes about 2,000. Customer A's file gives `groq-vision` 10 requests and 2,666 tokens a minute, a third like the other models; new customers registered in the console get the same share once the model is in their plan. LiteLLM lets a request through while the tokens of the key's requests completed in the current clock minute are below the limit, however many tokens the new one brings, and counts streamed replies (checked on 2026-11-11 with LiteLLM 1.72.6 and a temporary key on `local-mock`). With 2,666, one or two messages with an image get through in a clock minute; the next is refused with `429` until the minute turns, and vendor-control releases its reservation without a charge. The shares of every customer with the same model should add up to no more than the account's limit: above it, Groq refuses with `429`, which costs nothing but fails the message. There is no platform-wide limit that would let one customer use what the others leave, so shares are divided by hand as customers are added (see [production gaps](PRODUCTION_GAPS.md)).

**Usage bars.** The customer app shows each model's use today (UTC) against its limits in the chat model picker, the admin Overview and the live usage page, from `GET /api/usage/models`. The bars count what admission counts (completed requests plus reservations of running ones) against an administrator's MODEL quota, or, for an external model without one, the shared daily external limit (how full it is for every external model, with the model's own use in the label). The vendor console's **Model usage today** table shows the same day per customer and model from the credit ledger (`GET /admin/usage/today`), leaving out calls the provider rejected. Provider free-tier quotas are not shown: Groq reports them only in response headers, Gemini has no API for them, and the proxies do not keep those headers. A request reserves its input in bytes plus the maximum reply, so a message can be refused while a bar still shows room: the refusal (HTTP 429, code `QUOTA_EXCEEDED`) carries what the message needed, what was left, the limit and the reset time. The chat says so in those numbers, and the bar of that limit turns red with the amount the message needed until one goes through.

Mock chat/embedding run fully offline and consume only simulated credit. Using an external model still contacts its provider and uses its free-tier allowance; simulated billing does not make a paid provider free. Gemini requires a free-tier project without paid billing; Groq additionally requires the operator's `GROQ_FREE_TIER_CONFIRMED=true` attestation; OpenRouter remains free-router-only. This app cannot independently verify a provider account's billing plan. All verification described below uses mocks only.

## Verify

```bash
npm test
npm run test:vendor
npm run test:vendor:integration
npm run test:rag-engine
npm run test:rag-engine:integration
npm run tenant:smoke -- a
npm run tenant:smoke -- b
npm run tenant:smoke -- c
npm run tenant:smoke -- a --rag
npm run tenant:smoke -- a --images
node scripts/platform/vendor-browser-smoke.mjs
npm run test:e2e:vendor-console
npm run typecheck -w @enterprise/web
npm run lint -w @enterprise/web
```

- Vendor unit tests check exact arithmetic, markup, input validation and routing-override stripping.
- Integration tests create/drop only their own randomly named temporary database in gateway Postgres. They verify concurrent admission, idempotency, immutable history, price snapshots, restart persistence, tenant isolation, role/endpoint boundaries, embeddings, streaming settlement, rejection/uncertain failure and immediate recovery after top-up. Upstream responses are in-process mocks.
- Tenant smoke tests log in through PKCE, create one mock conversation and a $0.01 **test-only** top-up, verify request-ID correlation and synchronous debit, and inspect JSON/CSV redaction and credential isolation. They do not reset real tenant credit or change provider quotas.
- The earlier `platform:smoke` remains a low-level LiteLLM diagnostic. Its asynchronous LiteLLM spend checks are not the new ledger's acceptance criteria.
- RAG engine integration tests also use their own temporary database, on `rag-db`, connected as `rag_app`. They verify isolation (listing, search, edits by ID, forged rows, no-context reads), every vendor limit, version switching, stale vectors, pause/resume, a small tenant beside a large one in the same HNSW index, and purge.
- `tenant:smoke -- a --rag` uploads TXT, MD, PDF and CSV documents with conflicting facts to customers a and b (`--with <id>` picks the second). It checks that each customer's chat cites only its own documents, including a PDF page. It also checks the embedding ledger entries, that a vendor-lowered top-K is clamped, and that a chunking change switches the index version. It refuses any embedding model other than `mock-embedding` and deletes its uploads afterwards. The browser smoke signs in to the vendor console as `vendor-admin` and checks customer A's credit history, limits and prices without changing them, then verifies the customer pages, mock top-up, mobile layout and browser errors using an installed Chrome (`CHROME_PATH` override supported).
- `test:e2e:vendor-console` runs the vendor console's Playwright tests (`apps/vendor-console/e2e`) on desktop and phone sizes. They sign in through the platform Keycloak as `vendor-admin` and with a temporary account that lacks the console role. Every console action (registration, credit grants, suspension, stale reservations, knowledge and image limits, price versions) runs against their own vendor-control on port 4051 with its own Postgres container and a stub RAG engine, never the platform's ledger. The run removes all of it, the temporary account included, and refuses to start if the console under test would call any other vendor-control. They need Docker, the running platform and Playwright's Chromium (`npx playwright install chromium`, or `E2E_BROWSER_CHANNEL=msedge` for an installed Edge). Stop the platform's console first (`docker stop platform-vendor-console-1`; `docker start` it afterwards): the vendor realm only signs in back to port 4070, where the tests serve their own build. `E2E_SKIP_BUILD=1` reuses the last build.
- `tenant:smoke -- a --images` uploads a sample image to the customer and sends it to `local-mock` only. It checks:
  - the image is in the customer's own SeaweedFS, whose network holds only that customer's backend and SeaweedFS, and comes back unchanged;
  - the reply names the image it received;
  - the ledger counts at least 1,120 input tokens for the request.

  It then turns images off for that customer through the console API, checks that the next image request is refused without a charge, restores the limits and deletes its chat. The delete is a soft delete, so the image file stays, as in the app. In PowerShell, which drops the `--`, run `node scripts/platform/tenant-smoke.mjs a --images` instead.
- To send the sample receipt to Groq or OpenRouter through a customer, run `scripts/groq-smoke.mjs --image` or `scripts/openrouter-smoke.mjs --image` with that customer's addresses and administrator: `KEYCLOAK_URL=http://localhost:8180`, `KEYCLOAK_REALM=tenant-<id>`, `API_URL=http://localhost:<apiPort>/api`, `OIDC_REDIRECT_URI=http://localhost:<webPort>`, `ADMIN_USERNAME=tenant-admin` and `ADMIN_DEMO_PASSWORD` set to `TENANT_ADMIN_PASSWORD` from `deploy/tenants/<id>.env`, plus the provider settings from `deploy/platform/.env`. It calls the provider, so get approval first. It enables the model in the customer's registry for the test only, then puts it back.

## Production exclusions

Verification on 2026-10-22: 136 unit/regression tests passed (Ollama and the separately run vendor integration suite are skipped by the default command); all 14 vendor integration tests passed. All three tenant smoke tests, mock RAG over 200 catalog products, real-browser desktop/mobile checks, API/web builds, web typecheck/lint, and key rotation/revocation with preserved balance passed. The production dependency audit still reports 9 inherited low/moderate advisories (0 high/critical); no unrelated major dependency upgrades were made. These checks do not constitute production certification.

Central knowledge base verification, also on 2026-10-22, used mock models only:
- RAG engine unit tests passed, and all 12 integration checks passed as `rag_app` on `rag-db`.
- 16 vendor integration tests passed.
- `tenant:smoke -- a --rag` and `-- b --rag` passed. Each customer cited only its own TXT/MD/PDF/CSV documents, including the PDF page. A vendor-lowered top-K was clamped, a chunking change switched the index version, and the embedding requests appeared in each ledger.
- The browser smoke passed for the console limits and the `/knowledge` page (upload, ready, delete, mobile).
- `rag-db` and the engine used about 95 MB together.

Chat images verification, on 2026-11-04, used mock models only:
- 11 vendor unit tests and all 22 vendor integration tests passed, the latter inside the platform's vendor-control container.
- Re-running `tenant:create -- a` on an existing customer added its SeaweedFS and key pair and seeded its image limits; its data and knowledge base stayed.
- `tenant:smoke -- a --images` passed: the image stayed in customer A's own storage, on a network holding only its backend and SeaweedFS. The mock received it, and the ledger counted 1,361 input tokens, of which 1,120 were the image. With images turned off, the next message was refused without a charge.
- The browser smoke passed with the console's image limits. In customer A's web, Local Mock was tagged "Reads images" and read an attached image. With images turned off in the console, the chat warned and the attach button offered documents only.
- This run found that image downloads failed with a 500 in vendor-managed deployments, because the customer response filter tried to serialize the file. The filter now passes files through.
- A Gemini demo the same day, approved beforehand, sent customer A's browser-drawn sample receipt (1,600 × 900) to Gemini 3.5 Flash-Lite. It made two requests, with the knowledge base off: the image without a message, then a follow-up question in Thai that sent the image again.
  - Gemini read the receipt's "123.45 THB" in both answers.
  - The ledger settled on Gemini's own counts: 1,367 input and 89 output tokens, then 1,415 and 22.
  - That cost $0.000633 and $0.000480 of test credit, at the default sale price; the free tier charged nothing.
  - The demo chat was deleted afterwards.

Groq and OpenRouter images verification, on 2026-11-11, used mock models, then one approved request each to Groq and OpenRouter:
- 17 vendor unit tests and all 23 vendor integration tests passed, the latter against a throwaway Postgres. They include a customer allowed 3 images a chat: `/v1/models` offered `groq-vision` 2 and `openrouter-free` 3, 3 images to `groq-vision` were refused before any reservation, and 2 reserved 2,048 tokens each.
- The API's 218 tests, which compare the vision models' figures in the API, vendor-control and the vendor console, and the console's 34 browser tests passed.
- After `platform:build`, re-running `tenant:create -- a` added `groq-vision` to customer A's plan, and the first `tenant:create -- b` started customer B with the ACME brand. Customer A's image limits were then changed through the console API to all four models.
- vendor-control offered customer A `groq-vision` (2 images, 2,048 tokens each) and `openrouter-free` (4, 2,048), and customer B neither. Customer A's API reported the same `maxImages`. Too many images for `local-mock` or `groq-vision`, and an image for customer B's `groq-vision`, were refused with `403`; the credential proxies received no request.
- `tenant:smoke` passed for customers A and B, and with `--images` for customer A, which then had its four image models back.
- In Edge, customer A's web showed the default brand in English, with _Qwen3.8 27B (Groq)_ and _OpenRouter Free Models_ tagged _Reads images_; customer B's showed ACME Assistant in Thai, with neither tagged. The console showed customer A's image limits with what Groq and OpenRouter take.
- With approval, the Groq and OpenRouter smoke tests (`--image`) sent the sample receipt [`docs/demo/receipt.png`](demo/receipt.png) once each through customer A, as its `tenant-admin`. Both answered its total, 670.00. Groq counted 2,027 input and 7 output tokens, and OpenRouter's pick 1,494 and 864 (mostly reasoning). Each request reserved 3,706 input tokens, 2,048 of them for the image, and settled on the provider's count: $0.000206 and $0.000581 of test credit at the placeholder price, while both providers charged nothing. Each credential proxy received exactly one request, and the smoke tests put customer A's model registry back and deleted their chats.

No real payment processing, invoices/tax, refunds, provider invoice reconciliation, cloud deployment, MFA/federated vendor administration, guaranteed uptime/SLA, cross-host HA or automated backups are provided. The vendor realm's password sign-in with a single staff role, and localhost HTTP, are for this local POC only. Use TLS, MFA and finer vendor roles, production database roles, secret management, backups/restore tests, distributed provider quota controls and security review before deployment. See [production gaps](PRODUCTION_GAPS.md).
