import test from "node:test";
import assert from "node:assert/strict";
import { googleMailRef, googleDriveRef, parseGoogleRef, selectGoogleAccount, resolveGmailThreadId } from "./google-account-ref.ts";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const a={id:"fixture-account-a",email:"a@example.test"};
const b={id:"fixture-account-b",email:"b@example.test"};

test("stable mail and Drive references survive reordered and missing other accounts",()=>{
  const mail=googleMailRef(a,"mail-id");
  const file=googleDriveRef(a,"file-id","text/plain");
  assert.match(mail,/^g@[a-f0-9]{20}:mail-id$/);
  assert.equal(parseGoogleRef(file)?.mime,"text/plain");
  assert.equal(selectGoogleAccount([b,a],{ref:mail}),a);
  assert.equal(selectGoogleAccount([a],{ref:file,allAccountsAvailable:false}),a);
  assert.equal(selectGoogleAccount([b],{ref:mail}),undefined);
  assert.equal(selectGoogleAccount([a,b],{ref:mail,accountEmail:b.email}),undefined);
  assert.equal(selectGoogleAccount([b],{accountEmail:a.email}),undefined);
});

test("legacy references fail closed when position is ambiguous",()=>{
  assert.equal(selectGoogleAccount([a],{ref:"g0:legacy"}),a);
  assert.equal(selectGoogleAccount([b],{ref:"g1:legacy"}),undefined);
  assert.equal(selectGoogleAccount([b,a],{ref:"g0:legacy"}),undefined);
  assert.equal(selectGoogleAccount([a],{ref:"g0:legacy",allAccountsAvailable:false}),undefined);
  assert.equal(selectGoogleAccount([b,a],{ref:"g0:legacy",accountEmail:a.email}),a);
  assert.equal(selectGoogleAccount([a],{ref:"invalid"}),undefined);
});

test("a Gmail draft cannot silently change or drop the selected thread",()=>{
  const ref=googleMailRef(a,"thread-a");
  assert.deepEqual(resolveGmailThreadId(undefined,ref),{ok:true,threadId:"thread-a"});
  assert.deepEqual(resolveGmailThreadId("thread-a",ref),{ok:true,threadId:"thread-a"});
  assert.deepEqual(resolveGmailThreadId("thread-b",ref),{ok:false});
  assert.deepEqual(resolveGmailThreadId(undefined,"o:outlook-thread"),{ok:false});
  assert.deepEqual(resolveGmailThreadId(undefined,googleDriveRef(a,"file")), {ok:false});
});

test("lost identity or ambiguous old reference never reaches any email write endpoint",async()=>{
  const prev={beta:process.env.HATCH_BETA_DIR,key:process.env.HATCH_VAULT_KEY,blob:process.env.BLOB_READ_WRITE_TOKEN,fetch:globalThis.fetch};
  const folder=mkdtempSync(path.join(os.tmpdir(),"hatch-account-fixture-"));
  try {
    process.env.HATCH_BETA_DIR=folder;
    process.env.HATCH_VAULT_KEY="fixture-vault-key-only-for-unit-test";
    delete process.env.BLOB_READ_WRITE_TOKEN;
    const {saveOAuthAccount,sendGmailMessage,saveGmailDraft}=await import("./connectors.ts");
    await saveOAuthAccount("fixture-scope","google","a@example.test",{accessToken:"fixture-a",email:"a@example.test",expiresAt:Date.now()+3_600_000});
    await saveOAuthAccount("fixture-scope","google","b@example.test",{accessToken:"fixture-b",email:"b@example.test",expiresAt:Date.now()+3_600_000});
    globalThis.fetch=async()=>{throw Error("unexpected network request")};
    const missing=await sendGmailMessage("fixture-scope",{to:"recipient@example.test",subject:"fixture",body:"fixture",accountEmail:"absent@example.test"});
    assert.equal(missing.ok,false);
    const ambiguous=await saveGmailDraft("fixture-scope",{to:"recipient@example.test",subject:"fixture",body:"fixture",threadRef:"g0:old"});
    assert.equal(ambiguous.ok,false);
    const unboundThread=await sendGmailMessage("fixture-scope",{to:"recipient@example.test",subject:"fixture",body:"fixture",gmailThreadId:"thread-without-account"});
    assert.equal(unboundThread.ok,false);
  }finally{
    globalThis.fetch=prev.fetch;
    for (const [key,value] of [["HATCH_BETA_DIR",prev.beta],["HATCH_VAULT_KEY",prev.key],["BLOB_READ_WRITE_TOKEN",prev.blob]] as const) {
      if(value===undefined)delete process.env[key];else process.env[key]=value;
    }
    rmSync(folder,{recursive:true,force:true});
  }
});

test("a repeat OAuth grant preserves only the same account's adequate refresh grant",async()=>{
  const {preserveOAuthRefresh}=await import("./connectors.ts");
  const incoming={email:"a@example.test",accessToken:"fixture-new",scope:"read"};
  const old={email:"A@example.test",refreshToken:"fixture-refresh",scope:"read compose"};
  assert.equal(preserveOAuthRefresh(incoming,old).refreshToken,"fixture-refresh");
  assert.equal(preserveOAuthRefresh({...incoming,scope:"read write"},old).refreshToken,undefined);
  assert.equal(preserveOAuthRefresh({...incoming,email:"b@example.test"},old).refreshToken,undefined);
  assert.equal(preserveOAuthRefresh({...incoming,refreshToken:"fixture-replacement"},old).refreshToken,"fixture-replacement");
});

test("a repeat sign-in without a new refresh token keeps a real refresh path for the same account",async()=>{
  const prev={beta:process.env.HATCH_BETA_DIR,key:process.env.HATCH_VAULT_KEY,blob:process.env.BLOB_READ_WRITE_TOKEN,fetch:globalThis.fetch};
  const folder=mkdtempSync(path.join(os.tmpdir(),"hatch-refresh-fixture-"));
  try {
    process.env.HATCH_BETA_DIR=folder;
    process.env.HATCH_VAULT_KEY="fixture-vault-key-only-for-unit-test";
    delete process.env.BLOB_READ_WRITE_TOKEN;
    const {saveOAuthAccount,refreshAccessStatus}=await import("./connectors.ts");
    const label="a@example.test";
    await saveOAuthAccount("fixture-scope","google",label,{accessToken:"fixture-initial",refreshToken:"fixture-refresh",email:label,scope:"read",expiresAt:Date.now()+3_600_000});
    await saveOAuthAccount("fixture-scope","google",label,{accessToken:"fixture-repeat",email:label,scope:"read",expiresAt:Date.now()-1000});
    let refreshCalls=0;
    globalThis.fetch=async (input,init)=>{
      assert.equal(String(input),"https://oauth2.googleapis.com/token");
      assert.ok(init?.body instanceof URLSearchParams);
      assert.equal(init.body.get("refresh_token"),"fixture-refresh");
      refreshCalls++;
      return Response.json({access_token:"fixture-refreshed",expires_in:3600});
    };
    const result=await refreshAccessStatus("fixture-scope","google");
    assert.equal(refreshCalls,1);
    assert.equal(result.accounts.length,1);
    assert.equal(result.errors.length,0);
  }finally{
    globalThis.fetch=prev.fetch;
    for (const [key,value] of [["HATCH_BETA_DIR",prev.beta],["HATCH_VAULT_KEY",prev.key],["BLOB_READ_WRITE_TOKEN",prev.blob]] as const) {
      if(value===undefined)delete process.env[key];else process.env[key]=value;
    }
    rmSync(folder,{recursive:true,force:true});
  }
});

test("live Gmail search references still read the right account after another account disconnects",async()=>{
  const prev={beta:process.env.HATCH_BETA_DIR,key:process.env.HATCH_VAULT_KEY,blob:process.env.BLOB_READ_WRITE_TOKEN,fetch:globalThis.fetch};
  const folder=mkdtempSync(path.join(os.tmpdir(),"hatch-read-fixture-"));
  try{
    process.env.HATCH_BETA_DIR=folder;
    process.env.HATCH_VAULT_KEY="fixture-vault-key-only-for-unit-test";
    delete process.env.BLOB_READ_WRITE_TOKEN;
    const {saveOAuthAccount,disconnectConnector,accountId}=await import("./connectors.ts");
    const {liveTools}=await import("./harness/live-sources.ts");
    for(const [email,token] of [["a@example.test","fixture-a"],["b@example.test","fixture-b"]]){
      await saveOAuthAccount("fixture-scope","google",email,{accessToken:token,email,expiresAt:Date.now()+3_600_000});
    }
    let reading=false;
    let reads=0;
    globalThis.fetch=async(input,init)=>{
      const url=new URL(String(input));
      const auth=new Headers(init?.headers).get("Authorization");
      if(url.pathname.endsWith("/threads"))return Response.json({threads:[{id:auth==="Bearer fixture-a"?"fixture-thread-a":"fixture-thread-b"}]});
      if(reading){assert.equal(auth,"Bearer fixture-b");assert.match(url.pathname,/fixture-thread-b$/);reads++;}
      return Response.json({messages:[{internalDate:"1797350000000",payload:{headers:[{name:"Subject",value:auth==="Bearer fixture-a"?"fixture A":"fixture B"}]}}]});
    };
    const tools=liveTools("fixture-scope",{kinds:new Set(["google"])});
    const found=await tools.search("mail","fixture",{});
    assert.equal(found.ok,true);
    const target=found.hits.find(hit=>hit.title==="fixture B");
    assert.ok(target?.ref);
    await disconnectConnector("fixture-scope",accountId("google","a@example.test"));
    reading=true;
    const result=await tools.read("mail",target.ref!);
    assert.equal(result.ok,true);
    assert.equal(result.title,"fixture B");
    assert.equal(reads,1);
  }finally{
    globalThis.fetch=prev.fetch;
    for(const [key,value] of [["HATCH_BETA_DIR",prev.beta],["HATCH_VAULT_KEY",prev.key],["BLOB_READ_WRITE_TOKEN",prev.blob]] as const){
      if(value===undefined)delete process.env[key];else process.env[key]=value;
    }
    rmSync(folder,{recursive:true,force:true});
  }
});
