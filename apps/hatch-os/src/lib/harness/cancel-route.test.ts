import test from "node:test";
import assert from "node:assert/strict";
import {register} from "node:module";
import {mkdtempSync,rmSync} from "node:fs";
import os from "node:os";
import path from "node:path";
register("./alias-loader.mjs",import.meta.url);
const {POST}=await import("../../app/api/chat/cancel/route.ts");
const {sealLegacyTurn}=await import("../legacy-turn-state.ts");
const {signSessionToken}=await import("../session-auth.ts");

test("Stop cancels the exact signed model job, persists the terminal reply, and does not poll a replay",async(t)=>{
  const vars=["HATCH_VAULT_KEY","HATCH_BETA_DIR","BLOB_READ_WRITE_TOKEN","HATCH_LLM_BASE_URL","HATCH_LLM_API_KEY","HATCH_LLM_MODEL"] as const;
  const old=vars.map(k=>[k,process.env[k]] as const);
  const folder=mkdtempSync(path.join(os.tmpdir(),"hatch-stop-fixture-"));
  try{
    process.env.HATCH_VAULT_KEY="fixture-vault-secret";
    process.env.HATCH_BETA_DIR=folder;delete process.env.BLOB_READ_WRITE_TOKEN;
    process.env.HATCH_LLM_BASE_URL="https://api.runpod.ai/v2/fixture-endpoint/openai/v1";
    process.env.HATCH_LLM_API_KEY="fixture-model-key";
    process.env.HATCH_LLM_MODEL="fixture-model";
    const {createThreadScoped,getThreadScoped}=await import("../thread-store.ts");
    const {advanceLiveTurn}=await import("../chat-live.ts");
    const scope="fixture-account";
    const token=signSessionToken({scope,role:"Associate",label:"Fixture",departments:["north-desk"],enterprise:false,homeDepartment:"north-desk"});
    const thread=await createThreadScoped(scope,"north-desk","Fixture");
    const state=sealLegacyTurn({version:1 as const,testerCode:scope,threadId:thread.id,messageId:"fixture-reply",job:{id:"fixture-job",endpointId:"fixture-endpoint",lane:"ask" as const},query:"fixture",agentId:"general",actor:"Fixture",workspaceId:"north-desk",accessibleDepartments:["north-desk"],enterprise:false,defaultDepartmentId:"north-desk",lane:"ask" as const,llmMessages:[],visible:"",tools:[],sources:[],turnsLeft:1});
    const mock=t.mock.method(globalThis,"fetch",async(input:string,init:RequestInit)=>{
      assert.equal(input,"https://api.runpod.ai/v2/fixture-endpoint/cancel/fixture-job");
      assert.equal(init.method,"POST");
      return Response.json({status:"CANCELLED"});
    });
    const make=(candidate:unknown)=>new Request("https://fixture.example/api/chat/cancel",{method:"POST",headers:{authorization:`Bearer ${token}`,"content-type":"application/json"},body:JSON.stringify({state:candidate})});
    assert.equal((await POST(make({...state,job:{...state.job,id:"different-job"}}))).status,403);
    assert.equal(mock.mock.callCount(),0);
    const response=await POST(make(state));const result=await response.json();
    assert.equal(response.status,200);
    assert.equal(result.cancelled,true);
    assert.equal(result.text,"Stopped.");
    const saved=await getThreadScoped(scope,thread.id);
    assert.equal(saved?.messages.find(m=>m.id===state.messageId)?.text,"Stopped.");
    assert.equal((await advanceLiveTurn(state)).text,"Stopped.");
    assert.equal(mock.mock.callCount(),1);
  }finally{
    for(const [k,v] of old){if(v===undefined)delete process.env[k];else process.env[k]=v;}
    rmSync(folder,{recursive:true,force:true});
  }
});

test("v2 Harness Stop is scoped to its exact model job and a resumed poll returns the stopped reply",async(t)=>{
  const vars=["HATCH_VAULT_KEY","HATCH_BETA_DIR","BLOB_READ_WRITE_TOKEN","HATCH_LLM_BASE_URL","HATCH_LLM_API_KEY","HATCH_LLM_MODEL"] as const;
  const old=vars.map(k=>[k,process.env[k]] as const);
  const folder=mkdtempSync(path.join(os.tmpdir(),"hatch-v2-stop-fixture-"));
  try{
    process.env.HATCH_VAULT_KEY="fixture-vault-secret";process.env.HATCH_BETA_DIR=folder;delete process.env.BLOB_READ_WRITE_TOKEN;
    process.env.HATCH_LLM_BASE_URL="https://api.runpod.ai/v2/fixture-endpoint/openai/v1";process.env.HATCH_LLM_API_KEY="fixture-model-key";process.env.HATCH_LLM_MODEL="fixture-model";
    const {createThreadScoped}=await import("../thread-store.ts");
    const {initHarness}=await import("./engine.ts");
    const {advanceHarnessTurn}=await import("./live.ts");
    const {vaultKey}=await import("../vault-crypto.ts");
    const {createHmac}=await import("node:crypto");
    const scope="fixture-account";
    const token=signSessionToken({scope,role:"Associate",label:"Fixture",departments:["north-desk"],enterprise:false,homeDepartment:"north-desk"});
    const thread=await createThreadScoped(scope,"north-desk","Fixture");
    const base={version:2 as const,testerCode:scope,threadId:thread.id,messageId:"fixture-harness-reply",agentId:"general",actor:"Fixture",workspaceId:"north-desk",startedAt:Date.now(),harness:initHarness({query:"fixture",connected:[]}),job:{id:"fixture-harness-job",endpointId:"fixture-endpoint",lane:"ask" as const,purpose:"answer" as const}};
    const state={...base,sig:createHmac("sha256",vaultKey()).update(JSON.stringify(base)).digest("base64url")};
    const mock=t.mock.method(globalThis,"fetch",async(input:string,init:RequestInit)=>{
      assert.equal(input,"https://api.runpod.ai/v2/fixture-endpoint/cancel/fixture-harness-job");assert.equal(init.method,"POST");
      return Response.json({status:"CANCELLED"});
    });
    const response=await POST(new Request("https://fixture.example/api/chat/cancel",{method:"POST",headers:{authorization:`Bearer ${token}`,"content-type":"application/json"},body:JSON.stringify({state})}));
    assert.equal(response.status,200);
    assert.equal((await response.json()).cancelled,true);
    assert.equal((await advanceHarnessTurn(state)).text,"Stopped.");
    assert.equal(mock.mock.callCount(),1);
  }finally{for(const [k,v] of old){if(v===undefined)delete process.env[k];else process.env[k]=v;}rmSync(folder,{recursive:true,force:true});}
});

test("model failure hidden inside a completed job is a clear retryable failure, not an empty successful answer",async(t)=>{
  const vars=["HATCH_VAULT_KEY","HATCH_BETA_DIR","BLOB_READ_WRITE_TOKEN","HATCH_LLM_BASE_URL","HATCH_LLM_API_KEY","HATCH_LLM_MODEL"] as const;
  const old=vars.map(k=>[k,process.env[k]] as const);
  const folder=mkdtempSync(path.join(os.tmpdir(),"hatch-model-failure-fixture-"));
  try{
    process.env.HATCH_VAULT_KEY="fixture-vault-secret";process.env.HATCH_BETA_DIR=folder;delete process.env.BLOB_READ_WRITE_TOKEN;
    process.env.HATCH_LLM_BASE_URL="https://api.runpod.ai/v2/fixture-endpoint/openai/v1";process.env.HATCH_LLM_API_KEY="fixture-model-key";process.env.HATCH_LLM_MODEL="fixture-model";
    const {createThreadScoped}=await import("../thread-store.ts");
    const {initHarness}=await import("./engine.ts");
    const {advanceHarnessTurn}=await import("./live.ts");
    const {vaultKey}=await import("../vault-crypto.ts");
    const {createHmac}=await import("node:crypto");
    const scope="fixture-model-failure";
    const thread=await createThreadScoped(scope,"north-desk","Fixture");
    const base={version:2 as const,testerCode:scope,threadId:thread.id,messageId:"fixture-reply",agentId:"general",actor:"Fixture",workspaceId:"north-desk",startedAt:Date.now(),harness:initHarness({query:"fixture",connected:[]}),job:{id:"fixture-job",endpointId:"fixture-endpoint",lane:"ask" as const,purpose:"answer" as const}};
    const state={...base,sig:createHmac("sha256",vaultKey()).update(JSON.stringify(base)).digest("base64url")};
    const mock=t.mock.method(globalThis,"fetch",async(input:string)=>{
      assert.equal(input,"https://api.runpod.ai/v2/fixture-endpoint/status/fixture-job");
      return Response.json({status:"COMPLETED",output:[{output:{object:"error",message:"Fixture internal provider detail"}}]});
    });
    const result=await advanceHarnessTurn(state);
    assert.equal(result.phase,"done");assert.equal(result.modelOffline,true);
    assert.match(result.text||"",/couldn’t finish this reply/);
    assert.doesNotMatch(result.text||"",/internal provider detail/);
    assert.equal(mock.mock.callCount(),1);
  }finally{for(const [k,v] of old){if(v===undefined)delete process.env[k];else process.env[k]=v;}rmSync(folder,{recursive:true,force:true});}
});
