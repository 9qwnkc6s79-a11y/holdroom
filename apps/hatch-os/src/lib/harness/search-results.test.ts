import test from "node:test";
import assert from "node:assert/strict";
import { analyzeIntent, retrievalText } from "./intent.ts";
import { advance, initHarness } from "./engine.ts";
import { combineSearchResults } from "./search-results.ts";

const connected = new Set(["google", "microsoft"]);

test("search query ignores trailing answer-format and privacy instructions", () => {
  const q = "Find the lease renewal in Gmail. Tell me only the effective date and amount. Do not include names or any private details.";
  const intent = analyzeIntent(q,{connected});
  assert.deepEqual(intent.sources,["mail"]);
  assert.equal(intent.explicitProvider,"google");
  assert.ok(intent.terms.includes("lease"));
  assert.ok(intent.terms.includes("renewal"));
  assert.doesNotMatch(intent.queries.join(" "),/effective|amount|private|details|names/);
  assert.equal(retrievalText("Find the lease. I think it came from the property manager."),"Find the lease. I think it came from the property manager.");
});

test("output instructions do not cause calendar or file searches in a named Gmail request", () => {
  const q = "Find the vendor email in Gmail. Don't include any calendar event or file information.";
  const intent=analyzeIntent(q,{connected});
  assert.deepEqual(intent.sources,["mail"]);
  assert.equal(intent.explicitProvider,"google");
  assert.doesNotMatch(intent.terms.join(" "),/calendar|file|information/);
});

test("explicit provider is selected or honestly reported disconnected", async () => {
  const state=initHarness({query:"Find the lease in Gmail.",connected:["microsoft"]});
  assert.equal(state.intent.explicitProvider,"google");
  const result=await advance(state,{tools:{search:async()=>{throw Error("must not search Outlook")},read:async()=>{throw Error("no read")}},runNamed:async()=>{throw Error("no model")}});
  assert.equal(result.kind,"done");
  if(result.kind==="done") assert.match(result.text,/Google is not connected/);
  assert.equal(analyzeIntent("Find the lease in OneDrive.",{connected}).explicitProvider,"microsoft");
  assert.equal(analyzeIntent("Compare the lease in Gmail and Google Drive.",{connected}).explicitProvider,undefined);
});

test("combined search preserves incomplete and failed account information", () => {
  assert.deepEqual(combineSearchResults([{ok:true,hits:[],note:"One account was unavailable"}]),{ok:true,hits:[],note:"One account was unavailable"});
  const result=combineSearchResults([{ok:false,hits:[],needsReconnect:true},{ok:true,hits:[{title:"fixture result"}]}]);
  assert.equal(result.ok,true);
  assert.equal(result.hits.length,1);
  assert.match(result.note||"",/reconnected/);
  assert.equal(combineSearchResults([{ok:false,hits:[],timedOut:true}]).ok,false);
});

test("calendar date constraint is retained even in a trailing answer-format instruction", () => {
  const intent=analyzeIntent("Check my Google Calendar. Tell me only how many events tomorrow.",{connected,todayIso:"2026-12-15"});
  assert.equal(intent.calendarCount,true);
  assert.deepEqual(intent.dateRange,{from:"2026-12-16",to:"2026-12-16"});
});

test("an explicitly named calendar is not silently swapped for another provider", async () => {
  const intent=analyzeIntent("How many events are on my Outlook Calendar tomorrow?",{connected,todayIso:"2026-12-15"});
  assert.equal(intent.explicitProvider,"microsoft");
  assert.equal(intent.calendarCount,true);
  const state=initHarness({query:"How many events are on my Google Calendar tomorrow?",connected:["microsoft"],todayIso:"2026-12-15"});
  const result=await advance(state,{tools:{search:async()=>{throw Error("must not search Outlook")},read:async()=>{throw Error("no read")}},runNamed:async()=>{throw Error("no model")}});
  assert.equal(result.kind,"done");
  if(result.kind==="done") assert.match(result.text,/Google is not connected/);
});

test("a saved reference from a different provider cannot be opened during a scoped lookup", async () => {
  const {liveTools}=await import("./live-sources.ts");
  const tools=liveTools("fictional-test-scope",{kinds:new Set(["google"])});
  for (const [source,ref] of [["mail","o:example"],["files","od:example"]] as const) {
    const result=await tools.read(source,ref);
    assert.equal(result.ok,false);
    assert.match(result.error||"",/not in the requested/);
  }
});

test("Search is a command rather than a term, and the exact topic phrase gets a fallback", () => {
  const intent=analyzeIntent("Search Gmail for emails about the lease renewal payment date. Tell me just the amount.",{connected});
  assert.doesNotMatch(intent.terms.join(" "),/\\bsearch\\b/);
  assert.ok(intent.queries.includes('"lease renewal"'));
});

test("a related mail thread is not converted into a false deterministic no-email claim",async()=>{
  const {noEmailAnswer}=await import("./engine.ts");
  const state=initHarness({query:"Did anyone email in Gmail about the lease renewal payment date?",connected:["google"]});
  state.searched=["mail: lease renewal"];
  state.evidence=[{id:"1",source:"mail",title:"Lease renewal",text:"We discussed the new agreement. No payment date was stated.",score:0.9}];
  assert.equal(noEmailAnswer(state),undefined);
});
