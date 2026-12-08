// Customer deployments on the vendor platform:
//   npm run tenant:create -- <id>            gateway key, Keycloak realm, env file, start the deployment
//   npm run tenant:credits -- <id> <usd>     append a simulated credit grant
//   npm run tenant:status [-- <id>]          spend against credit
//   npm run tenant:down -- <id> [--remove]   stop; --remove also deletes its data, gateway key and realm
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import {
  gateway,
  imageExists,
  keycloakAdmin,
  keycloakUrl,
  providerModels,
  readEnvFile,
  readPlatformEnv,
  root,
  secret,
  syncRealmFrontendUrl,
  tenantCompose,
  tenantsDir,
  tenantUrls,
  waitHealthy,
  webImage,
  writeEnvFile,
  vendor,
} from "./lib.mjs";

const [command, id, ...rest] = process.argv.slice(2);
const usage = () => {
  console.error(
    "Usage: tenant.mjs create <id> | rotate <id> | credits <id> <usd> | status [id] | down <id> [--remove]",
  );
  process.exit(1);
};

const settingsFile = (tenant) => join(tenantsDir, `${tenant}.json`);
const envFile = (tenant) => join(tenantsDir, `${tenant}.env`);
const realmName = (tenant) => `tenant-${tenant}`;
const usd = (value) => `$${Number(value).toFixed(6)}`;
if (id && !/^[a-z0-9][a-z0-9-]{0,19}$/.test(id)) usage();

function settings(tenant) {
  if (!/^[a-z0-9-]{1,20}$/.test(tenant ?? "")) usage();
  if (!existsSync(settingsFile(tenant)))
    throw new Error(`deploy/tenants/${tenant}.json does not exist`);
  return JSON.parse(readFileSync(settingsFile(tenant), "utf8"));
}

/** Models whose credential proxy the platform can run; local mock models are always available. */
function allowedModels(config, platformEnv) {
  const unavailable = Object.entries(providerModels)
    .filter(
      ([key]) =>
        !platformEnv[key]?.trim() ||
        (key === "GROQ_API_KEY" &&
          platformEnv.GROQ_FREE_TIER_CONFIRMED !== "true"),
    )
    .flatMap(([, { models }]) => models);
  return config.models.filter((model) => !unavailable.includes(model));
}

function keySettings(config, models) {
  const limits = Object.entries(config.modelRateLimits ?? {}).filter(
    ([model]) => models.includes(model),
  );
  const pick = (field) =>
    Object.fromEntries(
      limits
        .filter(([, limit]) => limit[field])
        .map(([model, limit]) => [model, limit[field]]),
    );
  return { models, model_rpm_limit: pick("rpm"), model_tpm_limit: pick("tpm") };
}

/** The customer's web and API addresses in the realm's browser clients. */
const clientAddresses = (web, api) => ({
  "enterprise-ai-web": {
    rootUrl: web,
    baseUrl: web,
    redirectUris: [`${web}/*`],
    webOrigins: [web],
  },
  "enterprise-ai-swagger": {
    redirectUris: [`${api}/api/docs/oauth2-redirect.html`],
    webOrigins: [api],
  },
});

/** The realm template of the single-installation stack, with this customer's name and addresses. */
function realmFor(config, web, api) {
  const realm = JSON.parse(
    readFileSync(
      join(root, "infra", "keycloak", "enterprise-ai-realm.json"),
      "utf8",
    ),
  );
  realm.realm = realmName(config.id);
  realm.displayName = config.name;
  realm.users = []; // Never copy the shared demo accounts into customer realms.
  const addresses = clientAddresses(web, api);
  for (const client of realm.clients)
    Object.assign(client, addresses[client.clientId] ?? {});
  return realm;
}

/** Keeps the browser clients of an existing realm on the customer's current addresses. */
async function syncClientAddresses(admin, realmPath, web, api) {
  for (const [clientId, addresses] of Object.entries(clientAddresses(web, api))) {
    const [client] = await (
      await admin(`${realmPath}/clients?clientId=${clientId}`)
    ).json();
    if (!client) continue;
    const response = await admin(`${realmPath}/clients/${client.id}`, {
      method: "PUT",
      body: { ...client, ...addresses },
    });
    if (!response.ok)
      throw new Error(`Updating the addresses of client ${clientId} failed (${response.status})`);
  }
}

const APP_ROLES = ["ADMIN", "USER"];
const LEGACY_USERS = new Set(["admin", "employee1", "employee2"]);
/** Each sign-in's password is kept in <id>.env under a name derived from its username. */
const passwordVar = (username) =>
  `${username.toUpperCase().replace(/[^A-Z0-9]+/g, "_")}_PASSWORD`;

/** The realm's sign-ins: tenant-admin plus the optional "users" list in <id>.json. */
function realmAccounts(config) {
  const list = [
    {
      username: "tenant-admin",
      lastName: "Administrator",
      email: `admin@${config.id}.example.test`,
      roles: APP_ROLES,
    },
    ...(config.users ?? []).map((user) => ({
      username: user.username,
      lastName: user.name ?? user.username,
      email: `${user.username}@${config.id}.example.test`,
      roles: user.roles ?? ["USER"],
    })),
  ];
  const vars = new Set();
  for (const user of list) {
    if (
      !/^[a-z0-9][a-z0-9._-]{0,39}$/.test(user.username ?? "") ||
      LEGACY_USERS.has(user.username) ||
      vars.has(passwordVar(user.username))
    )
      throw new Error(
        `deploy/tenants/${config.id}.json: invalid or duplicate username ${user.username}`,
      );
    if (
      !Array.isArray(user.roles) ||
      !user.roles.length ||
      user.roles.some((role) => !APP_ROLES.includes(role))
    )
      throw new Error(
        `deploy/tenants/${config.id}.json: roles of ${user.username} must be a list of ${APP_ROLES.join(", ")}`,
      );
    vars.add(passwordVar(user.username));
  }
  return list;
}

/** Creates missing sign-ins and keeps their app roles as configured. Existing passwords are left alone. */
async function syncAccounts(admin, realmPath, config, accounts, passwords) {
  const roles = new Map(
    await Promise.all(
      APP_ROLES.map(async (role) => [
        role,
        await (await admin(`${realmPath}/roles/${role}`)).json(),
      ]),
    ),
  );
  const find = async (username) =>
    (
      await (
        await admin(
          `${realmPath}/users?username=${encodeURIComponent(username)}&exact=true`,
        )
      ).json()
    )[0];
  for (const account of accounts) {
    let user = await find(account.username);
    if (!user) {
      const response = await admin(`${realmPath}/users`, {
        method: "POST",
        body: {
          username: account.username,
          enabled: true,
          firstName: config.name,
          lastName: account.lastName,
          email: account.email,
          emailVerified: true,
          credentials: [
            {
              type: "password",
              value: passwords[passwordVar(account.username)],
              temporary: false,
            },
          ],
        },
      });
      if (!response.ok) throw new Error(`Cannot create ${account.username}`);
      user = await find(account.username);
    }
    const mappings = `${realmPath}/users/${user.id}/role-mappings/realm`;
    const current = await (await admin(mappings)).json();
    const extra = current.filter(
      (role) =>
        APP_ROLES.includes(role.name) && !account.roles.includes(role.name),
    );
    const added = await admin(mappings, {
      method: "POST",
      body: account.roles.map((role) => roles.get(role)),
    });
    const removed = extra.length
      ? await admin(mappings, { method: "DELETE", body: extra })
      : { ok: true };
    if (!added.ok || !removed.ok)
      throw new Error(`Cannot assign the roles of ${account.username}`);
  }
}

/** The key pair of the customer's own image storage, generated once and then kept. */
const storageKeys = (tenant, env) => ({
  TENANT_S3_ACCESS_KEY_ID:
    env?.TENANT_S3_ACCESS_KEY_ID ?? `tenant-${tenant}-${secret(8)}`,
  TENANT_S3_SECRET_ACCESS_KEY: env?.TENANT_S3_SECRET_ACCESS_KEY ?? secret(24),
});

async function create(tenant) {
  if (!id) usage();
  if (!existsSync(settingsFile(tenant))) {
    const config = await vendor(`/admin/tenants/${tenant}/config`);
    writeFileSync(settingsFile(tenant), `${JSON.stringify(config, null, 2)}\n`);
  }
  const config = settings(tenant);
  // Checked before anything is provisioned: the brand's web image comes from platform:build.
  const image = webImage(config.brand);
  if (!imageExists(image))
    throw new Error(
      `${image} is missing: stop the platform and run npm run platform:build, which builds every brand in deploy/tenants`,
    );
  const platformEnv = readPlatformEnv();
  const existing = readEnvFile(envFile(tenant));
  const accounts = realmAccounts(config);
  const { web, api } = tenantUrls(config, platformEnv);
  const models = allowedModels(config, platformEnv);

  // One team per tenant. Credit is authoritative in vendor-control, not LiteLLM's async spend cache.
  // Only vendor-control can reach LiteLLM from the tenant network.
  const teamId = `tenant-${tenant}`;
  const team = await gateway(`/team/info?team_id=${teamId}`).catch(() => null);
  const teamBody = {
    team_id: teamId,
    team_alias: config.name,
    models,
    max_budget: null,
  };
  await gateway(team ? "/team/update" : "/team/new", {
    method: "POST",
    body: teamBody,
  });
  let key = existing?.LITELLM_API_KEY;
  let openingCredit = config.initialCreditUsd;
  if (key) {
    const { info } = await gateway(`/key/info?key=${encodeURIComponent(key)}`);
    openingCredit =
      existing.VENDOR_MIGRATION_OPENING_USD ??
      Math.max(
        0,
        (info.max_budget ?? config.initialCreditUsd) - (info.spend ?? 0),
      ).toFixed(9);
    await gateway("/key/update", {
      method: "POST",
      body: {
        key,
        team_id: teamId,
        max_budget: null,
        ...keySettings(config, models),
      },
    });
  } else {
    const created = await gateway("/key/generate", {
      method: "POST",
      body: {
        key_alias: realmName(tenant),
        max_budget: null,
        team_id: teamId,
        ...keySettings(config, models),
        metadata: {
          tenant,
          name: config.name,
          creditGrants: [
            { at: new Date().toISOString(), usd: config.initialCreditUsd },
          ],
        },
      },
    });
    key = created.key;
  }
  // Save generated credentials before external provisioning steps, so interrupted setup is resumable.
  const passwords = Object.fromEntries(
    accounts.map(({ username }) => [
      passwordVar(username),
      existing?.[passwordVar(username)] ?? secret(16),
    ]),
  );
  writeEnvFile(
    envFile(tenant),
    {
      ...existing,
      LITELLM_API_KEY: key,
      ...passwords,
      VENDOR_MIGRATION_OPENING_USD: openingCredit,
    },
    "Tenant provisioning secrets. Never commit.",
  );
  // The customer's staff list and brand stay out of vendor-control.
  const { users: _staff, brand: _brand, ...vendorConfig } = config;
  await vendor("/admin/register", {
    method: "POST",
    body: { config: { ...vendorConfig, models }, key, openingCredit },
  });

  const admin = await keycloakAdmin(platformEnv);
  if ((await admin(`/realms/${realmName(tenant)}`)).status === 404) {
    const response = await admin("/realms", {
      method: "POST",
      body: realmFor(config, web, api),
    });
    if (!response.ok)
      throw new Error(
        `Creating realm ${realmName(tenant)} failed (${response.status}): ${await response.text()}`,
      );
  }
  const realmPath = `/realms/${realmName(tenant)}`;
  // A realm created earlier follows changed addresses (deploy/platform/.env) too.
  await syncRealmFrontendUrl(admin, realmName(tenant), platformEnv);
  await syncClientAddresses(admin, realmPath, web, api);

  // Preserve historical data, but disable inherited demo logins. Give each realm a unique admin.
  const usersResponse = await admin(`${realmPath}/users?max=1000`);
  if (!usersResponse.ok) throw new Error("Cannot list tenant realm users");
  const realmUsers = await usersResponse.json();
  for (const user of realmUsers.filter((u) => LEGACY_USERS.has(u.username))) {
    const response = await admin(`${realmPath}/users/${user.id}`, {
      method: "PUT",
      body: { enabled: false },
    });
    if (!response.ok) throw new Error("Cannot disable inherited demo account");
  }
  await syncAccounts(admin, realmPath, config, accounts, passwords);

  writeEnvFile(
    envFile(tenant),
    {
      ...existing,
      TENANT_DB_PASSWORD: existing?.TENANT_DB_PASSWORD ?? secret(16),
      ...storageKeys(tenant, existing),
      ...passwords,
      VENDOR_MIGRATION_OPENING_USD: openingCredit,
      LITELLM_API_KEY: key,
      KEYCLOAK_PUBLIC_URL: keycloakUrl(platformEnv),
      KEYCLOAK_REALM: realmName(tenant),
      WEB_PUBLIC_URL: web,
      API_PUBLIC_URL: api,
      WEB_IMAGE: image,
      WEB_PORT: config.webPort,
      API_PORT: config.apiPort,
      // 127.0.0.1 behind a reverse proxy on this host (docs/SERVER_DEPLOYMENT.md).
      BIND_ADDRESS: platformEnv.BIND_ADDRESS || "0.0.0.0",
      SWAGGER_ENABLED: platformEnv.SWAGGER_ENABLED || "true",
      EXTERNAL_DAILY_REQUEST_LIMIT: config.dailyExternalLimits.requests,
      EXTERNAL_DAILY_TOKEN_LIMIT: config.dailyExternalLimits.tokens,
      RAG_EXTERNAL_BATCH_SIZE: config.embeddingBatch.size,
      RAG_EXTERNAL_BATCH_INTERVAL_MS: config.embeddingBatch.intervalMs,
    },
    `Customer ${tenant}: generated by npm run tenant:create. Never commit this file.`,
  );

  tenantCompose(tenant, ["up", "-d"]);
  await waitHealthy([
    `tenant-${tenant}-backend-1`,
    `tenant-${tenant}-frontend-1`,
  ]);
  console.log(
    `${config.name} is up: ${web} (realm ${realmName(tenant)}, API ${api})`,
  );
  console.log(`Models: ${models.join(", ")}`);
  console.log(
    `Sign-ins: ${accounts.map(({ username, roles }) => `${username} (${roles.join("+")})`).join(", ")}; each password is <USERNAME>_PASSWORD in deploy/tenants/${tenant}.env (not printed).`,
  );
}

async function credits(tenant, args) {
  settings(tenant);
  const amount = args[0];
  if (!amount || amount === "--set")
    throw new Error(
      "Use a positive credit grant, not --set; history is immutable.",
    );
  const receipt = await vendor(`/admin/tenants/${tenant}/credits`, {
    method: "POST",
    body: { amount, reference: randomUUID() },
  });
  console.log(
    `${receipt.id}: granted ${usd(receipt.amount)} simulated USD. No payment collected.`,
  );
}

async function status(only) {
  const tenants = await vendor("/admin/tenants");
  // Knowledge totals come from the RAG engine; credit still shows if it is down.
  const rag = await vendor("/admin/rag/usage").catch(() => null);
  const used = new Map((rag?.tenants ?? []).map((u) => [u.tenant, u]));
  console.table(
    tenants
      .filter((t) => !only || t.id === only)
      .map((t) => ({
        customer: t.id,
        credit: usd(t.credit.limit),
        spent: usd(t.credit.spent),
        reserved: usd(t.credit.reserved),
        remaining: usd(t.credit.remaining),
        enabled: t.enabled,
        models: t.config.models.join(" "),
        knowledge: rag
          ? `${used.get(t.id)?.documents ?? 0}/${t.rag.maxDocuments} docs, ${used.get(t.id)?.chunks ?? 0}/${t.rag.maxTotalChunks} chunks`
          : "unavailable",
        images: t.imagesEntitled.length
          ? `${t.imagesEntitled.join(" ")}, ${t.images.maxImages} a chat`
          : "off",
      })),
  );
}

async function rotate(tenant) {
  const config = settings(tenant);
  const env = readEnvFile(envFile(tenant));
  if (!env) throw new Error("Create tenant first");
  const models = allowedModels(config, readPlatformEnv());
  const { key } = await gateway("/key/generate", {
    method: "POST",
    body: {
      team_id: `tenant-${tenant}`,
      // LiteLLM requires unique aliases while both the old and replacement key coexist.
      key_alias: `tenant-${tenant}-${randomUUID().slice(0, 8)}`,
      max_budget: null,
      ...keySettings(config, models),
    },
  });
  await vendor("/admin/register", {
    method: "POST",
    body: { config: { ...config, models }, key },
  });
  writeEnvFile(
    envFile(tenant),
    { ...env, ...storageKeys(tenant, env), LITELLM_API_KEY: key },
    "Tenant secrets. Never commit.",
  );
  await gateway("/key/delete", {
    method: "POST",
    body: { keys: [env.LITELLM_API_KEY] },
  });
  tenantCompose(tenant, ["up", "-d", "backend"]);
  await waitHealthy([`tenant-${tenant}-backend-1`]);
  console.log(
    `Tenant ${tenant} credential rotated; old credential revoked. Balance/history preserved.`,
  );
}

async function down(tenant, args) {
  settings(tenant);
  const remove = args.includes("--remove");
  // Compose reads the whole file, so a customer created before image storage needs its key pair to stop.
  const existing = readEnvFile(envFile(tenant));
  if (existing && !existing.TENANT_S3_ACCESS_KEY_ID)
    writeEnvFile(
      envFile(tenant),
      { ...existing, ...storageKeys(tenant, existing) },
      "Tenant secrets. Never commit.",
    );
  tenantCompose(tenant, ["down", ...(remove ? ["--volumes"] : [])]);
  if (!remove) return;
  await vendor(`/admin/tenants/${tenant}`, {
    method: "PATCH",
    body: { enabled: false },
  });
  const env = readEnvFile(envFile(tenant));
  if (env?.LITELLM_API_KEY)
    await gateway("/key/delete", {
      method: "POST",
      body: { keys: [env.LITELLM_API_KEY] },
    });
  const admin = await keycloakAdmin();
  await admin(`/realms/${realmName(tenant)}`, { method: "DELETE" });
  // Otherwise a tenant created again with this id would inherit the documents.
  await vendor(`/admin/tenants/${tenant}/rag-data`, { method: "DELETE" });
  rmSync(envFile(tenant), { force: true });
  console.log(
    `Customer ${tenant} removed: data, knowledge base, gateway key and realm deleted.`,
  );
}

if (command === "create") await create(id);
else if (command === "rotate") await rotate(id);
else if (command === "credits") await credits(id, rest);
else if (command === "status") await status(id);
else if (command === "down") await down(id, rest);
else usage();
