import type { LlmEndpoint } from "./llm.ts";
import type { OpenAiTool } from "./tools.ts";
import { parseToolCalls, sameToolCall, stripToolMarkup, type ToolCall } from "./tool-parse.ts";
import { stripThinkBlocks } from "./think.ts";

export interface RunpodChatBody {
  model: string;
  messages: { role: string; content: string | { type: string; text?: string; image_url?: { url: string } }[] }[];
  tools?: OpenAiTool[];
  extras?: Record<string, unknown>;
  temperature?: number;
}

export function runpodEndpointId(rawBase: string): string | null {
  const match = String(rawBase || "").match(/\/v2\/([^/]+)/);
  return match?.[1] || null;
}

export function runpodApiRoot(rawBase: string): string | null {
  const id = runpodEndpointId(rawBase);
  if (!id) return null;
  try {
    const origin = new URL(rawBase.includes("://") ? rawBase : `https://${rawBase}`).origin;
    return `${origin}/v2/${id}`;
  } catch {
    return null;
  }
}

export async function submitRunpodChat(endpoint: LlmEndpoint, body: RunpodChatBody): Promise<string> {
  const { assertFirmModelHost } = await import("./llm.ts");
  assertFirmModelHost(endpoint.rawBase);
  const root = runpodApiRoot(endpoint.rawBase);
  if (!root) throw new Error(`Cannot find a RunPod endpoint id in ${endpoint.host}`);
  const res = await fetch(`${root}/run`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${endpoint.apiKey}`,
    },
    body: JSON.stringify({
      input: {
        openai_route: "/v1/chat/completions",
        openai_input: {
          model: body.model,
          messages: body.messages,
          temperature: typeof body.temperature === "number" ? body.temperature : 0.2,
          stream: false,
          ...(body.extras || {}),
          ...(body.tools?.length ? { tools: body.tools, tool_choice: "auto" } : {}),
        },
      },
    }),
    signal: AbortSignal.timeout(20_000),
  });
  const json = (await res.json().catch(() => null)) as { id?: string; error?: string } | null;
  if (!res.ok || !json?.id) {
    const detail = json?.error || `HTTP ${res.status}`;
    throw new Error(`RunPod did not accept the job (${detail}).`);
  }
  return json.id;
}

/** Cancel only the specific queued/running job, never the whole endpoint queue.
 * RunPod reports CANCELLED for a stopped job; terminal jobs are no longer running.
 * https://docs.runpod.io/serverless/endpoints/operation-reference#/cancel
 */
export async function cancelRunpodChat(endpoint: LlmEndpoint, jobId: string): Promise<{confirmed:boolean;status:string}> {
  const {assertFirmModelHost}=await import("./llm.ts");
  assertFirmModelHost(endpoint.rawBase);
  const root=runpodApiRoot(endpoint.rawBase);
  if(!root||!endpoint.apiKey||!jobId)return {confirmed:false,status:"UNKNOWN"};
  try{
    const response=await fetch(`${root}/cancel/${encodeURIComponent(jobId)}`,{method:"POST",headers:{Authorization:`Bearer ${endpoint.apiKey}`},signal:AbortSignal.timeout(12_000)});
    const json=await response.json().catch(()=>null) as {status?:string}|null;
    const status=json?.status||"UNKNOWN";
    return {confirmed:response.ok&&["CANCELLED","COMPLETED","FAILED","TIMED_OUT"].includes(status),status};
  }catch{return {confirmed:false,status:"UNKNOWN"};}
}

export interface RunpodHealth {
  idle: number;
  initializing: number;
  ready: number;
  running: number;
  throttled: number;
  unhealthy: number;
  readyWorkers: number;
  warm: boolean;
  inQueue: number;
}

export async function readRunpodHealth(endpoint: LlmEndpoint): Promise<RunpodHealth | null> {
  const root = runpodApiRoot(endpoint.rawBase);
  if (!root || !endpoint.apiKey) return null;
  try {
    const res = await fetch(`${root}/health`, {
      headers: { Authorization: `Bearer ${endpoint.apiKey}` },
      signal: AbortSignal.timeout(2_500),
    });
    if (!res.ok) return null;
    const json = (await res.json().catch(() => null)) as {
      jobs?: { inQueue?: number };
      workers?: {
        idle?: number;
        initializing?: number;
        ready?: number;
        running?: number;
        throttled?: number;
        unhealthy?: number;
      };
    } | null;
    if (!json?.workers) return null;
    const w = json.workers;
    const idle = Number(w.idle || 0);
    const initializing = Number(w.initializing || 0);
    const ready = Number(w.ready || 0);
    const running = Number(w.running || 0);
    const throttled = Number(w.throttled || 0);
    const unhealthy = Number(w.unhealthy || 0);
    const readyWorkers = idle + ready + running;
    return {
      idle,
      initializing,
      ready,
      running,
      throttled,
      unhealthy,
      readyWorkers,
      warm: readyWorkers > 0,
      inQueue: Number(json.jobs?.inQueue || 0),
    };
  } catch {
    return null;
  }
}

/** Queue state is not inference: only call it warming when no usable worker is present. */
export function runpodWaitNote(jobStatus: string, health: RunpodHealth | null, fallback: string): string {
  if (jobStatus === "IN_PROGRESS") return fallback;
  if (health && health.readyWorkers === 0 && health.initializing > 0) return "Warming up the firm model…";
  if (health && health.readyWorkers === 0) {
    if (health.throttled > 0 || health.unhealthy > 0) return "Waiting for available model capacity…";
    return "Waiting for a firm model worker…";
  }
  if (jobStatus === "IN_QUEUE") return "Waiting in the firm model queue…";
  return "Checking the firm model status…";
}

/** RunPod reports queue and execution durations separately (milliseconds). Never log job IDs, prompts, or responses. */
export function runpodJobTiming(raw: { delayTime?: unknown; executionTime?: unknown }): { queueMs?: number; executionMs?: number } {
  const ms = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
  return { queueMs: ms(raw.delayTime), executionMs: ms(raw.executionTime) };
}

export interface RunpodJobView {
  status: string;
  done: boolean;
  failed: boolean;
  text: string;
  toolCalls: ToolCall[];
  error?: string;
  queueMs?: number;
  executionMs?: number;
  /** Error the model server returned inside a completed job (e.g. tools refused). */
  outputError?: string;
}

export async function readRunpodJob(endpoint: LlmEndpoint, jobId: string): Promise<RunpodJobView> {
  const root = runpodApiRoot(endpoint.rawBase);
  if (!root) throw new Error("RunPod endpoint id is missing.");
  const res = await fetch(`${root}/status/${encodeURIComponent(jobId)}`, {
    headers: { Authorization: `Bearer ${endpoint.apiKey}` },
    signal: AbortSignal.timeout(20_000),
  });
  const json = (await res.json().catch(() => null)) as { status?: string; error?: string; output?: unknown; delayTime?: unknown; executionTime?: unknown } | null;
  if (!res.ok || !json) {
    throw new Error(`RunPod status HTTP ${res.status}`);
  }
  const status = json.status || "UNKNOWN";
  const failed = status === "FAILED" || status === "CANCELLED" || status === "TIMED_OUT";
  const done = status === "COMPLETED";
  const parsed = done ? parseRunpodChatOutput(json.output) : { text: "", toolCalls: [] as ToolCall[] };
  return {
    status,
    done,
    failed,
    ...runpodJobTiming(json),
    text: parsed.text,
    toolCalls: parsed.toolCalls,
    outputError: done ? outputErrorOf(json.output) : undefined,
    error: failed ? json.error || `RunPod job ${status}` : undefined,
  };
}

/** vLLM errors come back inside a COMPLETED job when RAW_OPENAI_OUTPUT is on. */
export function outputErrorOf(output: unknown, depth = 0): string | undefined {
  if (depth > 5) return undefined;
  const seen = Array.isArray(output) ? output : [output];
  for (const item of seen) {
    if (!item || typeof item !== "object") continue;
    const rec = item as { error?: unknown; message?: unknown; object?: unknown; output?: unknown };
    if (rec.error) return typeof rec.error === "string" ? rec.error : JSON.stringify(rec.error).slice(0, 400);
    if (rec.object === "error" && typeof rec.message === "string") return rec.message;
    if (rec.output !== undefined) {
      const nested = outputErrorOf(rec.output, depth + 1);
      if (nested) return nested;
    }
  }
  return undefined;
}

/** Accept the shapes the vLLM worker returns: a completion, a wrapper, a one-item array, or streamed chunks. */
export function parseRunpodChatOutput(output: unknown): { text: string; toolCalls: ToolCall[] } {
  const pieces = Array.isArray(output) ? output : [output];
  let text = "";
  const toolCalls: ToolCall[] = [];
  for (const piece of pieces) {
    const completion = unwrapCompletion(piece);
    if (!completion) continue;
    const choice = completion.choices?.[0];
    const message = choice?.message;
    if (typeof message?.content === "string") text += message.content;
    else if (typeof choice?.delta?.content === "string") text += choice.delta.content;
    for (const call of message?.tool_calls || []) {
      const name = call.function?.name;
      if (!name) continue;
      let args: Record<string, unknown> = {};
      const raw = call.function?.arguments;
      if (typeof raw === "string" && raw.trim()) {
        try {
          const parsed = JSON.parse(raw) as unknown;
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) args = parsed as Record<string, unknown>;
        } catch {
          args = {};
        }
      }
      const parsedCall = { name, arguments: args };
      if (!toolCalls.some((prior) => sameToolCall(prior, parsedCall))) toolCalls.push(parsedCall);
    }
  }
  const clean = stripThinkBlocks(text);
  for (const extra of parseToolCalls(clean)) {
    if (!toolCalls.some((call) => sameToolCall(call, extra))) toolCalls.push(extra);
  }
  return { text: stripToolMarkup(clean), toolCalls };
}

function unwrapCompletion(value: unknown): Completion | null {
  if (!value || typeof value !== "object") return null;
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = unwrapCompletion(item);
      if (found) return found;
    }
    return null;
  }
  const record = value as Completion & { output?: unknown };
  if (Array.isArray(record.choices)) return record;
  if (record.output) return unwrapCompletion(record.output);
  return null;
}

interface Completion {
  choices?: {
    message?: {
      content?: string;
      tool_calls?: { function?: { name?: string; arguments?: string } }[];
    };
    delta?: { content?: string };
  }[];
  output?: unknown;
}
