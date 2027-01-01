import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Store, type StoredConnection } from "../src/store.js";

function row(): StoredConnection {
  return {
    ownerId: randomUUID(), connectionId: randomUUID(), provider: "revenuecat",
    envelope: { version: 1, wrappedKey: "wrapped-demo", nonce: "A".repeat(32), ciphertext: "encrypted-demo" },
  };
}

it("retries serialization aborts but redacts terminal errors and never retries an ambiguous write", async () => {
  const query = vi.fn()
    .mockRejectedValueOnce(Object.assign(new Error("internal details"), { code: "40001" }))
    .mockRejectedValueOnce(Object.assign(new Error("credential details"), { code: "08006" }));
  const store = new Store({ query } as unknown as pg.Pool);
  await expect(store.create(row())).rejects.toEqual(new Error("Metric connection storage failed"));
  expect(query).toHaveBeenCalledTimes(2);
});

it("rejects inputs that would lose their binding and omits unexpected fields from SQL", async () => {
  const query = vi.fn().mockResolvedValue({ rowCount: 1 });
  const store = new Store({ query } as unknown as pg.Pool);
  const connection = row();
  await expect(store.create({ ...connection, ownerId: "invalid" })).rejects.toThrow("Invalid metric connection IDs");
  await expect(store.create({ ...connection, envelope: { ...connection.envelope, nonce: "" } })).rejects.toThrow();
  expect(query).not.toHaveBeenCalled();
  const envelope = { ...connection.envelope, accessToken: "token-should-not-be-saved" };
  await store.create({ ...connection, envelope });
  expect(JSON.stringify(query.mock.calls)).not.toContain(envelope.accessToken);
});

// Stand up our own cluster on a private socket, never a user's configured server.
const bin = process.env.METRIC_TEST_PG_BIN ?? "/opt/homebrew/opt/postgresql@18/bin";
const available = process.platform !== "win32" && process.getuid?.() !== 0
  && ["pg_ctl", "initdb"].every((file) => existsSync(join(bin, file)));

describe.skipIf(!available)("connection store on a temporary PostgreSQL cluster", () => {
  let directory: string;
  let pool: pg.Pool;
  let store: Store;

  beforeAll(async () => {
    directory = mkdtempSync("/tmp/pingroom-metric-pg-");
    const cluster = join(directory, "data");
    const user = "worker_test";
    execFileSync(join(bin, "initdb"), [
      "-D", cluster, "-U", user, "--locale=C", "-E", "UTF8", "--auth-local=trust", "--auth-host=reject", "--no-sync",
    ]);
    execFileSync(join(bin, "pg_ctl"), [
      "-D", cluster, "-l", join(directory, "server.log"), "-w", "-o", `-F -c listen_addresses='' -k ${directory}`, "start",
    ]);
    pool = new pg.Pool({ host: directory, port: 5432, user, database: "postgres", ssl: false });
    await pool.query(readFileSync(new URL("../schema.sql", import.meta.url), "utf8"));
    store = new Store(pool);
  }, 30_000);

  afterAll(async () => {
    await pool?.end();
    if (!directory) return;
    const cluster = join(directory, "data");
    if (existsSync(join(cluster, "postmaster.pid"))) {
      execFileSync(join(bin, "pg_ctl"), ["-D", cluster, "-m", "fast", "-w", "stop"]);
    }
    rmSync(directory, { recursive: true, force: true });
  }, 30_000);

  beforeEach(async () => { await pool.query("DELETE FROM metric_connections"); });

  it("inserts once and lets exactly one concurrent worker claim each due connection", async () => {
    const connection = row();
    await store.create(connection);
    await expect(store.create({ ...connection, ownerId: randomUUID() })).rejects.toThrow();
    const claims = await Promise.all(Array.from({ length: 6 }, () => store.claim()));
    expect(claims.filter(Boolean)).toEqual([{ ...connection, lease: expect.any(String) }]);
    const { rows } = await pool.query("SELECT EXTRACT(EPOCH FROM (lease_until - now()))::int AS seconds FROM metric_connections");
    expect(rows[0].seconds).toBeGreaterThan(175);
    expect(rows[0].seconds).toBeLessThanOrEqual(180);
  });

  it("only persists rotations for the active lease and rejects late completion or deletion", async () => {
    const connection = row();
    await store.create(connection);
    const { connectionId, ownerId, lease } = (await store.claim())!;
    const rotated = { ...connection.envelope, wrappedKey: "rotated" };
    expect(await store.replaceEnvelope(connectionId, lease, rotated)).toBe(false);
    expect(await store.beginRefresh(connectionId, randomUUID())).toBe(false);
    expect(await store.beginRefresh(connectionId, lease)).toBe(true);
    expect(await store.replaceEnvelope(connectionId, lease, rotated)).toBe(true);
    expect(await store.replaceEnvelope(connectionId, lease, connection.envelope)).toBe(false);
    await pool.query("UPDATE metric_connections SET lease_until = now() - INTERVAL '1 second'");
    expect(await store.beginRefresh(connectionId, lease)).toBe(false);
    expect(await store.replaceEnvelope(connectionId, lease, connection.envelope)).toBe(false);
    expect(await store.finish(connectionId, lease, "paused")).toBe(false);
    const recovered = (await store.claim())!;
    expect(recovered.envelope).toEqual(rotated);
    expect(recovered.lease).not.toBe(lease);
    expect(await store.remove(ownerId, connectionId, lease)).toBe(false);
    expect(await store.finish(connectionId, lease, "ok")).toBe(false);
    expect(await store.remove(ownerId, connectionId, recovered.lease)).toBe(true);
  });

  it("blocks a crashed refresh after lease expiry while other connections continue syncing", async () => {
    const connection = row();
    await store.create(connection);
    const { connectionId, ownerId, lease } = (await store.claim())!;
    const starts = await Promise.all(Array.from({ length: 4 }, () => store.beginRefresh(connectionId, lease)));
    expect(starts.filter(Boolean)).toHaveLength(1);
    expect(await store.finish(connectionId, lease, "retry")).toBe(false);
    expect(await store.finish(connectionId, lease, "ok")).toBe(false);
    await pool.query("UPDATE metric_connections SET lease_until = now() - INTERVAL '1 second'");
    expect(await store.replaceEnvelope(connectionId, lease, connection.envelope)).toBe(false);
    expect(await store.claim()).toBeNull();
    const other = row();
    await store.create(other);
    expect((await store.claim())?.connectionId).toBe(other.connectionId);
    expect(await store.remove(ownerId, connectionId)).toBe(true);
  });

  it("keeps failed rotations blocked even if their due time is reset", async () => {
    await store.create(row());
    const { connectionId, lease } = (await store.claim())!;
    expect(await store.beginRefresh(connectionId, lease)).toBe(true);
    expect(await store.finish(connectionId, lease, "paused")).toBe(true);
    await pool.query("UPDATE metric_connections SET next_due_at = now()");
    expect(await store.claim()).toBeNull();
  });

  it("owner revocation prevents a pending refresh or completion from resurrecting the connection", async () => {
    const connection = row();
    await store.create(connection);
    const { connectionId, lease, ownerId } = (await store.claim())!;
    expect(await store.beginRefresh(connectionId, lease)).toBe(true);
    expect(await store.remove(randomUUID(), connectionId)).toBe(false);
    expect(await store.remove(ownerId, connectionId)).toBe(true);
    expect(await store.replaceEnvelope(connectionId, lease, connection.envelope)).toBe(false);
    expect(await store.finish(connectionId, lease, "retry")).toBe(false);
    expect(await store.claim()).toBeNull();
  });

  it.each([["ok", 900], ["retry", 300], ["paused", null]] as const)(
    "reschedules or pauses on %s", async (result, seconds) => {
      await store.create(row());
      const { connectionId, lease } = (await store.claim())!;
      expect(await store.finish(connectionId, lease, result)).toBe(true);
      expect(await store.claim()).toBeNull();
      const { rows } = await pool.query(
        "SELECT lease_id, lease_until, EXTRACT(EPOCH FROM (next_due_at - now()))::int AS seconds FROM metric_connections",
      );
      expect(rows[0]).toEqual({ lease_id: null, lease_until: null, seconds });
    },
  );
});
