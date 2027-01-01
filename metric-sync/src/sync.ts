import { type Binding, type createCredentialVault } from "./credentials/index.js";
import { refreshRevenueCat } from "./credentials/revenuecat.js";
import { MetricReadError, readMetric, supportedMetrics, type MetricInput, type MetricReading } from "./providers/index.js";
import type { Store, StoredConnection } from "./store.js";

export type Source = MetricInput & { refreshToken?: string; expiresAt?: number };
export type Destination = { owner_id: string; metric_id: string; token: string };
type Job = { source: Source; destination: Destination };
type Vault = ReturnType<typeof createCredentialVault>;
type Repository = Pick<Store, "claim" | "create" | "beginRefresh" | "replaceEnvelope" | "finish" | "remove">;

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const clientId = "https://pingroom.io/oauth/revenuecat/client.json";

function binding({ source, destination }: Job): Binding {
  if (typeof destination.owner_id !== "string" || !uuid.test(destination.owner_id)
      || typeof destination.metric_id !== "string" || !uuid.test(destination.metric_id)
      || typeof destination.token !== "string" || !/^prms_[a-f0-9]{64}$/.test(destination.token)
      || typeof source.provider !== "string" || !Object.hasOwn(supportedMetrics, source.provider)
      || !supportedMetrics[source.provider]!.includes(source.metric)
      || (source.refreshToken !== undefined || source.expiresAt !== undefined) &&
        (source.provider !== "revenuecat" || typeof source.refreshToken !== "string"
          || !/^rtk_[A-Za-z0-9._~+/-]+=*$/.test(source.refreshToken) || source.refreshToken.length > 8192
          || !Number.isSafeInteger(source.expiresAt))) {
    throw new Error("Invalid source or destination");
  }
  return { ownerId: destination.owner_id, connectionId: destination.metric_id, provider: source.provider };
}

class Disconnected extends Error {}
class TemporaryFailure extends Error {}

async function destinationRequest(fetcher: typeof fetch, destination: Destination, reading?: MetricReading, sampledAt?: number) {
  // Never send a provider response, project identifier or credentials to the room.
  const body = reading && JSON.stringify({ reading: {
    value: reading.value, format: reading.format, unit: reading.unit, sampled_at: sampledAt,
  } });
  let response: Response;
  try {
    response = await fetcher("https://api.pingroom.io/api/metric-sync/" + destination.metric_id, {
      method: body ? "POST" : "HEAD",
      headers: { Authorization: "Bearer " + destination.token, Accept: "application/json", "Content-Type": "application/json" },
      body, redirect: "error", cache: "no-store", signal: AbortSignal.timeout(10_000),
    });
    await response.body?.cancel();
  } catch {
    throw new TemporaryFailure();
  }
  if (response.status === 410) throw new Disconnected();
  if (response.status === 429 || response.status >= 500) throw new TemporaryFailure();
  if (response.status !== 204 || response.redirected) throw new Error("Destination refused");
}

export class SyncWorker {
  constructor(private readonly store: Repository, private readonly vault: Vault, private readonly fetcher: typeof fetch = fetch) {}

  // Only a trusted intake process uses this entry point. The operator already confirmed the preview.
  async connect(job: Job) {
    const identity = binding(job);
    await destinationRequest(this.fetcher, job.destination);
    await readMetric(job.source, this.fetcher);
    const envelope = await this.vault.seal(identity, JSON.stringify(job));
    await this.store.create({ ...identity, envelope });
  }

  private async readJob(row: StoredConnection): Promise<Job> {
    const job: Job = JSON.parse(await this.vault.open(row, row.envelope));
    const id = binding(job);
    if (id.ownerId !== row.ownerId || id.connectionId !== row.connectionId || id.provider !== row.provider) {
      throw new Error("Connection does not match");
    }
    return job;
  }

  // Claim one bounded lease at a time. No SQL transaction spans an external request.
  async runOne(): Promise<"idle" | "ok" | "retry" | "removed" | "paused" | "superseded"> {
    const row = await this.store.claim();
    if (!row) return "idle";
    const { connectionId, ownerId, lease } = row;
    let result: "ok" | "paused" | "retry" = "ok";
    try {
      const job = await this.readJob(row);
      const { source, destination } = job;
      await destinationRequest(this.fetcher, destination);
      if (source.provider === "revenuecat" && source.refreshToken && source.expiresAt! <= Date.now() / 1000 + 120) {
        // Block future claims before spending a single-use refresh token. Only a committed
        // replacement clears this marker, even if the process dies during the request.
        if (!await this.store.beginRefresh(connectionId, lease)) return "superseded";
        const pair = await refreshRevenueCat({ clientId, refreshToken: source.refreshToken }, this.fetcher);
        source.token = pair.accessToken;
        source.refreshToken = pair.refreshToken;
        source.expiresAt = pair.expiresAt;
        const envelope = await this.vault.seal(row, JSON.stringify(job));
        if (!await this.store.replaceEnvelope(connectionId, lease, envelope)) return "superseded";
      }
      const sampledAt = Math.floor(Date.now() / 1000);
      const reading = await readMetric(source, this.fetcher);
      await destinationRequest(this.fetcher, destination, reading, sampledAt);
    } catch (error) {
      if (error instanceof Disconnected) {
        const removed = await this.store.remove(ownerId, connectionId, lease);
        return removed ? "removed" : "superseded";
      }
      const retry = error instanceof TemporaryFailure || (error instanceof MetricReadError &&
        (error.code === "rate_limited" || error.code === "unavailable"));
      result = retry ? "retry" : "paused";
    }
    return (await this.store.finish(connectionId, lease, result)) ? result : "superseded";
  }
}
