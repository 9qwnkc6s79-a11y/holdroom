import assert from "node:assert/strict";
import test from "node:test";
import { DICTATION_UNAVAILABLE, transcribeWithWhisper, whisperConfig } from "./whisper.ts";

test("an unset Whisper URL tells the tester dictation is unavailable and logs the setup", () => {
  const logs: string[] = [];
  const prev = console.error;
  console.error = (...args: unknown[]) => {
    logs.push(args.map(String).join(" "));
  };
  try {
    const cfg = whisperConfig({});
    assert.equal(cfg.ok, false);
    if (!cfg.ok) {
      assert.equal(cfg.status, 503);
      assert.equal(cfg.error, DICTATION_UNAVAILABLE);
      assert.doesNotMatch(cfg.error, /HATCH_WHISPER_URL|Whisper|faster-whisper/);
    }
    assert.match(logs.join("\n"), /HATCH_WHISPER_URL/);
    assert.match(logs.join("\n"), /self-hosted Whisper/);
  } finally {
    console.error = prev;
  }
});

test("paid transcription hosts are refused without telling the tester how to configure it", () => {
  const logs: string[] = [];
  const prev = console.error;
  console.error = (...args: unknown[]) => {
    logs.push(args.map(String).join(" "));
  };
  try {
    const cfg = whisperConfig({ HATCH_WHISPER_URL: "https://api.openai.com/v1/audio/transcriptions" });
    assert.equal(cfg.ok, false);
    if (!cfg.ok) {
      assert.equal(cfg.error, DICTATION_UNAVAILABLE);
      assert.doesNotMatch(cfg.error, /openai|HATCH_WHISPER_URL|paid/);
    }
    assert.match(logs.join("\n"), /paid transcription API/);
  } finally {
    console.error = prev;
  }
});

test("a bare host URL posts to faster-whisper’s OpenAI-compatible route", async () => {
  const calls: { url: string; model: string }[] = [];
  const fetchImpl = async (url: string, init: RequestInit) => {
    const form = init.body as FormData;
    calls.push({ url, model: String(form.get("model") || "") });
    return new Response(JSON.stringify({ text: "  draft the close memo  " }), { status: 200 });
  };
  const result = await transcribeWithWhisper(new Blob(["wav"]), "dictation.wav", { HATCH_WHISPER_URL: "http://10.0.0.8:8000" }, fetchImpl);
  assert.equal(result.ok, true);
  if (result.ok) assert.equal(result.text, "draft the close memo");
  assert.equal(calls[0]?.url, "http://10.0.0.8:8000/v1/audio/transcriptions");
  assert.equal(calls[0]?.model, "Systran/faster-whisper-small");
});

test("whisper.cpp uses /inference and does not send a hosted model name", async () => {
  let model = "sent";
  const fetchImpl = async (url: string, init: RequestInit) => {
    assert.equal(url, "http://127.0.0.1:8080/inference");
    model = String((init.body as FormData).get("model") || "");
    return new Response(JSON.stringify({ text: "hello" }), { status: 200 });
  };
  const result = await transcribeWithWhisper(
    new Blob(["wav"]),
    "dictation.wav",
    { HATCH_WHISPER_URL: "http://127.0.0.1:8080", HATCH_WHISPER_STYLE: "whisper.cpp" },
    fetchImpl,
  );
  assert.equal(result.ok, true);
  assert.equal(model, "");
});

test("a down speech server surfaces its error", async () => {
  const fetchImpl = async () => new Response(JSON.stringify({ error: "model not loaded" }), { status: 500 });
  const result = await transcribeWithWhisper(new Blob(["wav"]), "a.wav", { HATCH_WHISPER_URL: "http://127.0.0.1:8000/v1/audio/transcriptions" }, fetchImpl);
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.status, 502);
    assert.match(result.error, /model not loaded/);
  }
});
