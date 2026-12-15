import test from "node:test";
import assert from "node:assert/strict";
import {cancelRunpodChat} from "./runpod-jobs.ts";
import type {LlmEndpoint} from "./llm.ts";
const endpoint:LlmEndpoint={kind:"remote",rawBase:"https://api.runpod.ai/v2/fixture/openai/v1",openaiRoot:"",nativeRoot:"",model:"fixture",apiKey:"fixture",host:"api.runpod.ai",provider:"runpod",label:"Fixture",lane:"ask"};
test("nonterminal or unsuccessful cancel responses never claim the GPU stopped",async(t)=>{
  const mock=t.mock.method(globalThis,"fetch",async()=>Response.json({status:"IN_QUEUE"}));
  assert.deepEqual(await cancelRunpodChat(endpoint,"fixture-job"),{confirmed:false,status:"IN_QUEUE"});
  mock.mock.mockImplementation(async()=>new Response("",{status:500}));
  assert.equal((await cancelRunpodChat(endpoint,"fixture-job")).confirmed,false);
});
