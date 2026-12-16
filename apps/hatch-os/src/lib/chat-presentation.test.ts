import test from "node:test";
import assert from "node:assert/strict";
import { chatProgress, elapsedChatProgress, visibleChatSources, webComposerControls } from "./chat-presentation.ts";

test("server status is shown even if note is absent; legacy and warming notes survive", () => {
  assert.equal(chatProgress({ status: "Reading sample budget" }), "Reading sample budget");
  assert.equal(chatProgress({ status: "Reading sample budget", note: "Thinking…" }), "Reading sample budget");
  assert.equal(chatProgress({ note: "Searching documents" }), "Searching documents");
  assert.equal(chatProgress({ status: "Working", note: "Warming up your firm’s host" }), "Warming up your firm’s host");
  assert.equal(chatProgress({}), "Thinking…");
});

test("web mic steps aside while typing and send remains available for attachments", () => {
  assert.deepEqual(webComposerControls("hello", 0), { showMic: false, showSend: true });
  assert.deepEqual(webComposerControls("", 0), { showMic: false, showSend: false });
  assert.deepEqual(webComposerControls("", 1), { showMic: false, showSend: true });
});

test("only cited, safe, deduplicated sources become web chips", () => {
  const good = { file: "Sample budget", room: "Files", url: "https://example.invalid/budget", snippet: "Sample." };
  const other = { file: "Unrelated furniture receipt", room: "Files", url: "https://example.invalid/unrelated", snippet: "A receipt." };
  const unsafe = { ...good, url: "javascript:alert(1)" };
  assert.deepEqual(visibleChatSources("Read the [Sample budget](https://example.invalid/budget).", [good, other, unsafe, good]), [good]);
  assert.deepEqual(visibleChatSources("Nothing matching was found.", [good, other]), []);
});

test("model scheduling and retry status is visible even while the harness says thinking",()=>{
  assert.equal(chatProgress({status:"Thinking…",note:"Waiting in the firm model queue…"}),"Waiting in the firm model queue…");
  assert.equal(chatProgress({status:"Thinking…",note:"Waiting for available model capacity…"}),"Waiting for available model capacity…");
  assert.equal(chatProgress({status:"Reading a source",note:"Thinking…"}),"Reading a source");
  assert.equal(elapsedChatProgress("Reading a source",1000,9000),"Reading a source");
  assert.equal(elapsedChatProgress("Waiting in the firm model queue…",1000,66000),"Waiting in the firm model queue… · 1:05");
});
