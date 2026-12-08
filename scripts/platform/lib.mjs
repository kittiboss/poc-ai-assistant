// Shared helpers for the vendor platform scripts (Node built-ins only).
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
export const platformDir = join(root, 'deploy', 'platform');
export const platformEnvFile = join(platformDir, '.env');
export const tenantsDir = join(root, 'deploy', 'tenants');
export const tenantComposeFile = join(root, 'deploy', 'tenant', 'docker-compose.yml');
export const gatewayUrl = process.env.GATEWAY_URL || 'http://127.0.0.1:4000';
export const vendorUrl = process.env.VENDOR_URL || 'http://127.0.0.1:4050';

export async function vendor(path, { method = 'GET', body, key = readPlatformEnv().VENDOR_ADMIN_KEY } = {}) {
  const response = await fetch(`${vendorUrl}${path}`, {
    method, headers: { Authorization: `Bearer ${key}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!response.ok) throw new Error(`Vendor service ${method} ${path} failed (${response.status})`);
  return response.json();
}

/** Platform models served through each credential proxy; a customer key only lists models whose proxy can run. */
export const providerModels = {
  GEMINI_API_KEY: { profile: 'gemini', models: ['google-gemini', 'gemini-embedding'] },
  GROQ_API_KEY: { profile: 'groq', models: ['groq-llama', 'groq-vision'] },
  OPENROUTER_API_KEY: { profile: 'openrouter', models: ['openrouter-free'] },
};

/**
 * A customer's web image. The brand is compiled into the web app (NEXT_PUBLIC_BRAND), so each brand a
 * customer config names (`"brand"`, an id in apps/web/config/brands) has its own image.
 */
export function webImage(brand = 'default') {
  if (!/^[a-z0-9][a-z0-9-]{0,29}$/.test(brand)) throw new Error(`Invalid brand "${brand}"`);
  return brand === 'default' ? 'enterprise-ai/web:local' : `enterprise-ai/web:brand-${brand}`;
}

/** The brands other than the default that the customer configs in deploy/tenants name. */
export const tenantBrands = () => [
  ...new Set(
    readdirSync(tenantsDir)
      .filter((file) => file.endsWith('.json'))
      .map((file) => JSON.parse(readFileSync(join(tenantsDir, file), 'utf8')).brand ?? 'default')
      .filter((brand) => brand !== 'default'),
  ),
];

export const imageExists = (image) => spawnSync('docker', ['image', 'inspect', image], { stdio: 'ignore' }).status === 0;

/** KEY=value lines; blank lines and # comments are ignored. */
export function parseEnv(text) {
  return Object.fromEntries(
    text
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith('#') && line.includes('='))
      .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]),
  );
}

export const readEnvFile = (file) => (existsSync(file) ? parseEnv(readFileSync(file, 'utf8')) : undefined);

/** Secrets only: readable by the owner alone. */
export function writeEnvFile(file, values, header) {
  const lines = Object.entries(values).map(([key, value]) => `${key}=${value}`);
  writeFileSync(file, `${header ? `# ${header}\n` : ''}${lines.join('\n')}\n`, { mode: 0o600 });
  chmodSync(file, 0o600);
}

/** Appends settings to an env file, keeping what (and how) someone already wrote in it. */
export function addToEnvFile(file, values) {
  const text = readFileSync(file, 'utf8');
  const lines = Object.entries(values).map(([key, value]) => `${key}=${value}`);
  writeFileSync(file, `${text}${text.endsWith('\n') ? '' : '\n'}${lines.join('\n')}\n`, { mode: 0o600 });
  chmodSync(file, 0o600);
}

export function readPlatformEnv() {
  const env = readEnvFile(platformEnvFile);
  if (!env) throw new Error('deploy/platform/.env is missing: run npm run platform:up first');
  return env;
}

export const secret = (bytes = 24) => randomBytes(bytes).toString('hex');

/** The provider profiles to start: one per provider key present in the platform's env. */
export const platformProfiles = (env) =>
  Object.entries(providerModels)
    .filter(([key]) => env[key]?.trim())
    .map(([, { profile }]) => profile);

export function run(command, args, { cwd = root, capture = false } = {}) {
  const result = spawnSync(command, args, { cwd, stdio: capture ? 'pipe' : 'inherit', encoding: 'utf8' });
  if (result.status !== 0) {
    const detail = capture ? `\n${result.stderr || result.stdout}` : '';
    throw new Error(`${command} ${args.join(' ')} failed (exit ${result.status})${detail}`);
  }
  return result.stdout;
}

export const platformCompose = (args, env = readPlatformEnv(), options) =>
  run(
    'docker',
    ['compose', '--env-file', platformEnvFile, ...platformProfiles(env).flatMap((profile) => ['--profile', profile]), ...args],
    { cwd: platformDir, ...options },
  );

export const tenantCompose = (id, args, options) =>
  run(
    'docker',
    ['compose', '-p', `tenant-${id}`, '--env-file', join(tenantsDir, `${id}.env`), '-f', tenantComposeFile, ...args],
    options,
  );

export async function waitHealthy(containers, timeoutMs = 300_000) {
  const started = Date.now();
  for (const container of containers) {
    for (;;) {
      const result = spawnSync('docker', ['inspect', '-f', '{{.State.Health.Status}}', container], { encoding: 'utf8' });
      if (result.stdout.trim() === 'healthy') break;
      if (Date.now() - started > timeoutMs) throw new Error(`${container} did not become healthy`);
      await new Promise((resolve) => setTimeout(resolve, 3000));
    }
  }
}

/** The gateway's admin API, called with the platform master key. */
export async function gateway(path, { method = 'GET', body, key = readPlatformEnv().LITELLM_MASTER_KEY } = {}) {
  const response = await fetch(`${gatewayUrl}${path}`, {
    method,
    headers: { Authorization: `Bearer ${key}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`gateway ${method} ${path.split('?')[0]} failed (${response.status})`);
  return text ? JSON.parse(text) : undefined;
}

/**
 * A browser-facing address from deploy/platform/.env, or the local default when it is not set. On a
 * server these are the reverse proxy's HTTPS addresses (docs/SERVER_DEPLOYMENT.md): the web apps sign
 * in with PKCE, which browsers allow only over HTTPS or on localhost.
 */
function publicUrl(name, value, fallback, { origin = true } = {}) {
  let url = value?.trim() || fallback;
  while (url.endsWith('/')) url = url.slice(0, -1);
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`${name} in deploy/platform/.env is not a URL: ${url}`);
  }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.search || parsed.hash)
    throw new Error(`${name} in deploy/platform/.env must be an http(s) address without ? or #: ${url}`);
  // The web apps and the API are served from the root of their host name (no Next.js basePath).
  if (origin && parsed.pathname !== '/')
    throw new Error(`${name} in deploy/platform/.env must be a host name without a path: ${url}`);
  return url;
}

/** Keycloak as browsers reach it, and the issuer of every customer and vendor token. */
export const keycloakUrl = (env = readPlatformEnv()) =>
  publicUrl('KEYCLOAK_PUBLIC_URL', env.KEYCLOAK_PUBLIC_URL, `http://localhost:${env.KEYCLOAK_PORT || 8180}`, { origin: false });

/** The vendor console (apps/vendor-console) as browsers reach it; `next dev` uses the same local port. */
export const consoleUrl = (env = readPlatformEnv()) =>
  publicUrl('VENDOR_CONSOLE_PUBLIC_URL', env.VENDOR_CONSOLE_PUBLIC_URL, `http://localhost:${env.VENDOR_CONSOLE_PORT || 4070}`);

/**
 * A customer's web and API addresses. TENANT_WEB_URL and TENANT_API_URL are templates in which
 * {id}, {webPort} and {apiPort} stand for the customer's values; both may name the same origin when
 * the reverse proxy sends /api/ to the API.
 */
export function tenantUrls(config, env = readPlatformEnv()) {
  const fill = (template) =>
    template.replaceAll('{id}', config.id).replaceAll('{webPort}', config.webPort).replaceAll('{apiPort}', config.apiPort);
  return {
    web: publicUrl('TENANT_WEB_URL', fill(env.TENANT_WEB_URL || 'http://localhost:{webPort}'), ''),
    api: publicUrl('TENANT_API_URL', fill(env.TENANT_API_URL || 'http://localhost:{apiPort}'), ''),
  };
}

/**
 * Pins a realm's frontend URL to Keycloak's public address. Its tokens then carry that issuer
 * however the request arrives (through the reverse proxy, or from a script on this host), and its
 * sign-in pages link to that address.
 */
export async function syncRealmFrontendUrl(admin, realm, env = readPlatformEnv()) {
  const frontendUrl = keycloakUrl(env);
  const response = await admin(`/realms/${realm}`);
  if (!response.ok) throw new Error(`Reading realm ${realm} failed (${response.status})`);
  const { attributes = {} } = await response.json();
  if (attributes.frontendUrl === frontendUrl) return;
  const updated = await admin(`/realms/${realm}`, { method: 'PUT', body: { attributes: { ...attributes, frontendUrl } } });
  if (!updated.ok) throw new Error(`Setting the frontend URL of realm ${realm} failed (${updated.status}): ${await updated.text()}`);
}

/** Keycloak's admin REST API, signed in to the master realm as the platform admin, on this host only. */
export async function keycloakAdmin(env = readPlatformEnv()) {
  const base = `http://127.0.0.1:${env.KEYCLOAK_PORT || 8180}`;
  const tokenResponse = await fetch(`${base}/realms/master/protocol/openid-connect/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'password',
      client_id: 'admin-cli',
      username: env.KEYCLOAK_ADMIN || 'admin',
      password: env.KEYCLOAK_ADMIN_PASSWORD,
    }),
  });
  if (!tokenResponse.ok) throw new Error(`Keycloak admin sign-in failed (${tokenResponse.status})`);
  const { access_token: token } = await tokenResponse.json();
  return (path, { method = 'GET', body } = {}) =>
    fetch(`${base}/admin${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
}
