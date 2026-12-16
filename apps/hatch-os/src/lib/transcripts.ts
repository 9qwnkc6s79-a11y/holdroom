import { isCurrentBrowserCache } from "./client-session-cache.ts";
import type { ChatThread } from "./types.ts";

export const TRANSCRIPT_KEY = "hatch-transcripts";

function count(thread?: ChatThread | null) {
  return thread?.messages?.length || 0;
}

/** Same-account server history is authoritative once it contains a completed
 * reply. Preserve local optimistic messages while the server is still behind. */
export function richerThread(a?: ChatThread | null, b?: ChatThread | null): ChatThread | null {
  if (!a?.agentId || a.archived) return b?.agentId && !b.archived ? b : null;
  if (!b?.agentId || b.archived) return a;
  if (a.agentId !== b.agentId) return count(a) >= count(b) ? a : b;
  if (a.id !== b.id) {
    // Earlier web releases created empty phantom threads. Do not select them
    // over a real conversation, but choose a newer nonempty remote conversation.
    if (!count(a) || !count(b)) return count(a) >= count(b) ? a : b;
    if (a.id.startsWith("local-") && a.messages.some(m => !m.done)) return a;
    if (b.id.startsWith("local-") && b.messages.some(m => !m.done)) return b;
    return a.updatedAt > b.updatedAt ? a : b;
  }
  if (count(a) !== count(b)) return count(a) > count(b) ? a : b;
  if (b.messages.some((m,index) => m.done && !a.messages[index]?.done)) return b;
  if (a.messages.some((m,index) => m.done && !b.messages[index]?.done)) return a;
  if (b.messages.every(m => !m.id.startsWith("local-"))) return b;
  return a.updatedAt > b.updatedAt ? a : b;
}

export function mergeThreads(local: ChatThread[], server: ChatThread[]): ChatThread[] {
  const byAgent = new Map<string, ChatThread>();
  for (const thread of [...local, ...server]) {
    if (!thread?.agentId || thread.archived) continue;
    const prev = byAgent.get(thread.agentId) || null;
    const next = richerThread(prev, thread);
    if (next) byAgent.set(thread.agentId, { ...next, messages: next.messages || [] });
  }
  return [...byAgent.values()].sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1));
}

export function readTranscripts(owner: string): ChatThread[] {
  if (!isCurrentBrowserCache(owner)) return [];
  try {
    const raw = JSON.parse(localStorage.getItem(TRANSCRIPT_KEY) || "[]") as ChatThread[];
    return Array.isArray(raw) ? raw.filter((thread) => thread && thread.agentId && !thread.archived) : [];
  } catch {
    return [];
  }
}

export function writeTranscripts(threads: ChatThread[], owner: string) {
  if (!isCurrentBrowserCache(owner)) return;
  const trimmed = mergeThreads(threads, []).slice(0, 30).map((thread) => ({
    ...thread,
    messages: (thread.messages || []).slice(-80).map((message) => ({
      ...message,
      text: (message.text || "").slice(0, 8000),
      attachments: message.attachments?.map((file) => {
        const next = { ...file };
        delete next.image;
        return next;
      }),
    })),
  }));
  try {
    localStorage.setItem(TRANSCRIPT_KEY, JSON.stringify(trimmed));
  } catch {
    /* the in-memory copy still holds the conversation */
  }
}
