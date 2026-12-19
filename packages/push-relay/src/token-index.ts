import { DurableObject } from "cloudflare:workers";
import { IDLE_RETENTION_SECONDS, OUTBOX_RETRY_SECONDS, type Env } from "./contracts";
import { base64Url, sha256, utf8 } from "./crypto";

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS owner (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    token_name TEXT NOT NULL,
    installation_id TEXT NOT NULL,
    claimed_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS outbox (
    installation_id TEXT PRIMARY KEY,
    displaced_at INTEGER NOT NULL
  );
`;

interface Owner extends Record<string, SqlStorageValue> {
  token_name: string;
  installation_id: string;
  claimed_at: number;
}

interface Displaced extends Record<string, SqlStorageValue> {
  installation_id: string;
  displaced_at: number;
}

export async function tokenIndexName(apnsToken: string): Promise<string> {
  return base64Url(await sha256(utf8(`tron-apns-token-v1${apnsToken}`)));
}

export class TokenIndex extends DurableObject<Env> {
  async claim(tokenName: string, installationId: string, claimedAt: number): Promise<void> {
    this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      sql.exec(SCHEMA);
      const owner = this.owner();
      const displace = (displaced: string, at: number) => sql.exec(
        `INSERT INTO outbox (installation_id, displaced_at) VALUES (?, ?)
         ON CONFLICT(installation_id) DO UPDATE SET displaced_at = MAX(displaced_at, excluded.displaced_at)`,
        displaced, at,
      );
      if (owner?.installation_id === installationId) {
        sql.exec("UPDATE owner SET claimed_at = MAX(claimed_at, ?)", claimedAt);
      } else if (!owner || claimedAt > Number(owner.claimed_at)
        || (claimedAt === Number(owner.claimed_at) && installationId > owner.installation_id)) {
        if (owner) displace(owner.installation_id, claimedAt);
        sql.exec(
          "INSERT OR REPLACE INTO owner (singleton, token_name, installation_id, claimed_at) VALUES (1, ?, ?, ?)",
          tokenName, installationId, claimedAt,
        );
      } else {
        displace(installationId, Number(owner.claimed_at));
      }
    });
    await this.delivered();
    await this.rearm();
  }

  async alarm(): Promise<void> {
    const owner = this.owner();
    if (!owner) return;
    if (await this.delivered()) {
      let held: boolean;
      try {
        held = await this.shard(owner.installation_id).holdsToken(owner.token_name);
      } catch {
        await this.ctx.storage.setAlarm(Date.now() + OUTBOX_RETRY_SECONDS * 1000);
        return;
      }
      const current = this.owner();
      if (!held && current?.installation_id === owner.installation_id && current.claimed_at === owner.claimed_at && !this.pending()) {
        await this.ctx.storage.deleteAll();
        return;
      }
    }
    await this.rearm();
  }

  private async delivered(): Promise<boolean> {
    const sql = this.ctx.storage.sql;
    const tokenName = this.owner()!.token_name;
    for (const row of sql.exec<Displaced>("SELECT installation_id, displaced_at FROM outbox").toArray()) {
      try {
        await this.shard(row.installation_id).disableToken(tokenName, Number(row.displaced_at));
        sql.exec("DELETE FROM outbox WHERE installation_id = ? AND displaced_at = ?", row.installation_id, row.displaced_at);
      } catch {}
    }
    return !this.pending();
  }

  private async rearm(): Promise<void> {
    await this.ctx.storage.setAlarm(Date.now() + (this.pending() ? OUTBOX_RETRY_SECONDS : IDLE_RETENTION_SECONDS) * 1000);
  }

  private pending(): boolean {
    return this.ctx.storage.sql.exec("SELECT 1 FROM outbox").toArray().length > 0;
  }

  private shard(installationId: string) {
    return this.env.INSTALLATION_REGISTRY.get(this.env.INSTALLATION_REGISTRY.idFromName(installationId));
  }

  private owner(): Owner | undefined {
    const sql = this.ctx.storage.sql;
    if (sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'owner'").toArray().length === 0) return undefined;
    return sql.exec<Owner>("SELECT token_name, installation_id, claimed_at FROM owner").toArray()[0];
  }
}
