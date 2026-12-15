import test from "node:test";
import assert from "node:assert/strict";
import {registerHooks} from "node:module";
registerHooks({resolve(specifier,context,nextResolve){
  return nextResolve(["./config","./sse"].includes(specifier)?specifier+".ts":specifier,context);
}});
const {pollTurn}=await import("./client.ts");
test("Stop sends the current signed turn to cancellation instead of polling again",async(t)=>{
  const state={version:2 as const,threadId:"fixture-thread",messageId:"fixture-reply",sig:"fixture-signature"};
  const mock=t.mock.method(globalThis,"fetch",async(input:string,init:RequestInit)=>{
    assert.match(input,/\/api\/chat\/cancel$/);
    assert.deepEqual(JSON.parse(String(init.body)),{state});
    return Response.json({phase:"done",text:"Stopped.",cancelled:true});
  });
  const statuses:string[]=[];
  const result=await pollTurn(state,note=>statuses.push(note),()=>true,()=>true);
  assert.equal(result.text,"Stopped.");
  assert.equal(result.cancelled,true);
  assert.ok(statuses.some(note=>/Stopping/.test(note)));
  assert.equal(mock.mock.callCount(),1);
});
