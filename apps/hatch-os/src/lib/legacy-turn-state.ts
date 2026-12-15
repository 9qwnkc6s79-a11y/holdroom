import { createHmac, timingSafeEqual } from "node:crypto";
import { vaultKey } from "./vault-crypto.ts";

type Continuation = { version: number; testerCode?: string; sig?: string };
function mac<T extends Continuation>(state: T): string {
  const {sig: _sig, ...data} = state;
  void _sig;
  // Separate signature domain from v2 harness state and session tokens.
  return createHmac("sha256",vaultKey()).update("hatch-live-v1\n").update(JSON.stringify(data)).digest("base64url");
}
export function sealLegacyTurn<T extends Continuation>(state: T): T {
  return {...state,sig:mac(state)};
}
export function verifyLegacyTurn<T extends Continuation>(state: T | null | undefined, scope?: string): boolean {
  if (!state || state.version !== 1 || !state.testerCode || !state.sig || (scope && scope !== state.testerCode)) return false;
  try{
    const expected=Buffer.from(mac(state));
    const supplied=Buffer.from(state.sig);
    return supplied.length===expected.length && timingSafeEqual(supplied,expected);
  }catch{return false;}
}
