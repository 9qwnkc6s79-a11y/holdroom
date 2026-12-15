import test from "node:test";
import assert from "node:assert/strict";
import { chatProgress, visibleChatSources, webComposerControls } from "./chat-presentation.ts";

test("server status is shown even if note is absent; legacy and warming notes survive", () => {
  assert.equal(chatProgress({ status: "Reading sample budget" }), "Reading sample budget");
  assert.equal(chatProgress({ status: "Reading sample budget", note: "Thinking…" }), "Reading sample budget");
  assert.equal(chatProgress({ note: "Searching documents" }), "Searching documents");
  assert.equal(chatProgress({ status: "Working", note: "Warming up your firm’s host" }), "Warming up your firm’s host");
  assert.equal(chatProgress({}), "Thinking…");
});

test("web mic steps aside while typing and send remains available for attachments", () => {
  assert.deepEqual(webComposerControls("hello", 0), { showMic: false, showSend: true });
  assert.deepEqual(webComposerControls("", 0), { showMic: true, showSend: false });
  assert.deepEqual(webComposerControls("", 1), { showMic: true, showSend: true });
});

test("only cited, safe, deduplicated sources become web chips", () => {
  const good = { file: "Sample budget", room: "Files", url: "https://example.invalid/budget", snippet: "Sample." };
  const other = { file: "Unrelated furniture receipt", room: "Files", url: "https://example.invalid/unrelated", snippet: "A receipt." };
  const unsafe = { ...good, url: "javascript:alert(1)" };
  assert.deepEqual(visibleChatSources("Read the [Sample budget](https://example.invalid/budget).", [good, other, unsafe, good]), [good]);
  assert.deepEqual(visibleChatSources("Nothing matching was found.", [good, other]), []);
});
