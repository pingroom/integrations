import { randomInt, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type pg from "pg";
import type { Envelope } from "./credentials/index.js";

export interface StoredConnection {
  ownerId: string;
  connectionId: string;
  provider: string;
  envelope: Envelope;
}

type Claimed = StoredConnection & { lease: string };
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;

// Persist only vault output. Never stringify a caller's whole input or extra fields.
function encoded({ version, wrappedKey, nonce, ciphertext }: Envelope): string {
  if (version !== 1 || typeof wrappedKey !== "string" || !wrappedKey || wrappedKey.length > 8192
      || typeof nonce !== "string" || nonce.length !== 32
      || typeof ciphertext !== "string" || !ciphertext || ciphertext.length > 22_000) {
    throw new Error("Invalid credential envelope");
  }
  return JSON.stringify({ version, wrappedKey, nonce, ciphertext });
}

export class Store {
  constructor(private readonly pool: pg.Pool) {}

  // Each operation is one atomic statement. Retry only a confirmed transaction
  // abort, never a lost response or a provider call that could rotate a token.
  private async query<T extends pg.QueryResultRow>(sql: string, params: string[]) {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.pool.query<T>(sql, params);
      } catch (error) {
        if (attempt >= 2 || !(error instanceof Error) || !("code" in error) || error.code !== "40001") {
          throw new Error("Metric connection storage failed");
        }
        await delay(randomInt(5, 26) * (attempt + 1));
      }
    }
  }

  async create({ ownerId, connectionId, provider, envelope }: StoredConnection): Promise<void> {
    // PostgreSQL normalizes UUIDs. Preserve the exact IDs used by the vault's authenticated data.
    if (!UUID.test(ownerId) || !UUID.test(connectionId)) throw new Error("Invalid metric connection IDs");
    await this.query(
      `INSERT INTO metric_connections (owner_id, connection_id, provider, envelope)
       VALUES ($1, $2, $3, $4::jsonb)`,
      [ownerId, connectionId, provider, encoded(envelope)],
    );
  }

  async claim(): Promise<Claimed | null> {
    const result = await this.query<Claimed>(
      `UPDATE metric_connections
          SET lease_id = $1, lease_until = now() + INTERVAL '3 minutes'
        WHERE connection_id = (
          SELECT connection_id FROM metric_connections
           WHERE NOT refresh_pending AND next_due_at <= now() AND (lease_until IS NULL OR lease_until <= now())
           ORDER BY next_due_at, connection_id LIMIT 1 FOR UPDATE SKIP LOCKED
        )
        RETURNING owner_id AS "ownerId", connection_id AS "connectionId", provider, envelope, lease_id AS lease`,
      [randomUUID()],
    );
    return result.rows[0] ?? null;
  }

  async finish(connectionId: string, lease: string, result: "ok" | "retry" | "paused"): Promise<boolean> {
    const updated = await this.query(
      `UPDATE metric_connections
          SET lease_id = NULL, lease_until = NULL,
              next_due_at = CASE $3::text
                WHEN 'ok' THEN now() + INTERVAL '15 minutes'
                WHEN 'retry' THEN now() + INTERVAL '5 minutes'
                ELSE NULL
              END
        WHERE connection_id = $1 AND lease_id = $2 AND lease_until > now()
          AND (NOT refresh_pending OR $3::text = 'paused')`,
      [connectionId, lease, result],
    );
    return updated.rowCount === 1;
  }

  async beginRefresh(connectionId: string, lease: string): Promise<boolean> {
    const updated = await this.query(
      `UPDATE metric_connections SET refresh_pending = TRUE
        WHERE connection_id = $1 AND lease_id = $2 AND lease_until > now() AND NOT refresh_pending`,
      [connectionId, lease],
    );
    return updated.rowCount === 1;
  }

  async replaceEnvelope(connectionId: string, lease: string, envelope: Envelope): Promise<boolean> {
    const updated = await this.query(
      `UPDATE metric_connections SET envelope = $3::jsonb, refresh_pending = FALSE
        WHERE connection_id = $1 AND lease_id = $2 AND lease_until > now() AND refresh_pending`,
      [connectionId, lease, encoded(envelope)],
    );
    return updated.rowCount === 1;
  }

  async remove(ownerId: string, connectionId: string, lease?: string): Promise<boolean> {
    const removed = await this.query(
      `DELETE FROM metric_connections WHERE owner_id = $1 AND connection_id = $2` +
        (lease === undefined ? "" : " AND lease_id = $3 AND lease_until > now()"),
      lease === undefined ? [ownerId, connectionId] : [ownerId, connectionId, lease],
    );
    return removed.rowCount === 1;
  }
}
