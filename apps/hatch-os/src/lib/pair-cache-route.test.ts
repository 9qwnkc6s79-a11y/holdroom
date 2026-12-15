import test from "node:test";
import assert from "node:assert/strict";
import {register} from "node:module";
register("./harness/alias-loader.mjs",import.meta.url);
import { signSessionToken, SESSION_COOKIE_NAME } from "./session-auth.ts";

test("browser cache verification requires a valid cookie and returns only an opaque binding", async () => {
  const {GET,POST}=await import("../app/api/auth/pair/route.ts");
  const old={secret:process.env.HATCH_SESSION_SECRET,code:process.env.HATCH_TESTER_CODES};
  process.env.HATCH_SESSION_SECRET="fixture-session-signing-key";
  process.env.HATCH_TESTER_CODES="HATCH-FIXTURE-A:Fixture A,HATCH-FIXTURE-B:Fixture B";
  try{
    const url="https://example.invalid/api/auth/pair";
    assert.equal((await GET(new Request(url))).status,401);
    const tokens=["FICTIONAL-SCOPE-A","FICTIONAL-SCOPE-B"].map(scope=>signSessionToken({scope,role:"Partner",label:"Fixture",departments:["hq-ops"],enterprise:true,homeDepartment:"hq-ops"}));
    const read=async(token:string)=>GET(new Request(url,{headers:{Cookie:`${SESSION_COOKIE_NAME}=${token}`}}));
    const a=await read(tokens[0]),b=await read(tokens[1]);
    assert.equal(a.status,200);assert.equal(b.status,200);
    const dataA=await a.json(),dataB=await b.json();
    assert.equal(typeof dataA.cacheBinding,"string");
    assert.notEqual(dataA.cacheBinding,dataB.cacheBinding);
    assert.equal((await (await read(tokens[0])).json()).cacheBinding,dataA.cacheBinding);
    assert.equal(dataA.token,undefined);assert.equal(dataA.scope,undefined);
    assert.equal(dataA.inviteCode,undefined);
    const paired=await POST(new Request(url,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({invite:"HATCH-FIXTURE-A",device:"Fixture browser"})}));
    assert.equal(paired.status,200);
    const data=await paired.json();
    assert.equal((await (await read(data.token)).json()).cacheBinding,data.cacheBinding);
  }finally{
    for(const [name,value] of [["HATCH_SESSION_SECRET",old.secret],["HATCH_TESTER_CODES",old.code]] as const){if(value===undefined)delete process.env[name];else process.env[name]=value;}
  }
});
