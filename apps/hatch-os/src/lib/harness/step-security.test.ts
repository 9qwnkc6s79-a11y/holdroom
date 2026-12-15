import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import {mkdtempSync,rmSync} from "node:fs";
import os from "node:os";
import path from "node:path";
register("./alias-loader.mjs",import.meta.url);
const {POST}=await import("../../app/api/chat/step/route.ts");
const {sealLegacyTurn}=await import("../legacy-turn-state.ts");
const {signSessionToken}=await import("../session-auth.ts");

test("step rejects unsigned, edited and cross-scope legacy model continuation before any network call",async(t)=>{
  const prior=process.env.HATCH_VAULT_KEY;
  process.env.HATCH_VAULT_KEY="fixture-vault-secret";
  try{
    const token=signSessionToken({scope:"fixture-account",role:"Associate",label:"Fixture",departments:["north-desk"],enterprise:false,homeDepartment:"north-desk"});
    const state={version:1,testerCode:"fixture-account",threadId:"fixture-thread",job:{id:"fixture-job"}};
    const signed=sealLegacyTurn(state);
    const mock=t.mock.method(globalThis,"fetch",async()=>{throw Error("must not access a model endpoint")});
    for(const invalid of [state,{...signed,job:{id:"changed-job"}},{...signed,testerCode:"other-account"}]){
      const response=await POST(new Request("https://fixture.example/api/chat/step",{method:"POST",headers:{authorization:`Bearer ${token}`,"content-type":"application/json"},body:JSON.stringify({state:invalid})}));
      assert.equal(response.status,403);
    }
    assert.equal(mock.mock.callCount(),0);
  }finally{if(prior===undefined)delete process.env.HATCH_VAULT_KEY;else process.env.HATCH_VAULT_KEY=prior;}
});

test("replaying a completed signed legacy turn returns the saved answer without another model call",async(t)=>{
  const prior={key:process.env.HATCH_VAULT_KEY,beta:process.env.HATCH_BETA_DIR,blob:process.env.BLOB_READ_WRITE_TOKEN};
  const folder=mkdtempSync(path.join(os.tmpdir(),"hatch-replay-fixture-"));
  try{
    process.env.HATCH_VAULT_KEY="fixture-vault-secret";process.env.HATCH_BETA_DIR=folder;delete process.env.BLOB_READ_WRITE_TOKEN;
    const {createThreadScoped,saveThreadScoped}=await import("../thread-store.ts");
    const {appendThreadMessages}=await import("../store.ts");
    const {advanceLiveTurn}=await import("../chat-live.ts");
    const thread=await createThreadScoped("fixture-account","north-desk","Fixture");
    await saveThreadScoped("fixture-account",appendThreadMessages(thread.id,[{id:"fixture-reply",role:"assistant",text:"Previously completed answer",done:true,sources:[]}]));
    const state=sealLegacyTurn({version:1 as const,testerCode:"fixture-account",threadId:thread.id,messageId:"fixture-reply",job:{id:"fixture-job",endpointId:"fixture",lane:"ask" as const},query:"fixture",agentId:"general",actor:"Fixture",workspaceId:"north-desk",accessibleDepartments:["north-desk"],enterprise:false,defaultDepartmentId:"north-desk",lane:"ask" as const,llmMessages:[],visible:"",tools:[],sources:[],turnsLeft:1});
    const mock=t.mock.method(globalThis,"fetch",async()=>{throw Error("must not access a model endpoint")});
    const result=await advanceLiveTurn(state);
    assert.equal(result.text,"Previously completed answer");
    assert.equal(mock.mock.callCount(),0);
  }finally{
    for(const [key,value] of [["HATCH_VAULT_KEY",prior.key],["HATCH_BETA_DIR",prior.beta],["BLOB_READ_WRITE_TOKEN",prior.blob]] as const){
      if(value===undefined)delete process.env[key];else process.env[key]=value;
    }
    rmSync(folder,{recursive:true,force:true});
  }
});
