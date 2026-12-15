"use client";

import {useCallback,useEffect,useState} from "react";
import type {FirmMemory} from "@/lib/harness/memory";

type MemoryResponse={memory?:FirmMemory;error?:string};

export function MemorySettings(){
  const [memory,setMemory]=useState<FirmMemory|null>(null);
  const [loading,setLoading]=useState(true);
  const [saving,setSaving]=useState(false);
  const [draft,setDraft]=useState("");
  const [error,setError]=useState("");
  const [notice,setNotice]=useState("");

  const refresh=useCallback(async(signal?:AbortSignal)=>{
    setLoading(true);setError("");
    try{
      const response=await fetch("/api/memory",{cache:"no-store",signal});
      const data=await response.json() as MemoryResponse;
      if(!response.ok||!data.memory)throw Error(data.error||"Couldn't load saved memory.");
      if(!signal?.aborted)setMemory(data.memory);
    }catch(err){
      if(!signal?.aborted)setError(err instanceof Error?err.message:"Couldn't load saved memory.");
    }finally{if(!signal?.aborted)setLoading(false);}
  },[]);
  useEffect(()=>{const controller=new AbortController();void refresh(controller.signal);return()=>controller.abort();},[refresh]);

  async function change(method:"POST"|"DELETE",body:unknown,success:string){
    if(saving)return;
    setSaving(true);setError("");setNotice("");
    try{
      const response=await fetch("/api/memory",{method,headers:{"Content-Type":"application/json"},body:JSON.stringify(body)});
      const data=await response.json() as MemoryResponse;
      if(!response.ok||!data.memory)throw Error(data.error||"Couldn't update memory.");
      setMemory(data.memory);
      if(method==="POST")setDraft("");
      setNotice(success);
    }catch(err){setError(err instanceof Error?err.message:"Couldn't update memory.");}
    finally{setSaving(false);}
  }

  return <section className="set-card hatch-memory">
    <h2 className="memory-heading">Saved memory</h2>
    <p className="set-note">Facts you ask Hatch to remember are saved to your account and available to your assistants. You can review or remove them here.</p>
    {loading?<p className="set-note" role="status">Loading memory…</p>:null}
    {error?<p className="memory-error" role="alert">{error} <button type="button" onClick={()=>void refresh()} disabled={loading||saving}>Retry</button></p>:null}
    {notice?<p className="set-note" role="status">{notice}</p>:null}
    {memory&&!loading?<form className="memory-add" onSubmit={event=>{event.preventDefault();if(draft.trim().length>=4)void change("POST",{fact:draft.trim()},"Saved to memory.");}}>
      <label htmlFor="memory-fact">Add something to remember</label>
      <textarea id="memory-fact" value={draft} maxLength={400} onChange={event=>setDraft(event.target.value)} placeholder="For example, I prefer concise project updates." rows={3} disabled={saving} />
      <button type="submit" disabled={saving||draft.trim().length<4}>{saving?"Saving…":"Remember"}</button>
    </form>:null}
    {memory&&!loading?<div className="memory-list">
      {memory.facts.length===0?<p className="set-note">No saved facts yet. You can also say “Remember that…” in a conversation.</p>:null}
      {[...memory.facts].reverse().map(fact=><div className="memory-row" key={`${fact.at}-${fact.text}`}>
        <span>{fact.text}</span>
        <button type="button" disabled={saving} onClick={()=>void change("DELETE",fact,"Removed from memory.")} aria-label={`Forget ${fact.text}`}>Forget</button>
      </div>)}
      {memory.preferences.length>0?<><h3 className="memory-heading small">Preferences</h3><ul>{memory.preferences.map((pref,index)=><li key={`${index}-${pref}`}>{pref}</li>)}</ul></>:null}
    </div>:null}
  </section>;
}
