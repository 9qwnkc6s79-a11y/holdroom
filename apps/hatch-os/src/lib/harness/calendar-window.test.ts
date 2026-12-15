import assert from "node:assert/strict";
import test from "node:test";
import {calendarWindow,localCalendarTimestamp,calendarHitInRange} from "./calendar-window.ts";
import {advance,initHarness} from "./engine.ts";

test("calendar bounds observe the user's actual offset through summer, winter and DST changes",()=>{
  const day=(d:string)=>calendarWindow({from:d,to:d},"America/Chicago");
  assert.deepEqual(day("2026-07-01"),{start:"2026-07-01T05:00:00.000Z",end:"2026-07-02T05:00:00.000Z"});
  assert.deepEqual(day("2026-12-15"),{start:"2026-12-15T06:00:00.000Z",end:"2026-12-16T06:00:00.000Z"});
  assert.deepEqual(day("2026-03-08"),{start:"2026-03-08T06:00:00.000Z",end:"2026-03-09T05:00:00.000Z"});
  assert.deepEqual(day("2026-11-01"),{start:"2026-11-01T05:00:00.000Z",end:"2026-11-02T06:00:00.000Z"});
});
test("timed event dates are normalized before local-day filtering",()=>{
  assert.equal(localCalendarTimestamp("2026-07-01T05:15:00Z","America/Chicago"),"2026-07-01T00:15:00");
  assert.equal(localCalendarTimestamp("2026-07-02T03:15:00Z","America/Chicago"),"2026-07-01T22:15:00");
  assert.equal(localCalendarTimestamp("2026-07-01","America/Chicago"),"2026-07-01");
});
test("events crossing midnight or multi-day events are included only when they overlap",()=>{
  const range={from:"2026-07-01",to:"2026-07-01"};
  assert.equal(calendarHitInRange("2026-06-30T23:00:00","2026-07-01T00:30:00",range),true);
  assert.equal(calendarHitInRange("2026-06-30T23:00:00","2026-07-01T00:00:00",range),false);
  assert.equal(calendarHitInRange("2026-06-30","2026-07-02",range),true);
  assert.equal(calendarHitInRange("2026-06-30","2026-07-01",range),false);
});
test("calendar count includes an overlapping event without inference",async()=>{
  const state=initHarness({query:"How many events are on my Google Calendar tomorrow?",connected:["google"],todayIso:"2026-06-30"});
  const result=await advance(state,{tools:{search:async()=>({ok:true,hits:[{title:"Fixture",date:"2026-06-30T23:00:00",endDate:"2026-07-01T00:15:00",body:"Fixture"}]}),read:async()=>{throw Error("no content")}},runNamed:async()=>{throw Error("no model")}});
  assert.equal(result.kind,"done");if(result.kind==="done")assert.match(result.text,/1 event/);
});

test("live Google Calendar adapter requests summer UTC bounds and returns a local midnight event",async(t)=>{
  const {mkdtempSync,rmSync}=await import("node:fs");const os=await import("node:os");const path=await import("node:path");
  const prev={beta:process.env.HATCH_BETA_DIR,key:process.env.HATCH_VAULT_KEY,blob:process.env.BLOB_READ_WRITE_TOKEN,tz:process.env.HATCH_TIME_ZONE};
  const folder=mkdtempSync(path.join(os.tmpdir(),"hatch-calendar-fixture-"));
  try{
    process.env.HATCH_BETA_DIR=folder;process.env.HATCH_VAULT_KEY="fixture-vault-secret";process.env.HATCH_TIME_ZONE="America/Chicago";delete process.env.BLOB_READ_WRITE_TOKEN;
    const {saveOAuthAccount}=await import("../connectors.ts");const {liveTools}=await import("./live-sources.ts");
    await saveOAuthAccount("fixture-scope","google","fixture@example.test",{accessToken:"fixture-token",email:"fixture@example.test",expiresAt:Date.now()+3_600_000});
    const mock=t.mock.method(globalThis,"fetch",async(input:string)=>{
      const url=new URL(input);
      assert.equal(url.hostname,"www.googleapis.com");
      assert.equal(url.searchParams.get("timeMin"),"2026-07-01T05:00:00.000Z");
      assert.equal(url.searchParams.get("timeMax"),"2026-07-02T05:00:00.000Z");
      return Response.json({items:[{id:"fixture-event",summary:"Fixture event",start:{dateTime:"2026-07-01T05:15:00Z"},end:{dateTime:"2026-07-01T05:30:00Z"}}]});
    });
    const tools=liveTools("fixture-scope",{kinds:new Set(["google"]),dateRange:{from:"2026-07-01",to:"2026-07-01"}});
    const result=await tools.search("calendar","",{});
    assert.equal(result.ok,true);
    assert.equal(result.hits[0]?.date,"2026-07-01T00:15:00");
    assert.equal(mock.mock.callCount(),1);
  }finally{
    for(const [key,value] of [["HATCH_BETA_DIR",prev.beta],["HATCH_VAULT_KEY",prev.key],["BLOB_READ_WRITE_TOKEN",prev.blob],["HATCH_TIME_ZONE",prev.tz]] as const){if(value===undefined)delete process.env[key];else process.env[key]=value;}
    rmSync(folder,{recursive:true,force:true});
  }
});
