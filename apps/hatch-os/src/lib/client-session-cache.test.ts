import test from "node:test";
import assert from "node:assert/strict";
import { CACHE_OWNER, bindBrowserCache, clearPrivateBrowserCache } from "./client-session-cache.ts";
import { browserSessionBinding } from "./session-auth.ts";

function storage(): Storage {
  const map = new Map<string,string>();
  return {
    get length() { return map.size; },
    key(index) { return [...map.keys()][index] || null; },
    getItem(key) { return map.get(key) ?? null; },
    setItem(key,value) { map.set(key,value); },
    removeItem(key) { map.delete(key); },
    clear() { map.clear(); },
  };
}
test("legacy unbound private caches are discarded before verified pairing", () => {
  const local = storage();
  local.setItem("hatch-transcripts", "fictional conversation");
  local.setItem("hatch-pending-jobs", "fictional signed state");
  local.setItem("hatch-ethics-general", "fictional firm settings");
  local.setItem("hatch-extra-agents", "fictional roster");
  local.setItem("hatch-account", "fictional name");
  local.setItem("unrelated", "preserved");
  bindBrowserCache(local, "fixture-binding-a");
  for (const key of ["hatch-transcripts","hatch-pending-jobs","hatch-ethics-general","hatch-extra-agents","hatch-account"]) assert.equal(local.getItem(key),null);
  assert.equal(local.getItem(CACHE_OWNER),"fixture-binding-a");
  assert.equal(local.getItem("unrelated"),"preserved");
});
test("same verified session can resume after reload; a different session cannot inherit local state", () => {
  const local=storage();
  bindBrowserCache(local,"fixture-binding-a");
  local.setItem("hatch-transcripts","fictional private transcript");
  local.setItem("hatch-pending-jobs","fictional pending state");
  bindBrowserCache(local,"fixture-binding-a");
  assert.equal(local.getItem("hatch-transcripts"),"fictional private transcript");
  bindBrowserCache(local,"fixture-binding-b");
  assert.equal(local.getItem("hatch-transcripts"),null);
  assert.equal(local.getItem("hatch-pending-jobs"),null);
  local.setItem("hatch-extra-agents","fictional private assistant");
  clearPrivateBrowserCache(local);
  assert.equal(local.getItem("hatch-extra-agents"),null);
});
test("cache binding contains no invite code and changes with account or signed session", () => {
  const a={scope:"FICTIONAL-SCOPE-A",iat:100}, b={scope:"FICTIONAL-SCOPE-B",iat:100};
  const binding=browserSessionBinding(a);
  assert.equal(binding,browserSessionBinding(a));
  assert.notEqual(binding,browserSessionBinding(b));
  assert.notEqual(binding,browserSessionBinding({...a,iat:101}));
  assert.doesNotMatch(binding,/FICTIONAL/);
});
