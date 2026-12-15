import {requireSession} from "@/lib/session-auth";
import {verifyLegacyTurn} from "@/lib/legacy-turn-state";
import {cancelLegacyJob,type LiveTurnState} from "@/lib/chat-live";
import {cancelHarnessJob,verifyHarnessState,type HarnessLiveState} from "@/lib/harness/live";
import {getThreadScoped,saveThreadScoped} from "@/lib/thread-store";
import {appendThreadMessages,replaceThreadMessage} from "@/lib/store";
import {newChatMessage} from "@/lib/chat";

export const dynamic="force-dynamic";
export const maxDuration=30;
const headers={"Cache-Control":"no-store"};

export async function POST(req:Request){
  const auth=requireSession(req);
  if(auth.error)return auth.error;
  const body=await req.json().catch(()=>null) as {state?:LiveTurnState|HarnessLiveState}|null;
  const state=body?.state;
  if(!state||!state.threadId||!state.messageId||(state.version!==1&&state.version!==2))return Response.json({error:"Missing model job."},{status:400,headers});
  if(state.testerCode!==auth.session.scope||!(state.version===2?verifyHarnessState(state):verifyLegacyTurn(state,auth.session.scope)))return Response.json({error:"That job is not available in this session."},{status:403,headers});
  const scope=auth.session.scope;
  try{
    // Persist the terminal marker first so a second device cannot continue a
    // cancelled conversation or submit another model call from an old state.
    const thread=await getThreadScoped(scope,state.threadId);
    const existing=thread?.messages.find(m=>m.id===state.messageId&&m.role==="assistant"&&m.done);
    if(existing&&!existing.text.startsWith("Stopped waiting"))return Response.json({phase:"done",threadId:state.threadId,messageId:existing.id,text:existing.text,sources:existing.sources,tools:existing.tools,approval:existing.approval,emailDraft:existing.emailDraft},{headers});
    const marker={...newChatMessage("assistant","Stopped waiting. Checking cancellation on the model server."),id:state.messageId,done:true,sources:[]};
    if(thread&&!existing)await saveThreadScoped(scope,appendThreadMessages(thread.id,[marker]));
    const confirmed=state.version===2?await cancelHarnessJob(state):await cancelLegacyJob(state);
    const text=confirmed?"Stopped.":"Stopped waiting. Model-server cancellation could not be confirmed.";
    const latest=await getThreadScoped(scope,state.threadId);
    if(latest?.messages.some(m=>m.id===state.messageId&&m.text.startsWith("Stopped waiting")))await saveThreadScoped(scope,replaceThreadMessage(latest.id,{...marker,text}));
    return Response.json({phase:"done",threadId:state.threadId,messageId:state.messageId,text,cancelled:confirmed},{headers});
  }catch{
    return Response.json({error:"Could not confirm stopping the model. Try Stop again."},{status:503,headers});
  }
}
