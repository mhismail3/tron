import { readFile } from "node:fs/promises";
import { tronHomePath } from "../foundation/tron-home-layout.js";
import { migrateDocuments, type DocumentChange } from "./document-migration.js";

type Row = Record<string, unknown>;
type Intent = Row & { targets: Row[] };
interface V3Document { version: 3; grants: Row[]; pending: Intent[]; receipts: Row[]; revocations: Row[]; inbox: Row[] }

async function plan(tronHome: string): Promise<DocumentChange[]> {
  const path = tronHomePath(tronHome, "state/notifications.json");
  let bytes: Buffer;
  try { bytes = await readFile(path); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
  const document = JSON.parse(bytes.toString("utf8")) as V3Document;
  if (document.version !== 3) return [];
  const now = new Date().toISOString();
  const keyless = new Set(document.grants.filter(grant => grant.sealKey === undefined).map(grant => grant.grantId));
  const pending: Intent[] = document.pending.map(intent => ({ ...intent, targets: intent.targets.filter(target => !keyless.has(target.grantId)) }));
  const dropped = new Set(pending.filter(intent => intent.targets.length === 0).map(intent => intent.dedupeKey));
  return [{ path, bytes, after: {
    version: 4,
    grants: document.grants.filter(grant => !keyless.has(grant.grantId)),
    pending: pending.filter(intent => intent.targets.length > 0),
    receipts: document.receipts.map(receipt => dropped.has(receipt.dedupeKey) && receipt.result === "queued" ? { ...receipt, result: "failed" } : receipt),
    revocations: document.revocations.filter(item => item.api === "v4").map(({ api: _api, ...item }) => item),
    inbox: document.inbox.map(entry => dropped.has(entry.dedupeKey) && entry.outcome === "queued" ? { ...entry, outcome: "failed", updatedAt: now } : entry),
  } }];
}

export function notificationsV4Backup(tronHome: string): string { return tronHomePath(tronHome, "state/migrations", "notifications-v4"); }

export function migrateNotificationsV4(tronHome: string): Promise<{ backup: string; files: number; restore: string } | undefined> { return migrateDocuments(tronHome, "notifications-v4", plan); }
