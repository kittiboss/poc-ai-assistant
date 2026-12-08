# Deploying the vendor-managed POC on a server

This guide puts the [vendor-managed POC](VENDOR_MANAGED_POC.md) on one Linux server for an **internal demo**: the vendor platform plus customers A and B, reached by people on the company network over HTTPS. It is a POC and not a production deployment; see [Limits of this deployment](#limits-of-this-deployment).

## What you need

| Item | Detail |
| --- | --- |
| Server | Linux (x86-64 or ARM64) with Docker Engine and Docker Compose v2.18 or later. The `platform:*` and `tenant:*` scripts also need **Node.js 22+** on the host; they use only Node's built-in modules, so `npm ci` is not needed to deploy. |
| Size (estimate) | 4 vCPU, 8 GB RAM, 40 GB disk. A web image build alone needs about 2 GB of memory. The POC has run in a 4 GB Docker VM, but only with everything stopped during builds. |
| Host names and TLS | One host name for Keycloak, one for the vendor console and one per customer, with a certificate that browsers on the network trust (a wildcard from an internal CA is fine). **HTTPS is required, even internally**: the web apps sign in with PKCE through the browser's Web Crypto API, which browsers only offer over HTTPS or on `localhost`. Over plain HTTP, sign-in fails. |
| Reverse proxy | On the same host, terminating TLS and forwarding to the local ports below. An nginx example is in [Reverse proxy](#reverse-proxy). |
| Outbound internet | While building: Docker Hub, `quay.io`, `ghcr.io`, `github.com` (pgvector source), the npm registry and the Alpine package mirrors. While running: only the provider proxies, to `generativelanguage.googleapis.com` (Gemini), `api.groq.com` (Groq) and `openrouter.ai` (OpenRouter). |
| Provider keys | Gemini, Groq and OpenRouter API keys from the project owner, passed through your secret store, never through Git or chat. Without a key, that provider's models are not offered and only the offline mock models work. |

The examples below use `ai-demo.example.com`; replace it with your domain.

| Host name | Forwards to |
| --- | --- |
| `auth.ai-demo.example.com` | Keycloak, `127.0.0.1:8180` |
| `console.ai-demo.example.com` | `/admin/` to vendor-control `127.0.0.1:4050`; everything else to the vendor console `127.0.0.1:4070` |
| `a.ai-demo.example.com` | `/api/` to customer A's API `127.0.0.1:3101`; everything else to its web app `127.0.0.1:3100` |
| `b.ai-demo.example.com` | `/api/` to `127.0.0.1:3201`; everything else to `127.0.0.1:3200` |

The ports come from `deploy/tenants/<id>.json` (`webPort`, `apiPort`) and `deploy/platform/.env` (`KEYCLOAK_PORT`).

## Settings: `deploy/platform/.env`

Write this file **before the first `npm run platform:up`**. The script adds every secret it needs (database passwords, gateway and admin keys, the first console password) to the end of the file and never replaces a value that is already there. The file holds secrets: it is ignored by Git, and the scripts keep it readable by its owner only.

```bash
# Addresses as browsers reach them (through the reverse proxy)
KEYCLOAK_PUBLIC_URL=https://auth.ai-demo.example.com
VENDOR_CONSOLE_PUBLIC_URL=https://console.ai-demo.example.com
VENDOR_CONTROL_PUBLIC_URL=https://console.ai-demo.example.com
TENANT_WEB_URL=https://{id}.ai-demo.example.com
TENANT_API_URL=https://{id}.ai-demo.example.com
# Publish Keycloak and the customer ports on 127.0.0.1 only, so traffic has to go through the proxy
BIND_ADDRESS=127.0.0.1
SWAGGER_ENABLED=false

# Provider keys (from the project owner)
GEMINI_API_KEY=
GROQ_API_KEY=
# Groq models stay off until this is true. Set it only after the owner has confirmed in the
# Groq console (Settings → Billing) that the organization is on the Free tier.
GROQ_FREE_TIER_CONFIRMED=false
OPENROUTER_API_KEY=
```

| Setting | Meaning | Default (local POC) |
| --- | --- | --- |
| `KEYCLOAK_PUBLIC_URL` | Keycloak as browsers reach it. Also the issuer that the customer APIs and vendor-control accept in tokens, and the frontend URL of every customer realm and of the `vendor` realm. | `http://localhost:8180` |
| `VENDOR_CONSOLE_PUBLIC_URL` | The vendor console. The `vendor` realm sends staff back here after sign-in. | `http://localhost:4070` |
| `VENDOR_CONTROL_PUBLIC_URL` | Where the console's browser calls vendor-control's `/admin/` API. Point it at the console's own host name and let the proxy send `/admin/` on (no CORS involved). | `http://localhost:4050` |
| `TENANT_WEB_URL`, `TENANT_API_URL` | Each customer's web app and API. `{id}`, `{webPort}` and `{apiPort}` stand for that customer's values. The same origin for both is fine: the API serves everything under `/api/`, and the web app has nothing there. | `http://localhost:{webPort}`, `http://localhost:{apiPort}` |
| `BIND_ADDRESS` | Host address that Keycloak and the customer web/API ports are published on: `0.0.0.0` (all interfaces) or `127.0.0.1`. vendor-control, the vendor console and the LiteLLM admin API are always on `127.0.0.1`. | `0.0.0.0` |
| `SWAGGER_ENABLED` | The customer APIs' interactive docs at `/api/docs`. | `true` |

The addresses are applied by the scripts, not only by Compose. If you change one later, run `npm run platform:up` and `npm run tenant:create -- a` (and `-- b`) again. They update the Keycloak realms (frontend URL, redirect URIs, web origins) and recreate the containers whose settings changed.

## Install

```bash
git clone <repository> && cd <repository>
git checkout <commit agreed with the project owner>
# write deploy/platform/.env as above
npm run platform:build        # builds every image on this host; about 10–20 minutes the first time
npm run platform:up           # Keycloak, gateway, vendor-control, RAG engine, vendor console
npm run tenant:create -- a    # customer A: Keycloak realm, gateway key, its own API/web/Postgres/storage
npm run tenant:create -- b    # customer B (ACME brand)
```

- The images are tagged `:local` and built on the host; no registry is involved.
- `platform:build` refuses to run while the platform is up, so the builds get the memory. Pass `--force` on a server with enough memory.
- `tenant:create` is safe to run again: it keeps passwords, keys, credit and data.
- `deploy/tenants/c.json` describes a third customer, which this demo does not run: do not run `tenant:create -- c`.

## Reverse proxy

An nginx example for the host names above. It assumes nginx runs on the same host (natively, or in a container with `network_mode: host`), because the upstream ports are published on `127.0.0.1` only.

```nginx
ssl_certificate     /etc/nginx/tls/ai-demo.crt;   # *.ai-demo.example.com
ssl_certificate_key /etc/nginx/tls/ai-demo.key;
proxy_set_header Host $host;
proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
proxy_set_header X-Forwarded-Proto $scheme;

server {
  listen 443 ssl;
  server_name auth.ai-demo.example.com;
  # Keycloak's admin console and master realm stay on the host: use an SSH tunnel to 127.0.0.1:8180.
  location /admin/ { return 403; }
  location /realms/master/ { return 403; }
  location / {
    proxy_pass http://127.0.0.1:8180;
    proxy_buffer_size 128k;   # Keycloak's headers are large
    proxy_buffers 4 256k;
  }
}

server {
  listen 443 ssl;
  server_name console.ai-demo.example.com;
  # vendor-control's admin API only; its other routes serve the customer APIs on the host.
  location /admin/ { proxy_pass http://127.0.0.1:4050; }
  location / { proxy_pass http://127.0.0.1:4070; }
}

server {
  listen 443 ssl;
  server_name a.ai-demo.example.com;
  client_max_body_size 10m;   # uploads are at most 5 MB
  location /api/ {
    proxy_pass http://127.0.0.1:3101;
    proxy_buffering off;      # chat replies stream as server-sent events
    proxy_read_timeout 300s;
  }
  location / { proxy_pass http://127.0.0.1:3100; }
}

server {
  listen 443 ssl;
  server_name b.ai-demo.example.com;
  client_max_body_size 10m;
  location /api/ {
    proxy_pass http://127.0.0.1:3201;
    proxy_buffering off;
    proxy_read_timeout 300s;
  }
  location / { proxy_pass http://127.0.0.1:3200; }
}
```

Keycloak does not need proxy headers: each realm's frontend URL fixes its addresses and token issuer, whichever way a request arrives.

## Check the deployment

From the server, which must resolve the host names. If the certificate comes from an internal CA, Node needs that CA.

```bash
NODE_EXTRA_CA_CERTS=/path/to/internal-ca.pem npm run tenant:smoke -- a
NODE_EXTRA_CA_CERTS=/path/to/internal-ca.pem npm run tenant:smoke -- b
npm run tenant:status
```

`tenant:smoke` signs in as the customer's `tenant-admin` through the public addresses and sends one chat to the offline mock model. It makes a $0.01 test top-up (simulated credit, no payment) and checks the gateway credential stays isolated. It never calls a provider. Then sign in from a browser on the network at `https://a.ai-demo.example.com` and `https://console.ai-demo.example.com`.

## Accounts

| Sign-in | Where | Password |
| --- | --- | --- |
| Vendor console: `vendor-admin` | `https://console…` | `VENDOR_CONSOLE_PASSWORD` in `deploy/platform/.env` |
| Customer administrator: `tenant-admin` | `https://a…`, `https://b…` | `TENANT_ADMIN_PASSWORD` in `deploy/tenants/<id>.env` |
| Customer users: `user-1`, `user-2` | same | `USER_1_PASSWORD`, `USER_2_PASSWORD` in `deploy/tenants/<id>.env` |
| Keycloak administrator: `admin` | SSH tunnel to `http://127.0.0.1:8180/admin/` | `KEYCLOAK_ADMIN_PASSWORD` in `deploy/platform/.env` |

The scripts generate every password and never print one. Hand them to the project owner through your secret store.

## Ports

| Port | Service | Published on |
| --- | --- | --- |
| 8180 | Keycloak | `BIND_ADDRESS` |
| 3100 / 3101 | Customer A web / API | `BIND_ADDRESS` |
| 3200 / 3201 | Customer B web / API | `BIND_ADDRESS` |
| 4070 | Vendor console | `127.0.0.1` |
| 4050 | vendor-control (credit ledger, admin API) | `127.0.0.1` |
| 4000 | LiteLLM admin API (master key) | `127.0.0.1` |

Everything else (databases, RAG engine, provider proxies, object storage) is on internal Docker networks only.

Health checks for monitoring (on the host): `http://127.0.0.1:3101/api/health` (and 3201), `http://127.0.0.1:4050/health/readiness`, `http://127.0.0.1:4000/health/readiness`, and Keycloak's `/health/ready`. Every container also has a Docker health check. The API and the gateway are configured not to log prompts or replies.

## Data and backups

Nothing is backed up automatically. The data lives in these Docker volumes:

| Volume | Holds |
| --- | --- |
| `platform_keycloak-data` | Keycloak's own database (dev mode): every realm, user and password |
| `platform_gateway-db-data` | The credit ledger (authoritative test credit), prices, gateway keys |
| `platform_rag-db-data` | Every customer's knowledge base |
| `tenant-a_postgres-data`, `tenant-b_postgres-data` | Each customer's chats, settings, usage |
| `tenant-a_seaweedfs-data`, `tenant-b_seaweedfs-data` | Each customer's chat images |

Also back up `deploy/platform/.env` and `deploy/tenants/*.env`: without them the databases and keys cannot be reached.

**Never** run `docker compose down -v`, `docker volume prune` or `npm run tenant:down -- <id> --remove`: each deletes data. To free disk space after builds, use `docker builder prune` and `docker image prune` (dangling images only).

## Upgrading

```bash
# back up first (above)
git fetch && git checkout <new commit>
npm run platform:down
npm run platform:build
npm run platform:up
npm run tenant:create -- a
npm run tenant:create -- b
```

Database migrations run by themselves when the containers start: Prisma migrations in each customer API, and an additive schema in vendor-control and the RAG engine. The customers are unavailable for a few minutes while the platform is down.

## Limits of this deployment

This is the POC as it runs on a laptop, moved to one server behind TLS. Before anything beyond an internal demo, see [production gaps](PRODUCTION_GAPS.md). In particular:

- Keycloak runs in development mode (`start-dev`) with its embedded database, and the vendor console has one all-powerful role and no MFA.
- One host, no high availability, no automated backups.
- Customers share the provider accounts. Each customer's per-minute and daily shares are set in `deploy/tenants/<id>.json`. The checked-in values are a third of the free tiers each, for three customers. With only A and B, half each would fit.
- Every model call, including the free tiers, goes to the provider under its data terms. Free-tier Gemini prompts may be used by Google to improve its products, so do not use real customer data.
