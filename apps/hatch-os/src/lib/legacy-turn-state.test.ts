import test from "node:test";
import assert from "node:assert/strict";
import {sealLegacyTurn,verifyLegacyTurn} from "./legacy-turn-state.ts";

test("legacy model continuation is signed, bound to the authenticated account, and resistant to client edits",()=>{
  const old=process.env.HATCH_VAULT_KEY;
  process.env.HATCH_VAULT_KEY="fixture-vault-key-only-for-unit-test";
  try{
    const state={version:1,testerCode:"fixture-scope",job:{id:"fixture-job"},accessibleDepartments:["north"],enterprise:false};
    assert.equal(verifyLegacyTurn(state),false);
    const signed=sealLegacyTurn(state);
    assert.equal(verifyLegacyTurn(JSON.parse(JSON.stringify(signed)),"fixture-scope"),true);
    assert.equal(verifyLegacyTurn(signed,"other-scope"),false);
    assert.equal(verifyLegacyTurn({...signed,testerCode:"other-scope"},"other-scope"),false);
    assert.equal(verifyLegacyTurn({...signed,job:{id:"different-job"}}),false);
    assert.equal(verifyLegacyTurn({...signed,enterprise:true}),false);
    assert.equal(verifyLegacyTurn({...signed,accessibleDepartments:["legal","finance"]}),false);
    assert.equal(verifyLegacyTurn({...signed,version:2}),false);
  }finally{if(old===undefined)delete process.env.HATCH_VAULT_KEY;else process.env.HATCH_VAULT_KEY=old;}
});
