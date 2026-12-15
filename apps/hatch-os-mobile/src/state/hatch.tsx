import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { AppState } from "react-native";
import {
  ApiError,
  createThread as createThreadRequest,
  deleteAgent as deleteAgentRequest,
  deleteThread as deleteThreadRequest,
  extractFile,
  hostStatus,
  ingestFile,
  listAgents,
  listFiles,
  listThreads,
  pollTurn,
  postApproval,
  postChat,
  postEmailDraft,
  saveAgent,
  type ChatRequest,
  type LocalUpload,
} from "@/api/client";
import type { Agent, ChatAttachment, ChatMessage, ChatThread, DraftFile, EmailDraftCard as EmailDraftCardType, HatchFile, HostStatus, RoutineEdits } from "@/api/types";
import { DEMO_AGENTS, demoThreads } from "@/demo/seed";
import { demoMode } from "@/demo/mode";
import { EMPTY_AGENT_PREFS, parseAgentCache, parseAgentPrefs, presentAgents, withHidden, withName, withPin, type AgentPrefs } from "@/lib/agent-prefs";
import { BUILTIN_AGENTS, agentOrBuiltin, isSeededAgent } from "@/lib/builtins";
import { accessibleDepartments, acceptedFilename, activityLine, explainFailure, isWaitStatus, kindFromFilename, presenceState } from "@/lib/derive";
import { kvGet, kvSet } from "@/lib/kv";
import { accountCacheKey } from "@/lib/account-cache";
import { isPhoto, keepImage, preparePhoto } from "@/lib/photos";
import { hapticWarning } from "@/lib/haptics";
import type { SphereState } from "@/shader/sphereStates";
import { useSession } from "./session";

interface Turn {
  agentId: string;
  threadId?: string;
  messages: ChatMessage[];
  phase: SphereState;
  status: string;
}

interface SendInput {
  agentId: string;
  threadId?: string;
  text: string;
  attachments?: DraftFile[];
  voice?: boolean;
}

interface QueueItem extends SendInput {
  resolve: (result: { text: string; failed: boolean }) => void;
}

interface HatchValue {
  agents: Agent[];
  threads: ChatThread[];
  files: HatchFile[];
  status: HostStatus | null;
  hostError: string;
  refreshing: boolean;
  agentsHydrated: boolean;
  hiddenIds: string[];
  turns: Record<string, Turn>;
  sphere: SphereState;
  refresh: () => Promise<void>;
  send: (input: SendInput) => Promise<{ text: string; failed: boolean }>;
  stopReply: (agentId:string) => void;
  decide: (input: { threadId: string; messageId: string; decision: "approved" | "cancelled"; edits?: RoutineEdits }) => Promise<string | null>;
  actOnEmailDraft: (input: { threadId?: string; messageId: string; action: "send" | "save_draft" | "discard"; to: string; subject: string; body: string; draft?: Partial<EmailDraftCardType> }) => Promise<{ error: string; needsReconnect?: boolean } | null>;
  prepareAttachment: (file: LocalUpload & { id?: string }, departmentId: string, onUpdate?: (patch: Partial<DraftFile>) => void) => Promise<DraftFile>;
  startThread: (agentId: string) => Promise<string | null>;
  archiveThread: (threadId: string) => Promise<void>;
  renameAgent: (id: string, name: string) => Promise<string | null>;
  setAgentPinned: (id: string, pinned: boolean) => Promise<void>;
  hideAgent: (id: string) => Promise<"hidden" | "deleted">;
  unhideAgent: (id: string) => Promise<void>;
  resolveAgent: (id: string) => Agent | undefined;
  messagesFor: (agentId: string, threadId?: string) => ChatMessage[];
  phaseFor: (agentId: string) => SphereState;
}

const HatchContext = createContext<HatchValue | null>(null);
const AGENT_CACHE_KEY = "hatch.agents.cache.v1";
const AGENT_PREFS_KEY = "hatch.agent.prefs.v1";

function latestThread(threads: ChatThread[], agentId: string, threadId?: string): ChatThread | undefined {
  if (threadId) return threads.find((thread) => thread.id === threadId);
  return threads
    .filter((thread) => thread.agentId === agentId && !thread.archived)
    .sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1))[0];
}

function messageOf(error: unknown): string {
  if (error instanceof ApiError) return explainFailure(error.message, error.status);
  if (error instanceof Error) return explainFailure(error.message);
  return explainFailure("");
}

export function HatchProvider({ children }: { children: ReactNode }) {
  const { session } = useSession();
  const [rawAgents, setRawAgents] = useState<Agent[]>([]);
  const [prefs, setPrefs] = useState<AgentPrefs>(EMPTY_AGENT_PREFS);
  const [agentsHydrated, setAgentsHydrated] = useState(false);
  const [threads, setThreads] = useState<ChatThread[]>([]);
  const [files, setFiles] = useState<HatchFile[]>([]);
  const [status, setStatus] = useState<HostStatus | null>(null);
  const [hostError, setHostError] = useState("");
  const [refreshing, setRefreshing] = useState(false);
  const agents = useMemo(() => presentAgents(rawAgents, prefs), [prefs, rawAgents]);
  const [turns, setTurns] = useState<Record<string, Turn>>({});
  const turnsRef = useRef(turns);
  const threadsRef = useRef(threads);
  const agentsRef = useRef(agents);
  const prefsRef = useRef(prefs);
  const sessionRef = useRef(session);
  const queues = useRef<Record<string, QueueItem[]>>({});
  const stopRequests=useRef(new Set<string>());
  const pumping = useRef<Set<string>>(new Set());
  const generation = useRef(0);
  const seenApprovals = useRef<Set<string>>(new Set());
  const sawApprovals = useRef(false);

  turnsRef.current = turns;
  threadsRef.current = threads;
  agentsRef.current = agents;
  prefsRef.current = prefs;
  sessionRef.current = session;

  const writeTurn = useCallback((agentId: string, recipe: (current: Turn | undefined) => Turn | undefined) => {
    const nextTurn = recipe(turnsRef.current[agentId]);
    const next = { ...turnsRef.current };
    if (nextTurn) next[agentId] = nextTurn;
    else delete next[agentId];
    turnsRef.current = next;
    setTurns(next);
  }, []);

  const refresh = useCallback(async () => {
    const current = sessionRef.current;
    if (!current) return;
    if (demoMode()) {
      setRawAgents(DEMO_AGENTS);
      setThreads((existing) => (existing.length ? existing : demoThreads()));
      setFiles([]);
      setStatus({ ok: true, label: "Demo seed on this phone", modelState: "demo" });
      setHostError("");
      setAgentsHydrated(true);
      return;
    }
    setRefreshing(true);
    try {
      const departments = Array.from(new Set([current.homeDepartment, ...current.departments].filter(Boolean)));
      const [agentsResult, threadsResult, statusResult, ...fileResults] = await Promise.allSettled([
        listAgents(),
        listThreads(),
        hostStatus(),
        ...departments.map((id) => listFiles(id)),
      ]);
      if (sessionRef.current !== current) return;
      if (agentsResult.status === "fulfilled") {
        setRawAgents(agentsResult.value);
        const key = accountCacheKey(AGENT_CACHE_KEY, current.cacheBinding);
        if (key) void kvSet(key, JSON.stringify(agentsResult.value));
      }
      if (threadsResult.status === "fulfilled") {
        threadsRef.current = threadsResult.value;
        setThreads(threadsResult.value);
      }
      if (statusResult.status === "fulfilled") setStatus(statusResult.value);
      setFiles(fileResults.flatMap((result) => (result.status === "fulfilled" ? result.value : [])));
      const failed = [agentsResult, threadsResult].find((result) => result.status === "rejected");
      setHostError(failed && failed.status === "rejected" ? messageOf(failed.reason) : "");
    } finally {
      if (sessionRef.current === current) setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    if (!session) {
      generation.current += 1;
      setRawAgents([]);
      setPrefs(EMPTY_AGENT_PREFS);
      setAgentsHydrated(false);
      setThreads([]);
      setFiles([]);
      setStatus(null);
      setHostError("");
      setTurns({});
      turnsRef.current = {};
      queues.current = {};
      return;
    }
    let cancel = false;
    void (async () => {
      const agentKey = accountCacheKey(AGENT_CACHE_KEY, session.cacheBinding);
      const prefsKey = accountCacheKey(AGENT_PREFS_KEY, session.cacheBinding);
      const [cached, stored] = await Promise.all([
        (agentKey ? kvGet(agentKey) : Promise.resolve(null)).then(parseAgentCache),
        (prefsKey ? kvGet(prefsKey) : Promise.resolve(null)).then(parseAgentPrefs),
      ]);
      if (cancel) return;
      setPrefs(stored);
      if (!demoMode() && cached.length) {
        setRawAgents((current) => (current.length ? current : cached));
      }
      setAgentsHydrated(true);
    })();
    void refresh();
    return () => {
      cancel = true;
    };
  }, [refresh, session]);

  useEffect(() => {
    const sub = AppState.addEventListener("change", (next) => {
      if (next === "active") void refresh();
    });
    return () => sub.remove();
  }, [refresh]);

  useEffect(() => {
    const ids = new Set<string>();
    for (const thread of threads) {
      for (const message of thread.messages || []) {
        if (message.approval?.status === "pending") ids.add(message.approval.id || message.id);
      }
    }
    if (sawApprovals.current) {
      for (const id of ids) {
        if (!seenApprovals.current.has(id)) void hapticWarning();
      }
    }
    sawApprovals.current = true;
    seenApprovals.current = ids;
  }, [threads]);

  const prepareAttachment = useCallback(async (file: LocalUpload & { id?: string }, departmentId: string, onUpdate?: (patch: Partial<DraftFile>) => void) => {
    const id = file.id || `file-${Date.now()}`;
    let current: LocalUpload = file;
    const draft: DraftFile = {
      id,
      name: file.name,
      kind: kindFromFilename(file.name),
      uri: file.uri,
      mimeType: file.mimeType,
      reading: true,
      note: "Preparing…",
    };
    if (isPhoto(file.name, file.mimeType)) {
      try {
        current = await preparePhoto(file);
        draft.name = current.name;
        draft.uri = current.uri;
        draft.mimeType = current.mimeType;
        draft.kind = "Image";
        draft.note = "Uploading…";
        onUpdate?.({ name: draft.name, uri: draft.uri, mimeType: draft.mimeType, kind: "Image", note: "Uploading…" });
      } catch (error) {
        draft.reading = false;
        draft.error = error instanceof Error ? error.message : "Could not prepare this photo.";
        draft.note = draft.error;
        return draft;
      }
    }
    if (!acceptedFilename(draft.name)) {
      draft.reading = false;
      draft.error = "Could not read this file. Try a PDF, Office file, markdown, or a photo.";
      draft.note = draft.error;
      return draft;
    }
    draft.note = "Uploading…";
    onUpdate?.({ note: "Uploading…" });
    try {
      const extracted = await extractFile(current);
      draft.text = extracted.text;
      draft.note = extracted.note || "Uploading…";
    } catch (error) {
      draft.note = error instanceof Error ? error.message : "Could not read this file. The model will only see the filename.";
    }
    try {
      const saved = await ingestFile(current, {
        departmentId,
        accessibleDepartments: accessibleDepartments(sessionRef.current, departmentId),
      });
      if (saved.id) {
        draft.fileId = saved.id;
        if (draft.kind === "Image") {
          try {
            draft.uri = await keepImage(saved.id, draft.uri);
          } catch {
            /* The preview still uses the uri from this session. */
          }
        }
        draft.note = draft.text ? "On your firm’s host" : draft.note || "On your firm’s host";
        draft.error = undefined;
      } else {
        draft.error = saved.error || "The upload did not reach your firm’s host.";
        draft.note = draft.error;
      }
    } catch (error) {
      draft.error = error instanceof Error ? error.message : "The upload did not reach your firm’s host.";
      draft.note = draft.error;
    }
    draft.reading = false;
    return draft;
  }, []);

  const stopReply=useCallback((agentId:string)=>{
    if(turnsRef.current[agentId]?.phase!=="thinking")return;
    stopRequests.current.add(agentId);
    writeTurn(agentId,current=>current?{...current,status:"Stopping the firm model…"}:current);
  },[writeTurn]);

  const runItem = useCallback(
    async (item: QueueItem, gen: number) => {
      const agent = agentOrBuiltin(agentsRef.current, item.agentId) || presentAgents(BUILTIN_AGENTS, prefsRef.current).find((entry) => entry.id === item.agentId);
      const currentSession = sessionRef.current;
      const assistantId = `local-a-${Date.now()}`;
      if (!agent || !currentSession) {
        item.resolve({ text: "", failed: true });
        return;
      }
      stopRequests.current.delete(item.agentId);
      writeTurn(item.agentId, (current) => ({
        agentId: item.agentId,
        threadId: item.threadId || current?.threadId,
        phase: "thinking",
        status: "Thinking…",
          messages: [
            ...(current?.messages || []),
            { id: assistantId, role: "assistant", text: "", done: false },
          ],
      }));
      const patchAssistant = (patch: Partial<ChatMessage>, phase: SphereState, status: string) => {
        writeTurn(item.agentId, (current) => {
          if (!current) return current;
          return {
            ...current,
            phase,
            status,
            messages: current.messages.map((message) => (message.id === assistantId || message.id === patch.id ? { ...message, ...patch } : message)),
          };
        });
      };
      const display = item.text.trim() || (item.attachments || []).map((file) => file.name).join(", ");
      const context = (item.attachments || [])
        .map((file) =>
          file.text
            ? `Attached file ${file.name}\n${file.text.slice(0, 8000)}`
            : `Attached file ${file.name}\n${file.note || "No text could be read from this file."}`,
        )
        .join("\n\n");
      const attachments: ChatAttachment[] = (item.attachments || [])
        .filter((file) => file.fileId && !file.error)
        .map((file) => ({
          fileId: file.fileId || file.id,
          name: file.name,
          kind: file.kind,
          text: file.text,
          note: file.note,
          previewUri: file.kind === "Image" ? file.uri : undefined,
        }));
      const threadId = item.threadId || turnsRef.current[item.agentId]?.threadId;
      const body: ChatRequest = {
        departmentId: agent.departmentId,
        defaultDepartmentId: agent.writeDepartmentId,
        threadId,
        query: display,
        context,
        agentId: agent.id,
        actor: `${currentSession.role} · ${currentSession.deviceName}`,
        failFast: true,
        approvals: "wait",
        accessibleDepartments: accessibleDepartments(currentSession, agent.writeDepartmentId),
        enterprise: currentSession.enterprise,
        testerCode: currentSession.inviteCode || "staff",
        attachments: attachments.length ? attachments : undefined,
      };
      const shouldContinue = () => generation.current === gen;
      try {
        let payload = await postChat(body, (text) => {
          if (!isWaitStatus(text)) patchAssistant({ text, done: false }, "thinking", "Thinking…");
        });
        if (payload.phase === "wait" && payload.state && shouldContinue()) {
          const note = activityLine(payload.note, payload.tools);
          patchAssistant({ done: false }, "thinking", note);
          if (payload.threadId) writeTurn(item.agentId, (current) => (current ? { ...current, threadId: payload.threadId } : current));
          payload = await pollTurn(payload.state, (note, tools) => {
            const line = stopRequests.current.has(item.agentId)?"Stopping the firm model…":activityLine(note, tools);
            patchAssistant({ done: false }, "thinking", line);
          }, shouldContinue,()=>stopRequests.current.has(item.agentId));
        }
        if (!shouldContinue()) {
          item.resolve({ text: "", failed: true });
          return;
        }
        const text = payload.text || "";
        const waiting = isWaitStatus(text);
        const hasDraft = Boolean(payload.emailDraft);
        const failed = (!text && !waiting && !hasDraft) || Boolean(payload.error) || Boolean(payload.modelOffline);
        const shown = waiting ? "" : hasDraft ? text : text || (payload.modelOffline ? explainFailure("offline") : "The model returned an empty reply.");
        const approval = payload.approval;
        patchAssistant(
          {
            id: payload.messageId || assistantId,
            text: shown,
            done: true,
            failed,
            retryQuery: failed ? display : undefined,
            tools: [],
            sources: payload.sources || [],
            approval,
            emailDraft: payload.emailDraft,
          },
          approval?.status === "pending" ? "needsApproval" : "idle",
          approval?.status === "pending" ? "Needs your approval" : "",
        );
        if (payload.threadId) {
          writeTurn(item.agentId, (current) => (current ? { ...current, threadId: payload.threadId } : current));
        }
        await refresh();
        const serverThread = threadsRef.current.find((thread) => thread.id === (payload.threadId || threadId));
        const localCount = turnsRef.current[item.agentId]?.messages.length || 0;
        if (serverThread && serverThread.messages.length >= localCount) {
          writeTurn(item.agentId, () => undefined);
        }
        item.resolve({ text: failed ? "" : shown, failed });
      } catch (error) {
        const text = messageOf(error);
        patchAssistant({ text, done: true, failed: true, retryQuery: display }, "idle", "");
        item.resolve({ text: "", failed: true });
      } finally {
        stopRequests.current.delete(item.agentId);
      }
    },
    [refresh, writeTurn],
  );

  const pump = useCallback(
    async (agentId: string) => {
      if (pumping.current.has(agentId)) return;
      pumping.current.add(agentId);
      const gen = generation.current;
      try {
        while (generation.current === gen) {
          const item = queues.current[agentId]?.shift();
          if (!item) break;
          await runItem(item, gen);
        }
      } finally {
        pumping.current.delete(agentId);
        if ((queues.current[agentId]?.length || 0) > 0 && generation.current === gen) void pump(agentId);
      }
    },
    [runItem],
  );

  const send = useCallback(
    (input: SendInput) =>
      new Promise<{ text: string; failed: boolean }>((resolve) => {
        const text = input.text.trim();
        const files = input.attachments || [];
        if (!text && files.length === 0) {
          resolve({ text: "", failed: true });
          return;
        }
        const user: ChatMessage = {
          id: `local-u-${Date.now()}`,
          role: "user",
          text: text || files.map((file) => file.name).join(", "),
          done: true,
          attachments: files.map((file) => ({
            fileId: file.fileId || file.id,
            name: file.name,
            kind: file.kind,
            text: file.text,
            note: file.note,
            previewUri: file.kind === "Image" ? file.uri : undefined,
          })),
        };
        const existing = turnsRef.current[input.agentId];
        const base = existing?.messages || latestThread(threadsRef.current, input.agentId, input.threadId)?.messages || [];
        writeTurn(input.agentId, () => ({
          agentId: input.agentId,
          threadId: input.threadId || existing?.threadId,
          phase: existing?.phase || "thinking",
          status: existing?.status || "Thinking…",
          messages: [...base, user],
        }));
        const queue = queues.current[input.agentId] || [];
        queue.push({ ...input, text, resolve });
        queues.current[input.agentId] = queue;
        void pump(input.agentId);
      }),
    [pump, writeTurn],
  );

  const decide = useCallback(
    async (input: { threadId: string; messageId: string; decision: "approved" | "cancelled"; edits?: RoutineEdits }) => {
      const current = sessionRef.current;
      if (!current) return "Sign in again to keep chatting.";
      const apply = (status: "pending" | "approved" | "cancelled") => {
        setThreads((prev) =>
          prev.map((thread) =>
            thread.id !== input.threadId
              ? thread
              : {
                  ...thread,
                  messages: thread.messages.map((message) =>
                    message.id === input.messageId && message.approval ? { ...message, approval: { ...message.approval, status } } : message,
                  ),
                },
          ),
        );
      };
      apply(input.decision);
      try {
        await postApproval({
          ...input,
          actor: `${current.role} · ${current.deviceName}`,
          accessibleDepartments: accessibleDepartments(current),
          enterprise: current.enterprise,
          testerCode: current.inviteCode || "staff",
        });
        await refresh();
        return null;
      } catch (error) {
        apply("pending");
        return messageOf(error);
      }
    },
    [refresh],
  );

  const actOnEmailDraft = useCallback(
    async (input: {
      threadId?: string;
      messageId: string;
      action: "send" | "save_draft" | "discard";
      to: string;
      subject: string;
      body: string;
      draft?: Partial<EmailDraftCardType>;
    }) => {
      try {
        const res = await postEmailDraft(input);
        if (!res.ok || !res.emailDraft) return { error: res.error || "Could not complete that action.", needsReconnect: res.needsReconnect };
        const nextDraft = res.emailDraft;
        setThreads((prev) =>
          prev.map((thread) =>
            input.threadId && thread.id !== input.threadId
              ? thread
              : {
                  ...thread,
                  messages: thread.messages.map((message) =>
                    message.id === input.messageId ? { ...message, emailDraft: nextDraft } : message,
                  ),
                },
          ),
        );
        for (const [aid, turn] of Object.entries(turnsRef.current)) {
          if (turn.messages.some((m) => m.id === input.messageId)) {
            writeTurn(aid, (current) =>
              current
                ? {
                    ...current,
                    messages: current.messages.map((m) =>
                      m.id === input.messageId ? { ...m, emailDraft: nextDraft } : m,
                    ),
                  }
                : current,
            );
          }
        }
        await refresh();
        return null;
      } catch (error) {
        return {
          error: messageOf(error),
          needsReconnect: error instanceof ApiError ? error.needsReconnect : undefined,
        };
      }
    },
    [refresh, writeTurn],
  );

  const rememberPrefs = useCallback(async (next: AgentPrefs) => {
    prefsRef.current = next;
    setPrefs(next);
    const key = accountCacheKey(AGENT_PREFS_KEY, sessionRef.current?.cacheBinding);
    if (key) await kvSet(key, JSON.stringify(next));
  }, []);

  const pushAgent = useCallback(async (agent: Agent) => {
    try {
      if (demoMode()) return;
      await saveAgent({
        id: agent.id,
        name: agent.name,
        title: agent.title,
        description: agent.description,
        pinned: Boolean(agent.pinned),
      });
    } catch {
      /* The phone copy is what the list shows. The host catches up when it can. */
    }
  }, []);

  const renameAgent = useCallback(async (id: string, name: string) => {
    const trimmed = name.trim().slice(0, 40);
    if (!trimmed) return "Name the assistant.";
    const agent = agentOrBuiltin(agentsRef.current, id);
    if (!agent) return "That assistant isn’t on this phone.";
    const next = withName(prefsRef.current, id, trimmed);
    await rememberPrefs(next);
    await pushAgent({ ...agent, name: trimmed });
    return null;
  }, [pushAgent, rememberPrefs]);

  const setAgentPinned = useCallback(async (id: string, pinned: boolean) => {
    const agent = agentOrBuiltin(agentsRef.current, id);
    if (!agent) return;
    const next = withPin(prefsRef.current, id, pinned);
    await rememberPrefs(next);
    await pushAgent({ ...agent, name: next.names[id]?.trim() || agent.name, pinned });
  }, [pushAgent, rememberPrefs]);

  const hideAgent = useCallback(async (id: string) => {
    if (!isSeededAgent(id)) {
      if (!demoMode()) {
        try {
          const currentSession = sessionRef.current;
          await deleteAgentRequest(id);
          if (sessionRef.current !== currentSession) return "deleted" as const;
          setRawAgents((current) => {
            const next = current.filter((agent) => agent.id !== id);
            const key = accountCacheKey(AGENT_CACHE_KEY, currentSession?.cacheBinding);
            if (key) void kvSet(key, JSON.stringify(next));
            return next;
          });
          return "deleted" as const;
        } catch (error) {
          if (!(error instanceof ApiError) || error.status !== 400) throw error;
        }
      }
    }
    await rememberPrefs(withHidden(prefsRef.current, id, true));
    return "hidden" as const;
  }, [rememberPrefs]);

  const unhideAgent = useCallback(async (id: string) => {
    await rememberPrefs(withHidden(prefsRef.current, id, false));
  }, [rememberPrefs]);

  const resolveAgent = useCallback((id: string) => {
    return agents.find((agent) => agent.id === id) || presentAgents(BUILTIN_AGENTS, prefs).find((agent) => agent.id === id);
  }, [agents, prefs]);

  const startThread = useCallback(async (agentId: string) => {
    const agent = agentOrBuiltin(agentsRef.current, agentId) || presentAgents(BUILTIN_AGENTS, prefsRef.current).find((entry) => entry.id === agentId);
    if (!agent) return null;
    if (demoMode()) {
      const now = new Date().toISOString();
      const thread = { id: `local-${Date.now()}`, title: "New thread", departmentId: agent.departmentId, agentId: agent.id, createdAt: now, updatedAt: now, messages: [] };
      setThreads((prev) => [thread, ...prev]);
      threadsRef.current = [thread, ...threadsRef.current];
      return thread.id;
    }
    const thread = await createThreadRequest({
      departmentId: agent.departmentId,
      agentId: agent.id,
      title: "New thread",
    });
    setThreads((prev) => [thread, ...prev.filter((item) => item.id !== thread.id)]);
    threadsRef.current = [thread, ...threadsRef.current.filter((item) => item.id !== thread.id)];
    return thread.id;
  }, []);

  const archiveThread = useCallback(async (threadId: string) => {
    setThreads((prev) => prev.filter((item) => item.id !== threadId));
    threadsRef.current = threadsRef.current.filter((item) => item.id !== threadId);
    for (const [agentId, turn] of Object.entries(turnsRef.current)) {
      if (turn.threadId === threadId) {
        writeTurn(agentId, () => undefined);
      }
    }
    if (!demoMode()) {
      await deleteThreadRequest(threadId).catch(() => undefined);
    }
  }, [writeTurn]);

  const messagesFor = useCallback(
    (agentId: string, threadId?: string) => {
      const turn = turns[agentId];
      if (turn && (!threadId || !turn.threadId || turn.threadId === threadId)) return turn.messages;
      return latestThread(threads, agentId, threadId)?.messages || [];
    },
    [threads, turns],
  );

  const phaseFor = useCallback(
    (agentId: string): SphereState => turns[agentId]?.phase || "idle",
    [turns],
  );

  const sphere = presenceState(
    Object.values(turns).map((turn) => turn.phase),
    threads,
  );

  const value = useMemo<HatchValue>(
    () => ({
      agents,
      threads,
      files,
      status,
      hostError,
      refreshing,
      agentsHydrated,
      hiddenIds: prefs.hidden,
      turns,
      sphere,
      refresh,
      send,
      stopReply,
      decide,
      actOnEmailDraft,
      prepareAttachment,
      startThread,
      archiveThread,
      renameAgent,
      setAgentPinned,
      hideAgent,
      unhideAgent,
      resolveAgent,
      messagesFor,
      phaseFor,
    }),
    [actOnEmailDraft, agents, agentsHydrated, decide, files, hideAgent, hostError, messagesFor, phaseFor, prefs.hidden, prepareAttachment, refresh, refreshing, renameAgent, resolveAgent, send, setAgentPinned, sphere, archiveThread, startThread, status, stopReply, threads, turns, unhideAgent],
  );

  return <HatchContext.Provider value={value}>{children}</HatchContext.Provider>;
}

export function useHatch(): HatchValue {
  const value = useContext(HatchContext);
  if (!value) throw new Error("useHatch must be used inside HatchProvider");
  return value;
}
