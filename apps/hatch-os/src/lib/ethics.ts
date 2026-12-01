import { deleteRecord, readRecord, readRecords, saveRecord } from "./beta-store.ts";
import { normalizeEthics, type EthicsProfile } from "./ethics-profile.ts";
import { safeCode } from "./testers.ts";

export * from "./ethics-profile.ts";

function scopeKey(scope: string) {
  return safeCode(scope || "staff") || "staff";
}

export async function loadEthics(scope: string, agentId?: string): Promise<EthicsProfile> {
  const key = scopeKey(scope);
  const rows = await readRecords<EthicsProfile & { id?: string }>(`ethics/${key}`);
  const workspace = normalizeEthics(rows.find((row) => row.id === "workspace") || null);
  if (!agentId) return workspace;
  const agent = rows.find((row) => row.id === `agent-${agentId}`);
  if (!agent || agent.inherit !== false) return { ...workspace, inherit: true };
  return normalizeEthics({ ...agent, inherit: false });
}

/** One field that changed on the last Model & Ethics save, in plain words. */
export interface EthicsChange {
  field: string;
  from: string;
  to: string;
}

export interface EthicsChangeRecord {
  updatedAt?: string;
  changes: EthicsChange[];
}

const CHANGE_FIELDS: { key: keyof EthicsProfile; label: string }[] = [
  { key: "model", label: "model" },
  { key: "preset", label: "preset" },
  { key: "tone", label: "voice" },
  { key: "posture", label: "refusal" },
  { key: "length", label: "length" },
  { key: "leadWithAnswer", label: "lead with the answer" },
  { key: "charter", label: "charter" },
  { key: "redLines", label: "red lines" },
  { key: "styleRules", label: "style rules" },
];

function shortValue(value: unknown): string {
  if (typeof value === "boolean") return value ? "on" : "off";
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  return text.length > 40 ? "edited text" : text || "blank";
}

/** Fields that differ between two profiles, for the "what changed" recap. */
export function diffEthics(before: EthicsProfile | null, after: EthicsProfile): EthicsChange[] {
  if (!before) return [];
  const changes: EthicsChange[] = [];
  for (const { key, label } of CHANGE_FIELDS) {
    const a = before[key];
    const b = after[key];
    if (String(a ?? "") === String(b ?? "")) continue;
    const long = typeof b === "string" && (b.length > 40 || String(a ?? "").length > 40);
    changes.push(long ? { field: label, from: "", to: "edited" } : { field: label, from: shortValue(a), to: shortValue(b) });
  }
  return changes;
}

export async function saveEthics(scope: string, profile: EthicsProfile, agentId?: string) {
  const key = scopeKey(scope);
  const id = agentId ? `agent-${agentId}` : "workspace";
  const previousRaw = await readRecord<EthicsProfile & { id?: string }>(`ethics/${key}`, id).catch(() => null);
  const before = previousRaw ? normalizeEthics(previousRaw) : null;
  const next = normalizeEthics(profile);
  await saveRecord(`ethics/${key}`, id, {
    ...next,
    id,
    updatedAt: new Date().toISOString(),
    lastChanges: diffEthics(before, next),
  });
}

/** When Model & Ethics was last saved and what that save changed (empty if unknown). */
export async function loadEthicsChange(scope: string, agentId?: string): Promise<EthicsChangeRecord> {
  const key = scopeKey(scope);
  const rows = await readRecords<{ id?: string; updatedAt?: string; lastChanges?: EthicsChange[]; inherit?: boolean }>(`ethics/${key}`).catch(() => []);
  const agent = agentId ? rows.find((row) => row.id === `agent-${agentId}` && row.inherit === false) : undefined;
  const row = agent || rows.find((r) => r.id === "workspace");
  return { updatedAt: row?.updatedAt, changes: Array.isArray(row?.lastChanges) ? row!.lastChanges! : [] };
}

export async function resetEthics(scope: string, agentId?: string) {
  const key = scopeKey(scope);
  const id = agentId ? `agent-${agentId}` : "workspace";
  await deleteRecord(`ethics/${key}`, id);
}
