import { isCurrentBrowserCache } from "./client-session-cache.ts";
/** In-flight RunPod turns. The job id only lives in the browser, so a reload must keep it. */

const KEY = "hatch-pending-jobs";

export interface PendingJob {
  assistantId: string;
  agentId: string;
  departmentId: string;
  query: string;
  startedAt: number;
  voice?: boolean;
  state: unknown;
  cancelRequested?: boolean;
}

export function readPending(owner: string): PendingJob[] {
  if (!isCurrentBrowserCache(owner)) return [];
  try {
    const raw = window.localStorage.getItem(KEY);
    const parsed = raw ? (JSON.parse(raw) as PendingJob[]) : [];
    return Array.isArray(parsed) ? parsed.filter((job) => job && job.assistantId && job.state) : [];
  } catch {
    return [];
  }
}

export function writePending(jobs: PendingJob[], owner: string) {
  if (!isCurrentBrowserCache(owner)) return;
  if (!jobs.length) window.localStorage.removeItem(KEY);
  else window.localStorage.setItem(KEY, JSON.stringify(jobs));
}

export function upsertPending(job: PendingJob, owner: string) {
  const rest = readPending(owner).filter((item) => item.assistantId !== job.assistantId);
  writePending([...rest, job], owner);
}

export function dropPending(assistantId: string, owner: string) {
  writePending(readPending(owner).filter((item) => item.assistantId !== assistantId), owner);
}

export function waitClock(startedAt: number) {
  const elapsed = Math.max(0, Math.floor((Date.now() - startedAt) / 1000));
  const minutes = Math.floor(elapsed / 60);
  const seconds = String(elapsed % 60).padStart(2, "0");
  return `${minutes}:${seconds}`;
}

export function waitCopy(startedAt: number, running: boolean, warming = false) {
  const clock = waitClock(startedAt);
  if (warming) return `Warming up the firm model… ${clock}`;
  if (running) return `Working… ${clock}`;
  return "Thinking…";
}
