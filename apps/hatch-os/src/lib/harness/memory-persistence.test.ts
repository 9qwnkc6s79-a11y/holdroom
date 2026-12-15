import test from "node:test";
import {register} from "node:module";
register("./alias-loader.mjs",import.meta.url);
import assert from "node:assert/strict";
import {mkdtempSync,rmSync,readFileSync,writeFileSync} from "node:fs";
import os from "node:os";
import path from "node:path";
import {loadMemoryVersion,loadMemory,saveMemory,rememberFact,forgetFact,MemoryConflictError} from "./memory-store.ts";
import {memoryRecallRequest,renderMemoryRecall,emptyMemory} from "./memory.ts";
import {scopeKey} from "../connectors.ts";

test("parallel explicit facts survive, remain encrypted and scoped, and can be removed individually",async()=>{
  const old={beta:process.env.HATCH_BETA_DIR,key:process.env.HATCH_VAULT_KEY,blob:process.env.BLOB_READ_WRITE_TOKEN};
  const folder=mkdtempSync(path.join(os.tmpdir(),"hatch-memory-fixture-"));
  try{
    process.env.HATCH_BETA_DIR=folder;process.env.HATCH_VAULT_KEY="fixture-memory-key";delete process.env.BLOB_READ_WRITE_TOKEN;
    const scope="memory-fixture";
    await Promise.all([rememberFact(scope,"The fictional project is called Juniper."),rememberFact(scope,"The fictional deadline is March 9.")]);
    const {memory,revision}=await loadMemoryVersion(scope);
    assert.ok(revision);
    assert.equal(memory.facts.length,2);
    assert.equal((await loadMemory("other-fixture")).facts.length,0);
    const file=path.join(folder,"memory",scopeKey(scope),"memory.json");
    const encrypted=readFileSync(file,"utf8");
    assert.doesNotMatch(encrypted,/Juniper|March 9/);
    const forgotten=await forgetFact(scope,memory.facts[0]);
    assert.equal(forgotten.facts.length,1);
    await assert.rejects(()=>saveMemory(scope,emptyMemory(),revision),MemoryConflictError);
    const corrupt=JSON.stringify({id:"memory",secret:{iv:"bad",tag:"bad",ciphertext:"bad"}});
    writeFileSync(file,corrupt);
    await assert.rejects(()=>rememberFact(scope,"New fictional fact"));
    await assert.rejects(()=>loadMemoryVersion(scope));
    assert.equal(readFileSync(file,"utf8"),corrupt);
  }finally{
    for(const [k,v] of [["HATCH_BETA_DIR",old.beta],["HATCH_VAULT_KEY",old.key],["BLOB_READ_WRITE_TOKEN",old.blob]] as const){if(v===undefined)delete process.env[k];else process.env[k]=v;}
    rmSync(folder,{recursive:true,force:true});
  }
});

test("direct memory recall returns relevant saved facts and does not invent or display unrelated facts",()=>{
  assert.equal(memoryRecallRequest("What do you remember about Juniper?"),"Juniper");
  assert.equal(memoryRecallRequest("What have you saved in memory?"),"");
  assert.equal(memoryRecallRequest("What did we discuss in the previous chat?"),null);
  const memory={...emptyMemory(),facts:[{text:"Juniper is the fictional project.",at:"2026-01-01"},{text:"Unrelated note about bicycles.",at:"2026-01-02"}]};
  const answer=renderMemoryRecall(memory,"Juniper");
  assert.match(answer,/Juniper/);assert.doesNotMatch(answer,/bicycles/);
  assert.match(renderMemoryRecall(memory,"unknown subject"),/don't have a saved note/);
});

test("real harness recalls saved notes across turns and reports a failed memory save honestly",async()=>{
  const old={beta:process.env.HATCH_BETA_DIR,data:process.env.HATCH_DATA_DIR,key:process.env.HATCH_VAULT_KEY,blob:process.env.BLOB_READ_WRITE_TOKEN,replay:process.env.HATCH_ROUTE_REPLAY};
  const folder=mkdtempSync(path.join(os.tmpdir(),"hatch-memory-turn-fixture-"));
  try{
    process.env.HATCH_BETA_DIR=folder;process.env.HATCH_DATA_DIR=path.join(folder,"store");process.env.HATCH_VAULT_KEY="fixture-memory-key";delete process.env.BLOB_READ_WRITE_TOKEN;delete process.env.HATCH_ROUTE_REPLAY;
    const scope="memory-fixture-live";
    await rememberFact(scope,"The fictional project is Juniper.");
    const {startHarnessTurn}=await import("./live.ts");
    const recall=await startHarnessTurn({query:"What do you remember about Juniper?",testerCode:scope,agentId:"general"});
    assert.equal(recall.phase,"done");
    assert.match(recall.text||"",/The fictional project is Juniper/);
    const isolated=await startHarnessTurn({query:"What do you remember about Juniper?",testerCode:"other-fixture-scope",agentId:"general"});
    assert.equal(isolated.phase,"done");
    assert.match(isolated.text||"",/don't have a saved note/);
    assert.doesNotMatch(isolated.text||"",/fictional project is Juniper/);
    const file=path.join(folder,"memory",scopeKey(scope),"memory.json");
    const corrupt=JSON.stringify({id:"memory",secret:{iv:"bad",tag:"bad",ciphertext:"bad"}});
    writeFileSync(file,corrupt);
    const result=await startHarnessTurn({query:"Remember that the fictional project is Juniper",testerCode:scope,agentId:"general"});
    assert.equal(result.phase,"done");
    assert.match(result.text||"",/couldn't confirm that was saved/);
    assert.equal(readFileSync(file,"utf8"),corrupt);
  }finally{
    for(const [k,v] of [["HATCH_BETA_DIR",old.beta],["HATCH_DATA_DIR",old.data],["HATCH_VAULT_KEY",old.key],["BLOB_READ_WRITE_TOKEN",old.blob],["HATCH_ROUTE_REPLAY",old.replay]] as const){if(v===undefined)delete process.env[k];else process.env[k]=v;}
    rmSync(folder,{recursive:true,force:true});
  }
});
