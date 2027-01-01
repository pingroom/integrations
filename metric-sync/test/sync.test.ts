import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { createCredentialVault } from "../src/credentials/index.js";
import type { Store, StoredConnection } from "../src/store.js";
import { SyncWorker, type Source } from "../src/sync.js";

const destination = { owner_id: randomUUID(), metric_id: randomUUID(), token: "prms_" + "a".repeat(64) };
const source = {
  provider: "revenuecat", project: "projPrivate", metric: "mrr", token: "atk_demo", refreshToken: "rtk_demo",
};
const roomUrl = "https://api.pingroom.io/api/metric-sync/" + destination.metric_id;
const providerUrl = "https://api.revenuecat.com/v2/projects/projPrivate/metrics/overview?currency=USD";
const lease = randomUUID();
const status = (code: number) => new Response(null, { status: code });
const reading = () => Response.json({
  currency: "USD", metrics: [
    { id: "mrr", value: 123.45, last_updated_at: Date.now() },
    { id: "revenue", value: 88888, unrelated: "private details" },
  ],
});
const rotated = () => Response.json({
  access_token: "atk_rotated", refresh_token: "rtk_rotated", token_type: "bearer", expires_in: 3600,
  scope: "project_configuration:projects:read charts_metrics:overview:read",
});

function harness() {
  const keys = new Map<string, Uint8Array>();
  const vault = createCredentialVault({
    async wrap(key) {
      const id = randomUUID();
      keys.set(id, key.slice());
      return id;
    },
    async unwrap(id) { return keys.get(id)!.slice(); },
  });
  let row: StoredConnection | undefined;
  const store = {
    create: vi.fn<Store["create"]>(async (data) => { row = structuredClone(data); }),
    claim: vi.fn<Store["claim"]>(async () => row ? { ...row, lease } : null),
    beginRefresh: vi.fn<Store["beginRefresh"]>().mockResolvedValue(true),
    finish: vi.fn<Store["finish"]>().mockResolvedValue(true),
    replaceEnvelope: vi.fn<Store["replaceEnvelope"]>(async (_id, _lease, envelope) => {
      row!.envelope = envelope;
      return true;
    }),
    remove: vi.fn<Store["remove"]>(async () => { row = undefined; return true; }),
  };
  const fetcher = vi.fn<typeof fetch>();
  const worker = new SyncWorker(store, vault, fetcher);
  return { worker, fetcher, vault, store, row: () => row! };
}

async function connected(input: Source = { ...source, expiresAt: Math.floor(Date.now() / 1000) + 3600 }) {
  const h = harness();
  h.fetcher.mockResolvedValueOnce(status(204)).mockResolvedValueOnce(reading());
  await h.worker.connect({ source: input, destination });
  expect(h.fetcher.mock.calls.map(([url, init]) => [url, init?.method])).toEqual([
    [roomUrl, "HEAD"], [providerUrl, "GET"],
  ]);
  h.fetcher.mockClear();
  return h;
}

describe("metric synchronization", () => {
  it("does no network work when idle or before a job binding is valid", async () => {
    const { worker, fetcher, store } = harness();
    expect(await worker.runOne()).toBe("idle");
    await expect(worker.connect({ source: { ...source, expiresAt: 100 }, destination: { ...destination, token: "invalid" } }))
      .rejects.toThrow();
    expect(fetcher).not.toHaveBeenCalled();
    expect(store.create).not.toHaveBeenCalled();
  });

  it("refuses to store an unverified destination or denied provider", async () => {
    const { worker, fetcher, store } = harness();
    const job = { source: { ...source, expiresAt: 100 }, destination };
    fetcher.mockResolvedValueOnce(status(410));
    await expect(worker.connect(job)).rejects.toThrow();
    expect(fetcher).toHaveBeenCalledTimes(1);
    fetcher.mockResolvedValueOnce(status(204)).mockResolvedValueOnce(status(403));
    await expect(worker.connect(job)).rejects.toThrow();
    expect(store.create).not.toHaveBeenCalled();
  });

  it("separates credentials, stores ciphertext and posts only the selected aggregate", async () => {
    const { worker, fetcher, store } = await connected();
    const stored = JSON.stringify(store.create.mock.calls);
    for (const value of [destination.token, source.token, source.refreshToken, source.project]) {
      expect(stored).not.toContain(value);
    }
    fetcher.mockResolvedValueOnce(status(204)).mockResolvedValueOnce(reading()).mockResolvedValueOnce(status(204));
    expect(await worker.runOne()).toBe("ok");
    expect(fetcher.mock.calls.map(([url, init]) => [
      url, init?.method, new Headers(init?.headers).get("authorization"), init?.redirect,
    ])).toEqual([
      [roomUrl, "HEAD", "Bearer " + destination.token, "error"],
      [providerUrl, "GET", "Bearer " + source.token, "error"],
      [roomUrl, "POST", "Bearer " + destination.token, "error"],
    ]);
    expect(JSON.parse(String(fetcher.mock.calls[2]![1]?.body))).toEqual({
      reading: { value: 123.45, format: "currency", unit: "USD", sampled_at: expect.any(Number) },
    });
    expect(store.beginRefresh).not.toHaveBeenCalled();
    expect(store.replaceEnvelope).not.toHaveBeenCalled();
    expect(store.finish).toHaveBeenCalledWith(destination.metric_id, lease, "ok");
  });

  it.each(["preflight", "publication"])("removes a revoked connection on 410 during %s", async phase => {
    const { worker, fetcher, store } = await connected();
    if (phase === "publication") fetcher.mockResolvedValueOnce(status(204)).mockResolvedValueOnce(reading());
    fetcher.mockResolvedValueOnce(status(410));
    expect(await worker.runOne()).toBe("removed");
    expect(fetcher).toHaveBeenCalledTimes(phase === "preflight" ? 1 : 3);
    expect(store.remove).toHaveBeenCalledWith(destination.owner_id, destination.metric_id, lease);
    expect(store.finish).not.toHaveBeenCalled();
    expect(await worker.runOne()).toBe("idle");
  });

  it.each([
    [[429], "retry"], [[204, 429], "retry"], [[204, 200, 429], "retry"], [[204, 503], "retry"],
    [[204, 403], "paused"], [[401], "paused"], [[302], "paused"],
  ] as const)("handles status sequence %j as %s", async (statuses, expected) => {
    const { worker, fetcher, store } = await connected();
    for (const code of statuses) fetcher.mockResolvedValueOnce(code === 200 ? reading() : status(code));
    expect(await worker.runOne()).toBe(expected);
    expect(fetcher).toHaveBeenCalledTimes(statuses.length);
    expect(store.finish).toHaveBeenCalledWith(destination.metric_id, lease, expected);
    expect(store.remove).not.toHaveBeenCalled();
  });

  it.each(["ownerId", "connectionId", "provider"] as const)("rejects swapped %s before any network call", async field => {
    const { worker, row, fetcher } = await connected();
    row()[field] = field === "provider" ? "stripe" : randomUUID();
    expect(await worker.runOne()).toBe("paused");
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("also rejects mismatched destination IDs inside an authenticated job", async () => {
    const { worker, row, vault, fetcher } = await connected();
    row().envelope = await vault.seal(row(), JSON.stringify({
      source: { ...source, expiresAt: 100 }, destination: { ...destination, metric_id: randomUUID() },
    }));
    expect(await worker.runOne()).toBe("paused");
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("saves the new encrypted OAuth pair under lease before reading the provider", async () => {
    const { worker, fetcher, store, row, vault } = await connected({ ...source, expiresAt: 100 });
    fetcher.mockResolvedValueOnce(status(204)).mockResolvedValueOnce(rotated())
      .mockResolvedValueOnce(reading()).mockResolvedValueOnce(status(204));
    expect(await worker.runOne()).toBe("ok");
    expect(fetcher.mock.calls[1]![0]).toBe("https://api.revenuecat.com/oauth2/token");
    expect(store.beginRefresh).toHaveBeenCalledWith(destination.metric_id, lease);
    expect(store.beginRefresh.mock.invocationCallOrder[0]).toBeGreaterThan(fetcher.mock.invocationCallOrder[0]!);
    expect(store.beginRefresh.mock.invocationCallOrder[0]).toBeLessThan(fetcher.mock.invocationCallOrder[1]!);
    expect(store.replaceEnvelope.mock.invocationCallOrder[0]).toBeLessThan(fetcher.mock.invocationCallOrder[2]!);
    expect(store.replaceEnvelope).toHaveBeenCalledWith(destination.metric_id, lease, row().envelope);
    expect(JSON.stringify(row())).not.toContain("rotated");
    const job = JSON.parse(await vault.open(row(), row().envelope));
    expect(job.source).toMatchObject({ token: "atk_rotated", refreshToken: "rtk_rotated" });
    expect(new Headers(fetcher.mock.calls[2]![1]?.headers).get("authorization")).toBe("Bearer atk_rotated");
  });

  it("never sends a refresh request after losing the lease at the checkpoint", async () => {
    const { worker, fetcher, store } = await connected({ ...source, expiresAt: 100 });
    fetcher.mockResolvedValueOnce(status(204));
    store.beginRefresh.mockResolvedValueOnce(false);
    expect(await worker.runOne()).toBe("superseded");
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(store.replaceEnvelope).not.toHaveBeenCalled();
    expect(store.finish).not.toHaveBeenCalled();
  });

  it("stops before OAuth when the checkpoint write is uncertain", async () => {
    const { worker, fetcher, store } = await connected({ ...source, expiresAt: 100 });
    fetcher.mockResolvedValueOnce(status(204));
    store.beginRefresh.mockRejectedValueOnce(new Error("Lost database response"));
    expect(await worker.runOne()).toBe("paused");
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(store.replaceEnvelope).not.toHaveBeenCalled();
    expect(store.finish).toHaveBeenCalledWith(destination.metric_id, lease, "paused");
  });

  it("pauses if the rotated pair cannot be saved", async () => {
    const { worker, fetcher, store } = await connected({ ...source, expiresAt: 100 });
    fetcher.mockResolvedValueOnce(status(204)).mockResolvedValueOnce(rotated());
    store.replaceEnvelope.mockRejectedValueOnce(new Error("Storage unavailable"));
    expect(await worker.runOne()).toBe("paused");
    expect(store.beginRefresh).toHaveBeenCalledOnce();
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(store.finish).toHaveBeenCalledWith(destination.metric_id, lease, "paused");
  });

  it("stops on a lost lease after refresh without using the new or old pair", async () => {
    const { worker, fetcher, store } = await connected({ ...source, expiresAt: 100 });
    fetcher.mockResolvedValueOnce(status(204)).mockResolvedValueOnce(rotated());
    store.replaceEnvelope.mockResolvedValueOnce(false);
    expect(await worker.runOne()).toBe("superseded");
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(store.finish).not.toHaveBeenCalled();
  });

  it("pauses instead of replaying a failed OAuth rotation", async () => {
    const { worker, fetcher, store } = await connected({ ...source, expiresAt: 100 });
    fetcher.mockResolvedValueOnce(status(204)).mockRejectedValueOnce(new Error(source.refreshToken));
    expect(await worker.runOne()).toBe("paused");
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(store.finish).toHaveBeenCalledWith(destination.metric_id, lease, "paused");
  });
});
