/**
 * Dictation goes to a Whisper server the firm runs (faster-whisper or whisper.cpp).
 * Hatch does not call OpenAI, Groq, Deepgram, or any other paid transcription API.
 */

/** Shown in the app. Operator setup stays in the server log. */
export const DICTATION_UNAVAILABLE = "Dictation isn't available yet on this Hatch.";

const UNSET_LOG =
  "Dictation is not configured. Set HATCH_WHISPER_URL to a self-hosted Whisper endpoint (faster-whisper or whisper.cpp). Audio was not sent to another company.";

const PAID_HOSTS = [
  /(^|\.)openai\.com$/i,
  /(^|\.)groq\.com$/i,
  /(^|\.)deepgram\.com$/i,
  /(^|\.)assemblyai\.com$/i,
  /(^|\.)googleapis\.com$/i,
  /(^|\.)amazonaws\.com$/i,
  /(^|\.)rev\.ai$/i,
  /(^|\.)gladia\.io$/i,
  /(^|\.)elevenlabs\.io$/i,
  /(^|\.)mistral\.ai$/i,
  /(^|\.)fireworks\.ai$/i,
];

export type WhisperStyle = "openai" | "whisper.cpp";

export type WhisperEnv = Record<string, string | undefined>;

export type WhisperConfig =
  | { ok: true; url: string; model: string; style: WhisperStyle }
  | { ok: false; error: string; status: number };

export type WhisperResult = { ok: true; text: string } | { ok: false; error: string; status: number };

const DEFAULT_MODEL = "Systran/faster-whisper-small";

function styleOf(url: URL, raw: string | undefined): WhisperStyle {
  const explicit = (raw || "").trim().toLowerCase();
  if (explicit === "whisper.cpp" || explicit === "whisper-cpp" || explicit === "cpp") return "whisper.cpp";
  if (explicit === "openai" || explicit === "faster-whisper" || explicit === "fasterwhisper") return "openai";
  if (/\/inference\/?$/.test(url.pathname)) return "whisper.cpp";
  return "openai";
}

export function whisperConfig(env: WhisperEnv = process.env): WhisperConfig {
  const raw = (env.HATCH_WHISPER_URL || "").trim();
  if (!raw) {
    console.error(UNSET_LOG);
    return { ok: false, error: DICTATION_UNAVAILABLE, status: 503 };
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    console.error("HATCH_WHISPER_URL is not a valid URL.");
    return { ok: false, error: DICTATION_UNAVAILABLE, status: 503 };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    console.error("HATCH_WHISPER_URL must start with http:// or https://.");
    return { ok: false, error: DICTATION_UNAVAILABLE, status: 503 };
  }
  if (PAID_HOSTS.some((pattern) => pattern.test(url.hostname))) {
    console.error("HATCH_WHISPER_URL has to be your own Whisper server. Hatch does not send audio to a paid transcription API.");
    return { ok: false, error: DICTATION_UNAVAILABLE, status: 503 };
  }
  const style = styleOf(url, env.HATCH_WHISPER_STYLE);
  const path = url.pathname.replace(/\/$/, "");
  if (!path) url.pathname = style === "whisper.cpp" ? "/inference" : "/v1/audio/transcriptions";
  const model = (env.HATCH_WHISPER_MODEL || DEFAULT_MODEL).trim() || DEFAULT_MODEL;
  return { ok: true, url: url.toString(), model, style };
}

type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export async function transcribeWithWhisper(
  file: Blob,
  filename: string,
  env: WhisperEnv = process.env,
  fetchImpl: FetchLike = fetch,
): Promise<WhisperResult> {
  const cfg = whisperConfig(env);
  if (!cfg.ok) return cfg;
  const form = new FormData();
  const named = filename || "dictation.wav";
  form.append("file", file, named);
  form.append("response_format", "json");
  form.append("temperature", "0");
  if (cfg.style === "openai") {
    form.append("model", cfg.model);
    form.append("language", "en");
  }
  let res: Response;
  try {
    res = await fetchImpl(cfg.url, { method: "POST", body: form, signal: AbortSignal.timeout(55_000) });
  } catch {
    return { ok: false, error: "Hatch could not reach the speech service on your firm’s host.", status: 502 };
  }
  const data = (await res.json().catch(() => null)) as { text?: unknown; error?: unknown; detail?: unknown } | null;
  if (!res.ok) {
    const detail = typeof data?.error === "string" ? data.error : typeof data?.detail === "string" ? data.detail : "";
    return { ok: false, error: detail || `The speech service returned ${res.status}.`, status: 502 };
  }
  const text = typeof data?.text === "string" ? data.text.trim() : "";
  return { ok: true, text };
}
