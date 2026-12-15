/** Scope-isolated firm memory, authenticated encryption and optimistic concurrency. */
import {readVersionedRecord,writeVersionedRecord} from "../beta-store.ts";
import {scopeKey} from "../connectors.ts";
import {decryptJson,encryptJson} from "../vault-crypto.ts";
import {addFact,emptyMemory,sanitizeMemory,type FirmMemory} from "./memory.ts";

interface StoredMemory{id:"memory";at:string;secret:{iv:string;tag:string;ciphertext:string}}
export class MemoryConflictError extends Error{
  constructor(){super("Memory changed while you were editing. Reload and try again.");this.name="MemoryConflictError";}
}
function folder(scope:string){return `memory/${scopeKey(scope)}`;}

export async function loadMemoryVersion(scope:string):Promise<{memory:FirmMemory;revision:string|null}>{
  const {value:row,revision}=await readVersionedRecord<StoredMemory>(folder(scope),"memory");
  if(row===null&&revision===null)return {memory:emptyMemory(),revision};
  if(!row?.secret||row.id!=="memory")throw new Error("Saved memory could not be read.");
  const raw=decryptJson<unknown>(row.secret);
  if(!raw||typeof raw!=="object"||(raw as {version?:unknown}).version!==1||
     !Array.isArray((raw as {facts?:unknown}).facts))throw new Error("Saved memory could not be read.");
  return {memory:sanitizeMemory(raw),revision};
}

/** A temporary memory outage does not make ordinary chat unavailable. Explicit
 * memory operations use the strict versioned reader and never write over a fault. */
export async function loadMemory(scope:string):Promise<FirmMemory>{
  try{return (await loadMemoryVersion(scope)).memory;}catch{return emptyMemory();}
}

function stored(memory:FirmMemory):{memory:FirmMemory;row:StoredMemory}{
  const clean=sanitizeMemory({...memory,updatedAt:new Date().toISOString()});
  return {memory:clean,row:{id:"memory",at:clean.updatedAt||new Date().toISOString(),secret:encryptJson(clean)}};
}

export async function saveMemory(scope:string,memory:FirmMemory,expectedRevision?:string|null):Promise<FirmMemory>{
  const current=await loadMemoryVersion(scope);
  if(expectedRevision!==undefined&&expectedRevision!==current.revision)throw new MemoryConflictError();
  const next=stored(memory);
  if(!(await writeVersionedRecord(folder(scope),"memory",next.row,current.revision)))throw new MemoryConflictError();
  return next.memory;
}

async function mutate(scope:string,change:(memory:FirmMemory)=>FirmMemory):Promise<FirmMemory>{
  for(let attempt=0;attempt<4;attempt++){
    const {memory,revision}=await loadMemoryVersion(scope);
    const changed=change(memory);
    if(changed===memory)return memory;
    const next=stored(changed);
    if(await writeVersionedRecord(folder(scope),"memory",next.row,revision))return next.memory;
  }
  throw new MemoryConflictError();
}

export function rememberFact(scope:string,fact:string):Promise<FirmMemory>{
  return mutate(scope,memory=>addFact(memory,fact));
}

export function forgetFact(scope:string,fact:{text:string;at:string}):Promise<FirmMemory>{
  return mutate(scope,memory=>{
    const facts=memory.facts.filter(item=>item.text!==fact.text||item.at!==fact.at);
    return facts.length===memory.facts.length?memory:{...memory,facts};
  });
}
