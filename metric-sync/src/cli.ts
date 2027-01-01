import { isAbsolute } from "node:path";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import common from "oci-common";
import pg from "pg";
import { createCredentialVault, createOracleKeyManager } from "./credentials/index.js";
import { readMetric, supportedMetrics, MetricReadError } from "./providers/index.js";
import { Store } from "./store.js";
import { SyncWorker } from "./sync.js";

function required(key: string): string {
  const value = process.env[key];
  if (!value) throw new Error("Missing configuration");
  return value;
}

function createPool() {
  // Do not accept arbitrary connection URL parameters that could override TLS.
  const host = required("SYNC_DB_HOST");
  if (!/^[a-zA-Z0-9.-]+$/.test(host)) throw new Error("Invalid database host");
  return new pg.Pool({
    host, port: Number(process.env.SYNC_DB_PORT ?? "26257"),
    database: required("SYNC_DB_NAME"), user: required("SYNC_DB_USER"),
    password: required("SYNC_DB_PASSWORD"),
    ssl: { rejectUnauthorized: true, ca: process.env.SYNC_DB_CA ? readFileSync(process.env.SYNC_DB_CA) : undefined },
    connectionTimeoutMillis: 8000, query_timeout: 10000, max: 2,
  });
}

function kmsClient() {
  const file = required("SYNC_OCI_CONFIG");
  const profile = required("SYNC_OCI_PROFILE");
  if (!isAbsolute(file) || profile === "DEFAULT") throw new Error("Invalid OCI configuration");
  const fields = common.ConfigFileReader.parseFileFromPath(file, profile).profileCredentials.configurationsByProfile.get(profile);
  if (!["region", "user", "fingerprint", "key_file", "tenancy"].every(k => fields?.get(k))
    || fields?.get("region") !== "eu-frankfurt-1") throw new Error("Invalid OCI profile");
  return createOracleKeyManager({
    endpoint: required("SYNC_KMS_ENDPOINT"), keyId: required("SYNC_KMS_KEY_ID"),
    authenticationDetailsProvider: new common.ConfigFileAuthenticationDetailsProvider(file, profile),
  });
}

// Receive secrets only through a pipe. Never echo raw arguments, errors or stdin.
async function input() {
  if (process.stdin.isTTY) throw new Error();
  let text = "";
  process.stdin.setEncoding("utf8");
  for await (const part of process.stdin) {
    text += part;
    if (text.length > 32768) throw new Error();
  }
  return JSON.parse(text);
}

async function run() {
  const command = process.argv[2];
  if (process.argv.length !== 3) throw new Error();
  if (command === "catalog") return supportedMetrics;
  if (command === "preview") return readMetric(await input());
  if (command === "check-kms") {
    const kms = kmsClient();
    try {
      const vault = createCredentialVault(kms);
      const binding = { ownerId: randomUUID(), connectionId: randomUUID(), provider: "probe" };
      const marker = randomUUID();
      const envelope = await vault.seal(binding, marker);
      if (await vault.open(binding, envelope) !== marker) throw new Error();
      return { verified: true };
    } finally {
      kms.close();
    }
  }
  if (command !== "connect" && command !== "tick" && command !== "remove") throw new Error();
  const pool = createPool();
  try {
    const store = new Store(pool);
    if (command === "remove") {
      const { owner_id, metric_id } = await input();
      return { removed: await store.remove(owner_id, metric_id) };
    }
    const kms = kmsClient();
    try {
      const worker = new SyncWorker(store, createCredentialVault(kms));
      if (command === "connect") {
        const request = await input();
        if (request.confirmPublish !== true) throw new Error();
        await worker.connect({ source: request.source, destination: request.destination });
        return { connected: true };
      }
      const results: Record<string, number> = {};
      for (let i = 0; i < 20; i++) {
        const result = await worker.runOne();
        if (result === "idle") break;
        results[result] = (results[result] ?? 0) + 1;
      }
      return results;
    } finally {
      kms.close();
    }
  } finally {
    await pool.end();
  }
}

try {
  console.log(JSON.stringify(await run()));
} catch (error) {
  console.error(error instanceof MetricReadError ? error.code : "Metric sync failed. Check input, configuration and access.");
  process.exitCode = 1;
}
