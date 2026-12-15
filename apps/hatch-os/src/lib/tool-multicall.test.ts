import assert from "node:assert/strict";
import test from "node:test";
import { parseRunpodChatOutput } from "./runpod-jobs.ts";
import { parseToolCalls } from "./tool-parse.ts";

test("two text calculator calls with different expressions both survive the worker parser", () => {
  const block = (expression: string, label: string) => `<tool_call>${JSON.stringify({ name: "calculate", arguments: { expression, label } })}</tool_call>`;
  const content = block("4800/(120-45)", "Break-even") + "\n" + block("50*(120-45)-4800", "Profit or loss");
  const result = parseRunpodChatOutput({ choices: [{ message: { content } }] });
  assert.deepEqual(result.toolCalls.map(call => call.arguments.expression), ["4800/(120-45)", "50*(120-45)-4800"]);
});

test("structured and text calls dedupe exact duplicates but preserve different same-name queries", () => {
  const native = { function: { name: "email_search", arguments: JSON.stringify({ query: "sample quote", scope: "read" }) } };
  const body = [
    '<tool_call>{"name":"email_search","arguments":{"scope":"read","query":"sample quote"}}</tool_call>',
    '<tool_call>{"name":"email_search","arguments":{"query":"sample receipt","scope":"read"}}</tool_call>',
  ].join("\n");
  const result = parseRunpodChatOutput({ choices: [{ message: { content: body, tool_calls: [native] } }] });
  assert.deepEqual(result.toolCalls.map(call => call.arguments.query), ["sample quote", "sample receipt"]);
});

test("a distinct legacy trailer call is retained beside an equivalent-name text block", () => {
  const result = parseToolCalls('<tool_call>{"name":"calculate","arguments":{"expression":"4+6"}}</tool_call>\nTOOL {"name":"calculate","arguments":{"expression":"8/2"}}');
  assert.deepEqual(result.map(call => call.arguments.expression), ["4+6", "8/2"]);
});
