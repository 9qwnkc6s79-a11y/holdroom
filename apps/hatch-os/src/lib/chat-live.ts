import { sealLegacyTurn, verifyLegacyTurn } from "./legacy-turn-state.ts";
import { toolNeedsApproval } from "./action-cards.ts";
import { wantsAgentTurn } from "./agent-intent.ts";
import { connectorToolNeedsApproval, listConnectors, runConnectorTool } from "./connectors.ts";
import { searchLibraryPassages } from "./library-passages.ts";
import { compileEthics, loadEthics } from "./ethics.ts";
import { resolveAgent } from "./store.ts";
import { approvalCardForCall } from "./approvals.ts";
import { newChatMessage } from "./chat.ts";
import { NORTH_DESK, migrateWorkspaceId } from "./departments.ts";
import { scheduleImageCaption } from "./image-caption.ts";
import { chooseChatLane, forStorage, modelTextForTurn, withImageParts, withoutImagePayload } from "./images.ts";
import { agentLlmConfig, llmConfig, type ChatMessage as LlmMessage, type LlmEndpoint } from "./llm.ts";
import { buildAgentMessages, buildAskMessages } from "./prompt.ts";
import { missingImageMessage, prepareTurnImages } from "./vision-turn.ts";
import { cancelRunpodChat, readRunpodHealth, readRunpodJob, runpodEndpointId, submitRunpodChat } from "./runpod-jobs.ts";
import {
  appendThreadMessages,
  createThread,
  fileListing,
  getThread,
  recordAuditEntry,
  retrieveFirm,
} from "./store.ts";
import { thinkingOffExtras } from "./think.ts";
import { inspectThreadHistory } from "./thread-history.ts";
import { connectorSchemas, executeTool, mentionedReads, openaiToolSchemas, type ToolCall } from "./tools.ts";
import type { ApprovalCard, ChatAttachment, Source, ToolEvent } from "./types.ts";
import { ensureThreadScoped, getThreadScoped, saveThreadScoped } from "./thread-store.ts";
import { scrubVaultSecrets } from "./vault.ts";

const MAX_MODEL_TURNS = 6;

export interface LiveTurnState {
  version: 1;
  sig?: string;
  threadId: string;
  messageId: string;
  query: string;
  agentId: string;
  actor: string;
  workspaceId: string;
  accessibleDepartments: string[];
  enterprise: boolean;
  defaultDepartmentId: string;
  lane: "ask" | "agent";
  llmMessages: LlmMessage[];
  visible: string;
  tools: ToolEvent[];
  sources: Source[];
  job?: { id: string; endpointId: string; lane: "ask" | "agent"; submittedAt?: number };
  /** JPEG data URLs for the first model submit. Stripped before the state is returned. */
  pendingImages?: string[];
  imageFileIds?: string[];
  turnsLeft: number;
  forceSynthesize?: boolean;
  testerCode?: string;
  startedAt?: number;
  temperature?: number;
  connectorKinds?: string[];
}

export interface LiveTurnResult {
  phase: "wait" | "done";
  state?: LiveTurnState;
  note?: string;
  threadId: string;
  messageId?: string;
  text?: string;
  tools?: ToolEvent[];
  sources?: Source[];
  approval?: ApprovalCard;
  title?: string;
  error?: boolean;
  modelOffline?: boolean;
}

export interface LiveTurnInput {
  query: string;
  context?: string;
  departmentId?: string;
  roomId?: string;
  threadId?: string;
  accessibleDepartments?: string[];
  enterprise?: boolean;
  attachments?: ChatAttachment[];
  agent?: boolean;
  agentId?: string;
  actor?: string;
  defaultDepartmentId?: string;
  replyTo?: { text: string };
  testerCode?: string;
  startedAt?: number;
}

export function liveRunpodReady(): boolean {
  const ask = llmConfig().primary;
  const agent = agentLlmConfig().primary;
  return Boolean(
    (ask.kind === "remote" && runpodEndpointId(ask.rawBase) && ask.apiKey) ||
      (agent.kind === "remote" && runpodEndpointId(agent.rawBase) && agent.apiKey),
  );
}

export async function startLiveTurn(input: LiveTurnInput): Promise<LiveTurnResult> {
  const workspaceId = migrateWorkspaceId(input.departmentId || input.roomId || NORTH_DESK);
  const query = input.query.trim();
  const prepared = await prepareTurnImages(input.attachments);
  const modelQuery = modelTextForTurn(query, input.context, prepared.hasImage);
  const agent = resolveAgent(input.agentId);
  const scope = input.testerCode || "staff";
  const thread = input.threadId ? await getThreadScoped(scope, input.threadId) : createThread(workspaceId, query.slice(0, 42), agent.id);
  const active = thread || createThread(workspaceId, query.slice(0, 42), agent.id);
  const sources = [
    ...retrieveFirm(query),
    ...(input.testerCode ? await searchLibraryPassages(input.testerCode, query) : []),
  ];
  const reads = mentionedReads(query);
  const tools = reads.map((item) => item.event);
  const user = newChatMessage("user", query, {
    attachments: Array.isArray(input.attachments) ? input.attachments.map(forStorage) : undefined,
    replyTo: input.replyTo,
  });
  await saveThreadScoped(scope, appendThreadMessages(active.id, [user]));
  if (prepared.hasImage && !prepared.dataUrls.length) {
    const missed = newChatMessage("assistant", missingImageMessage((input.attachments || []).map((file) => file.name)), { done: true });
    await saveThreadScoped(scope, appendThreadMessages(active.id, [missed]));
    return {
      phase: "done",
      threadId: active.id,
      messageId: missed.id,
      text: missed.text,
      error: true,
      tools: [],
      sources: [],
    };
  }
  recordAuditEntry(
    {
      name: "ask",
      ok: true,
      detail: scrubVaultSecrets(`${agent.name}: ${query}`).slice(0, 400),
      departmentId: workspaceId,
    },
    { actor: input.actor || "signed-in", agentId: agent.id, kind: "ask" },
  );
  const assistant = newChatMessage("assistant", "", { done: false });
  const history = inspectThreadHistory(getThread(active.id)?.messages || [], { excludeLastUser: query }).turns;
  const ethics = await loadEthics(input.testerCode || "staff", agent.id);
  const connected = await listConnectors(input.testerCode || "staff");
  const toolTurn = ethics.model === "hermes" || connected.length > 0 || wantsAgentTurn(query, false);
  const lane = chooseChatLane({ hasImage: prepared.hasImage, agent: input.agent, toolTurn });
  const prompt = {
    workspaceId,
    query: modelQuery,
    ethics: compileEthics(ethics, { toolTurn: lane === "agent" }),
    sources,
    fileListing: fileListing(workspaceId),
    toolResults: tools,
    extra: reads.map((item) => item.extra).filter(Boolean),
    accessibleDepartments: input.accessibleDepartments || [],
    history,
    defaultDepartmentId: input.defaultDepartmentId || agent.writeDepartmentId,
    seeingImage: prepared.hasImage,
  };
  const state: LiveTurnState = {
    version: 1,
    threadId: active.id,
    messageId: assistant.id,
    query,
    agentId: agent.id,
    actor: input.actor || "signed-in",
    workspaceId,
    accessibleDepartments: input.accessibleDepartments || [],
    enterprise: Boolean(input.enterprise),
    defaultDepartmentId: input.defaultDepartmentId || agent.writeDepartmentId,
    lane,
    llmMessages: lane === "agent" ? buildAgentMessages(prompt) : buildAskMessages(prompt),
    pendingImages: prepared.dataUrls,
    imageFileIds: prepared.fileIds,
    visible: "",
    tools,
    sources,
    turnsLeft: MAX_MODEL_TURNS,
    testerCode: scope,
    startedAt: input.startedAt || Date.now(),
    temperature: ethics.temperature,
    connectorKinds: connected.map((item) => item.kind),
  };
  return advanceLiveTurnInternal(state);
}

function pack(result: LiveTurnResult): LiveTurnResult {
  if (result.state) result.state = sealLegacyTurn(withoutImagePayload(result.state));
  return result;
}

export async function cancelLegacyJob(state: LiveTurnState): Promise<boolean> {
  if(!verifyLegacyTurn(state))return false;
  if(!state.job)return true;
  const endpoint=endpointFor(state.job.lane,state.job.endpointId);
  return endpoint ? (await cancelRunpodChat(endpoint,state.job.id)).confirmed : false;
}

export async function advanceLiveTurn(state: LiveTurnState): Promise<LiveTurnResult> {
  if (!verifyLegacyTurn(state)) return {phase:"done",threadId:state?.threadId||"",text:"This reply expired. Please send your message again.",error:true};
  return advanceLiveTurnInternal(state);
}

async function advanceLiveTurnInternal(state: LiveTurnState): Promise<LiveTurnResult> {
  const thread=state.testerCode&&state.threadId ? await ensureThreadScoped(state.testerCode,state.threadId) : null;
  if(!thread)return {phase:"done",threadId:state.threadId,text:"This conversation is no longer available. Send your message again.",error:true};
  const saved=(record:typeof thread)=>record.messages.find(message=>message.id===state.messageId&&message.role==="assistant"&&message.done);
  const completed=(message:NonNullable<ReturnType<typeof saved>>):LiveTurnResult=>({phase:"done",threadId:state.threadId,messageId:message.id,text:message.text,tools:message.tools,sources:message.sources,approval:message.approval});
  const prior=saved(thread);
  if(prior)return completed(prior);
  if (state.job) {
    const endpoint = endpointFor(state.job.lane, state.job.endpointId);
    if (!endpoint) return finishError(state, "That model endpoint is not configured.");
    const job = await readRunpodJob(endpoint, state.job.id);
    if (!job.done && !job.failed) {
      let note = activityNoteForState(state);
      if (job.status !== "IN_PROGRESS") {
        const queuedMs = state.job.submittedAt ? Date.now() - state.job.submittedAt : 0;
        const health = await readRunpodHealth(endpoint);
        if ((health !== null && health.readyWorkers === 0) || queuedMs >= 20_000) {
          note = "Warming up the firm model… the first message after a break can take 2–5 minutes.";
        }
      }
      return pack({ phase: "wait", state, note, threadId: state.threadId, messageId: state.messageId });
    }
    const fresh=await getThreadScoped(state.testerCode!,state.threadId);
    if(!fresh)return {phase:"done",threadId:state.threadId,text:"This conversation is no longer available.",error:true};
    const final=saved(fresh);
    if(final)return completed(final);
    state.job = undefined;
    state.turnsLeft -= 1;
    if (job.failed) {
      const detail = job.error || "The firm model failed.";
      const visionReject = Boolean(state.imageFileIds?.length) && /image|multimodal|vision|unsupported|content/i.test(detail);
      return finishError(
        state,
        visionReject
          ? `${detail} The Ask worker needs vLLM 0.17 or newer with the Qwen3.8 vision tower loaded, not a text-only setup.`
          : detail,
      );
    }
    if (!job.toolCalls.length || state.forceSynthesize) {
      state.visible = [state.visible, job.text].filter(Boolean).join("\n\n");
    }
    const needsApproval = (call: ToolCall) => toolNeedsApproval(call.name) || connectorToolNeedsApproval(call.name, call.arguments);
    const held = job.toolCalls.find(needsApproval);
    const safe = job.toolCalls.filter((call) => !needsApproval(call));
    if (state.lane === "agent") {
      const extras: string[] = [];
      for (const call of safe) {
        const result: { event: ToolEvent; sources?: Source[]; extra?: string } = /^(email_|calendar_|cloud_files_|slack_|notion_|github_|linear_|mcp_)/.test(call.name)
          ? await runConnectorTool(state.testerCode || "staff", call.name, stringifyArgs(call.arguments), false)
          : executeTool(call, toolContext(state));
        state.tools.push(result.event);
        if (result.sources?.length) state.sources.push(...result.sources);
        if (result.extra) extras.push(result.extra);
      }
      if (held) return finishApproval(state, held);
      if (safe.length && !state.forceSynthesize) {
        const finalPass = state.turnsLeft <= 0;
        if (finalPass) state.forceSynthesize = true;
        state.llmMessages = [
          ...state.llmMessages,
          { role: "assistant", content: job.text || "(tool call)" },
          {
            role: "user",
            content: [
              "Tool results:",
              ...state.tools.slice(-safe.length).map((tool) => `- ${tool.name}: ${tool.ok ? "ok" : "denied"} — ${tool.detail}`),
              ...extras,
              finalPass
                ? "You have all the tool results above. Do NOT call more tools. Write a clear, concrete briefing directly answering the user's question (current status, latest decision, who is waiting on whom, key dates, attachment names, next steps, and genuine open questions). Do not ask for clarification."
                : "Continue. If you already have full email/file content to answer concretely (status, latest decision, who is waiting on whom, dates, attachment names, next steps, open questions), answer directly now. If you only saw a subject/title and still need the full body or another source, call email_read / cloud_files_read / read_file now.",
            ].join("\n"),
          },
        ];
        return pack(await submit(state));
      }
    }
    return pack(await finishText(state));
  }
  return pack(await submit(state));
}

async function submit(state: LiveTurnState): Promise<LiveTurnResult> {
  const lane = state.lane;
  const endpoint = lane === "agent" ? agentLlmConfig().primary : llmConfig().primary;
  const endpointId = runpodEndpointId(endpoint.rawBase);
  if (!endpointId || !endpoint.apiKey) {
    return finishError(state, "The firm model is offline. The RunPod key is not set on this system.");
  }
  const beforeSubmit=await getThreadScoped(state.testerCode||"staff",state.threadId);
  if(!beforeSubmit)return {phase:"done",threadId:state.threadId,text:"This conversation is no longer available.",error:true};
  const terminal=beforeSubmit.messages.find(m=>m.id===state.messageId&&m.role==="assistant"&&m.done);
  if(terminal)return {phase:"done",threadId:state.threadId,messageId:terminal.id,text:terminal.text,sources:terminal.sources,tools:terminal.tools,approval:terminal.approval};
  const outbound = withImageParts(state.llmMessages, state.pendingImages || []);
  const seeing = outbound.some((message) => typeof message.content !== "string");
  const [jobId, health] = await Promise.all([
    submitRunpodChat(endpoint, {
      model: endpoint.model,
      messages: outbound,
      tools: lane === "agent" && !state.forceSynthesize ? openaiToolSchemas(connectorSchemas(new Set(state.connectorKinds || []))) : undefined,
      temperature: state.temperature,
      extras: { ...thinkingOffExtras(true), ...(seeing || lane === "agent" ? { max_tokens: 2048 } : {}) },
    }),
    readRunpodHealth(endpoint),
  ]);
  state.job = { id: jobId, endpointId, lane, submittedAt: Date.now() };
  const afterSubmit=await getThreadScoped(state.testerCode||"staff",state.threadId);
  const stopped=afterSubmit?.messages.find(m=>m.id===state.messageId&&m.role==="assistant"&&m.done);
  if(stopped){
    await cancelRunpodChat(endpoint,jobId);
    return {phase:"done",threadId:state.threadId,messageId:state.messageId,text:stopped?.text||"This conversation is no longer available.",sources:stopped?.sources,tools:stopped?.tools,approval:stopped?.approval};
  }
  const cold = health !== null && health.readyWorkers === 0;
  return {
    phase: "wait",
    state,
    note: cold ? "Warming up the firm model… the first message after a break can take 2–5 minutes." : activityNoteForState(state),
    threadId: state.threadId,
    messageId: state.messageId,
  };
}

function endpointFor(lane: "ask" | "agent", endpointId: string): LlmEndpoint | null {
  const endpoint = lane === "agent" ? agentLlmConfig().primary : llmConfig().primary;
  if (runpodEndpointId(endpoint.rawBase) !== endpointId) return null;
  return endpoint;
}

function stringifyArgs(args: Record<string, unknown> | undefined) {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(args || {})) {
    out[key] = typeof value === "string" ? value : value == null ? "" : JSON.stringify(value);
  }
  return out;
}

function toolContext(state: LiveTurnState) {
  return {
    workspaceId: state.workspaceId,
    accessibleDepartments: state.accessibleDepartments,
    enterprise: state.enterprise,
    defaultDepartmentId: state.defaultDepartmentId,
  };
}

async function priorLegacyFinal(state:LiveTurnState):Promise<LiveTurnResult|undefined>{
  const latest=await getThreadScoped(state.testerCode||"staff",state.threadId);
  if(!latest)return {phase:"done",threadId:state.threadId,text:"This conversation is no longer available.",error:true};
  const prior=latest.messages.find(m=>m.id===state.messageId&&m.role==="assistant"&&m.done);
  return prior?{phase:"done",threadId:state.threadId,messageId:prior.id,text:prior.text,sources:prior.sources,tools:prior.tools,approval:prior.approval}:undefined;
}

async function finishApproval(state: LiveTurnState, call: ToolCall): Promise<LiveTurnResult> {
  const prior=await priorLegacyFinal(state);
  if(prior)return prior;
  const approval = approvalCardForCall(call, { agentId: state.agentId });
  const text = state.visible.trim() || approval.summary;
  const message = {
    ...newChatMessage("assistant", text),
    id: state.messageId,
    done: true,
    sources: state.sources,
    tools: state.tools,
    approval,
  };
  await saveThreadScoped(state.testerCode || "staff", appendThreadMessages(state.threadId, [message]));
  return {
    phase: "done",
    threadId: state.threadId,
    messageId: message.id,
    text,
    tools: state.tools,
    sources: state.sources,
    approval,
    title: getThread(state.threadId)?.title,
  };
}

async function finishText(state: LiveTurnState): Promise<LiveTurnResult> {
  const prior=await priorLegacyFinal(state);
  if(prior)return prior;
  if (state.imageFileIds?.length) scheduleImageCaption(state.imageFileIds);
  const text = state.visible.trim() || "The model returned an empty reply.";
  const message = {
    ...newChatMessage("assistant", text),
    id: state.messageId,
    done: true,
    sources: state.sources,
    tools: state.tools,
  };
  await saveThreadScoped(state.testerCode || "staff", appendThreadMessages(state.threadId, [message]));
  return {
    phase: "done",
    threadId: state.threadId,
    messageId: message.id,
    text,
    tools: state.tools,
    sources: state.sources,
    title: getThread(state.threadId)?.title,
  };
}

async function finishError(state: LiveTurnState, detail: string): Promise<LiveTurnResult> {
  const prior=await priorLegacyFinal(state);
  if(prior)return prior;
  const text = `The model is offline. ${detail} Nothing was sent to an outside AI lab.`;
  const message = {
    ...newChatMessage("assistant", text),
    id: state.messageId,
    done: true,
    sources: [],
    tools: state.tools,
  };
  await saveThreadScoped(state.testerCode || "staff", appendThreadMessages(state.threadId, [message]));
  return {
    phase: "done",
    threadId: state.threadId,
    messageId: message.id,
    text,
    tools: state.tools,
    error: true,
    modelOffline: true,
    title: getThread(state.threadId)?.title,
  };
}

function activityNoteForState(state: LiveTurnState): string {
  const last = state.tools[state.tools.length - 1];
  if (state.forceSynthesize) return "Writing your briefing…";
  if (last) {
    if (last.name.startsWith("email_")) return "Reading Gmail…";
    if (last.name.startsWith("cloud_files_")) return "Reading Drive…";
    if (last.name === "search_library" || last.name === "read_file" || last.name === "list_files") return "Searching file room…";
    if (last.name.startsWith("slack_")) return "Reading Slack…";
    if (last.name.startsWith("calendar_")) return "Checking calendar…";
    return "Working on your reply…";
  }
  return state.lane === "agent" ? "Searching your workspace…" : "Thinking…";
}
