import { NextResponse } from "next/server";
import { sanitizeMemory } from "@/lib/harness/memory";
import { loadMemoryVersion, rememberFact, forgetFact, saveMemory, MemoryConflictError } from "@/lib/harness/memory-store";
import { requireSession } from "@/lib/session-auth";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** Firm memory: people, projects, places, preferences, remembered facts. */
export async function GET(req: Request) {
  const auth = requireSession(req);
  if (auth.error) return auth.error;
  try{return NextResponse.json(await loadMemoryVersion(auth.session.scope),{headers:{"Cache-Control":"no-store"}});}
  catch{return NextResponse.json({error:"Saved memory is temporarily unavailable. Please try again."},{status:503});}
}

/** Replace the whole memory document (the Settings editor sends the full object). */
export async function PUT(req: Request) {
  const auth = requireSession(req);
  if (auth.error) return auth.error;
  const body = (await req.json().catch(() => null)) as { memory?: unknown; revision?: string|null } | null;
  if (!body?.memory) return NextResponse.json({ error: "Send a memory object." }, { status: 400 });
  try{const memory=await saveMemory(auth.session.scope,sanitizeMemory(body.memory),body.revision);return NextResponse.json({memory});}
  catch(error){return memoryFailure(error);}
}

/** Add one remembered fact: { fact: "Rick is our sign vendor" }. */
export async function POST(req: Request) {
  const auth = requireSession(req);
  if (auth.error) return auth.error;
  const body = (await req.json().catch(() => null)) as { fact?: string } | null;
  const fact = String(body?.fact || "").trim();
  if (fact.length<4||fact.length>400) return NextResponse.json({ error: "Send a fact between 4 and 400 characters." }, { status: 400 });
  try{return NextResponse.json({memory:await rememberFact(auth.session.scope,fact)});}
  catch(error){return memoryFailure(error);}
}


/** Remove one exact saved fact, without replacing the entire memory document. */
export async function DELETE(req:Request){
  const auth=requireSession(req);
  if(auth.error)return auth.error;
  const body=await req.json().catch(()=>null) as {text?:string;at?:string}|null;
  if(typeof body?.text!=="string"||typeof body.at!=="string"||!body.text.trim()||!body.at.trim())return NextResponse.json({error:"Choose a saved memory to remove."},{status:400});
  try{return NextResponse.json({memory:await forgetFact(auth.session.scope,{text:body.text,at:body.at})});}
  catch(error){return memoryFailure(error);}
}
function memoryFailure(error:unknown){
  return error instanceof MemoryConflictError
    ?NextResponse.json({error:"Memory changed while you were editing. Reload and try again."},{status:409})
    :NextResponse.json({error:"Memory could not be updated. Please try again."},{status:503});
}
