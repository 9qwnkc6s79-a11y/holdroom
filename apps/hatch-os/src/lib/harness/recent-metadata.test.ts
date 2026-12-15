import test from "node:test";
import assert from "node:assert/strict";
import { detectRecentMetadata, lookupRecentMetadata } from "./recent-metadata.ts";
import { initHarness, advance } from "./engine.ts";

const gmail = "Find my latest received email in Gmail today. Tell me only its received date and time. Do not include the sender, subject, body, or any other private details. If you cannot read Gmail, say so.";
const drive = "Find my most recently modified file in Google Drive. Tell me only its modification date and time. Do not include file name, contents or any other private details. If you cannot reach Drive, say so.";
const mockAccess = { accounts: [{accessToken:"fixture-only"}], errors: [] };
const timestamp = Date.parse("2026-12-15T17:03:00Z");

test("recency metadata requests target exactly one provider without a general search or model", async () => {
  for (const [query, provider] of [[gmail, "gmail"], [drive, "drive"]] as const) {
    const state = initHarness({ query, connected: ["google"], todayIso: "2026-12-15" });
    assert.equal(state.intent.recentMetadata?.provider, provider);
    const result = await advance(state, {
      tools: { recentMetadata: async req => { assert.equal(req.provider, provider); return {ok:true,timestamp}; },
        search: async () => { throw new Error("no topic search"); },
        read: async () => { throw new Error("no content read"); } },
      runNamed: async () => { throw new Error("no model calls"); },
    });
    assert.equal(result.kind, "done");
    if(result.kind === "done") assert.match(result.text, /Dec 15, 2026/);
    assert.equal(state.modelTurns, 0);
    assert.equal(state.evidence.length, 0);
  }
});

test("topical or sender-filtered requests never use global latest metadata", () => {
  assert.equal(detectRecentMetadata("Find my latest email from a vendor in Gmail today. Tell me only its received date and time."), undefined);
  assert.equal(detectRecentMetadata("Find my latest email in Gmail and summarize the content."), undefined);
  assert.equal(detectRecentMetadata("Find my most recently modified file named report in Google Drive. Tell me just the modification date."), undefined);
  assert.equal(detectRecentMetadata("Find my latest email in Gmail. Tell me only its received date and time, and the subject."), undefined);
  assert.equal(detectRecentMetadata("Find my most recently modified file in Google Drive yesterday. Tell me only the date."), undefined);
});

test("real adapter asks Gmail only for the message ID and internal timestamp", async () => {
  const calls: URL[] = [];
  const request: typeof fetch = async (input) => {
    const url = new URL(String(input)); calls.push(url);
    if (url.pathname.endsWith("/messages")) return Response.json({messages:[{id:"fictional-message"}]});
    return Response.json({internalDate:String(timestamp)});
  };
  const result = await lookupRecentMetadata(detectRecentMetadata(gmail)!, mockAccess, request);
  assert.deepEqual(result, {ok:true,timestamp});
  assert.equal(calls.length, 2);
  assert.equal(calls[0].searchParams.get("fields"), "messages(id),nextPageToken");
  assert.equal(calls[1].searchParams.get("fields"), "internalDate");
  assert.equal(calls[1].searchParams.get("format"), "metadata");
});

test("Drive requests one latest non-folder, only modifiedTime", async () => {
  const result = await lookupRecentMetadata(detectRecentMetadata(drive)!, mockAccess, async (input) => {
    const url = new URL(String(input));
    assert.equal(url.searchParams.get("fields"), "files(modifiedTime),nextPageToken,incompleteSearch");
    assert.equal(url.searchParams.get("orderBy"), "modifiedTime desc");
    assert.match(url.searchParams.get("q")!, /trashed = false.*folder/);
    return Response.json({files:[{modifiedTime:new Date(timestamp).toISOString()}]});
  });
  assert.deepEqual(result, {ok:true,timestamp});
});

test("partial or rejected account access never produces a false latest timestamp", async () => {
  assert.deepEqual(await lookupRecentMetadata(detectRecentMetadata(gmail)!, {accounts:mockAccess.accounts, errors:[{reason:"expired",needsReconnect:true}]}, async () => { throw new Error("must not claim complete"); }), {ok:false,needsReconnect:true,timedOut:false});
  assert.deepEqual(await lookupRecentMetadata(detectRecentMetadata(drive)!, mockAccess, async () => new Response("",{status:401})), {ok:false,needsReconnect:true});
  assert.deepEqual(await lookupRecentMetadata(detectRecentMetadata(drive)!, mockAccess, async () => Response.json({files:[],nextPageToken:"more"})), {ok:false});
});

test("a successful but older Gmail result cannot be reported as received today", async () => {
  const state = initHarness({ query: gmail, connected: ["google"], todayIso: "2026-12-15" });
  const result = await advance(state, { tools: { recentMetadata: async () => ({ok:true,timestamp:Date.parse("2026-12-14T17:00Z")}), search: async () => {throw Error("no search")}, read: async () => {throw Error("no content")} }, runNamed: async () => {throw Error("no model")} });
  assert.equal(result.kind,"done");
  if(result.kind === "done") assert.match(result.text,/No received email was found today/);
});

test("a named Gmail or Drive request does not silently search unrelated services", () => {
  const mail = initHarness({query:"Find the latest invoice in Gmail.",connected:["google"]});
  assert.deepEqual(mail.intent.sources, ["mail"]);
  const file = initHarness({query:"Find the design guide in Google Drive.",connected:["google"]});
  assert.deepEqual(file.intent.sources, ["files"]);
  const both = initHarness({query:"Compare the invoice in Gmail and the contract in Google Drive.",connected:["google"]});
  assert.ok(both.intent.sources.includes("mail"));
  assert.ok(both.intent.sources.includes("files"));
});
