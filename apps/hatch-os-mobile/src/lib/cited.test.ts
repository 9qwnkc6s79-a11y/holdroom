import assert from "node:assert/strict";
import test from "node:test";
import { citedSources } from "./cited.ts";

const sources = [
  { file: "Re: invoice", room: "Email", snippet: "Please pay.", url: "https://mail.google.com/mail/u/0/#all/1" },
  { file: "Visitor_protocol.md", room: "Files", snippet: "Sign in every guest.", url: "https://drive.google.com/file/d/v" },
];

test("an answer that never names a source shows no chips", () => {
  assert.deepEqual(citedSources("Yes. Gmail is connected.", sources), []);
});

test("only the source the reply links is kept", () => {
  const answer = "See [Visitor protocol](https://drive.google.com/file/d/v).";
  const kept = citedSources(answer, sources);
  assert.deepEqual(kept.map((source) => source.file), ["Visitor_protocol.md"]);
});