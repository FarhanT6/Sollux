import { useCallback, useEffect, useRef, useState } from 'react';
import api, { getDriveStatus } from '../../api/client';

type Item={source:string;propertyId:string;status:string;reason:string|null;ocrPages:number;category:string};
type Totals={counts:Record<string,number>;total:number;flags:number;pages:number};
const base='/drive/originals';
export default function OriginalQueue(){
  const [open,setOpen]=useState(false);
  const [stats,setStats]=useState<Totals|null>(null);
  const [showFlags,setShowFlags]=useState(false);
  const [offset,setOffset]=useState(0);
  const version=useRef(0);
  const [items,setItems]=useState<Item[]>([]);
  const [accounts,setAccounts]=useState<{id:string;email:string}[]>([]);
  const [token,setToken]=useState('');
  const [text,setText]=useState('');
  const [note,setNote]=useState('');
  const [busy,setBusy]=useState(false);
  const load=useCallback(async()=>{
    const request=++version.current;
    const {data}=await api.get<Totals|Item[]>(base,{params:{view:'summary'},timeout:15000});
    if(request!==version.current)return;
    // The previous API returns a list during a rolling deploy.
    if(Array.isArray(data)){
      const counts:Record<string,number>={};
      for(const row of data)counts[row.status]=(counts[row.status]||0)+1;
      const flagged=data.filter(row=>row.reason);
      setStats({counts,total:data.length,flags:flagged.length,pages:data.reduce((n,row)=>n+row.ocrPages,0)});
      setItems(flagged.slice(offset,offset+50));
    }else{
      setStats(data);
      if(showFlags && data.flags){
        if(offset>=data.flags){setOffset(0);return;}
        const r=await api.get<Item[]>(base,{params:{view:'flags',offset},timeout:15000});
        if(request!==version.current)return;
        setItems(r.data.filter(row=>row.reason).slice(0,50));
      }else setItems([]);
    }
    setNote(old=>old.startsWith('Refresh failed')||old.startsWith('Queue unavailable')?'':old);
  },[offset,showFlags]);
  useEffect(()=>{
    if(open)void getDriveStatus().then(r=>{setAccounts(r.accounts);if(r.accounts.length===1)setToken(r.accounts[0].id)}).catch(()=>setNote('Check Drive connection.'));
  },[open]);
  useEffect(()=>{
    if(!open)return;
    let disposed=false;
    let timer:ReturnType<typeof setTimeout>;
    const refresh=async()=>{
      clearTimeout(timer);
      if(document.hidden||disposed)return;
      let delay=30000;
      try{await load();}catch{
        delay=90000;
        if(!disposed)setNote('Queue unavailable. Refresh to retry.');
      }
      if(!disposed&&!document.hidden)timer=setTimeout(refresh,delay);
    };
    void refresh();
    document.addEventListener('visibilitychange',refresh);
    return ()=>{disposed=true;version.current++;clearTimeout(timer);document.removeEventListener('visibilitychange',refresh)};
  },[open,load]);
  const rows=text.trim()?text.trim().split(/\r?\n/).map(line=>{
    const [id,category,...files]=line.trim().split(/\s+/);
    return [id,category,files] as const;
  }):[];
  const total=rows.reduce((n,r)=>n+r[2].length,0);
  async function submit(action:string){
    setBusy(true);
    try{
      if(action==='start'){
        const {data}=await api.post(base,{rows,tokenId:token});
        setNote(data.queued+' added, '+data.existing+' already tracked.');
        setText('');
      }else{
        const {data}=await api.post(base+'/control',{action});
        setNote(data.count+' tasks updated.');
      }
      await load();
    }catch{setNote('Could not confirm the request. Check queue and Drive account.')}
    finally{setBusy(false)}
  }
  return <details className="card p-3 mb-3 text-sm" onToggle={e=>setOpen(e.currentTarget.open)}>
    <summary className="cursor-pointer text-amber-400">Background imports · All properties</summary>
    {open&&<div className="mt-3 space-y-3">
      <p>Copies original PDFs to Sollux, verifies stored bytes and reads scanned pages with local OCR. No paid AI or ledger entries. Stored means the original is ready and queued for text review. You can close this page.</p>
      <p className="font-semibold">{stats ? stats.total+' tracked · '+Object.entries(stats.counts).map(([k,v])=>v+' '+k).join(' · ')+' · '+stats.pages+' OCR pages' : 'Checking imports…'}</p>
      <div className="flex gap-3 flex-wrap">
        {['pause','resume','retry'].map(a=><button key={a} className="btn text-xs" disabled={busy} onClick={()=>void submit(a)}>{a==='pause'?'Pause waiting files':a==='resume'?'Resume paused files':'Retry exceptions'}</button>)}
        <button className="btn text-xs" onClick={()=>void load().catch(()=>setNote('Refresh failed.'))}>Refresh progress</button>
      </div>
      {note&&<p role="status">{note}</p>}
      <details onToggle={e=>setShowFlags(e.currentTarget.open)}><summary className="cursor-pointer">Review flags ({stats?.flags??0})</summary>
        {showFlags&&stats&&stats.flags>50&&<div className="flex gap-2 items-center">
          <button className="btn text-xs" disabled={!offset} onClick={()=>{setItems([]);setOffset(offset-50)}}>Previous</button>
          {offset+1}–{Math.min(offset+50,stats.flags)} of {stats.flags}
          <button className="btn text-xs" disabled={offset+50>=stats.flags} onClick={()=>{setItems([]);setOffset(offset+50)}}>Next</button>
        </div>}
        <div className="max-h-52 overflow-auto">{items.map(i=><p key={i.source}>{i.category} · {i.status} · {i.reason} · <a className="underline" target="_blank" rel="noreferrer" href={'https://drive.google.com/open?id='+i.source}>Source {i.source.slice(-7)}</a></p>)}</div>
      </details>
      <details><summary className="cursor-pointer">Add a Drive batch</summary>
        <select className="input-dark my-2" aria-label="Archive Drive account" value={token} onChange={e=>setToken(e.target.value)}><option value="">Choose connected account</option>{accounts.map(a=><option key={a.id} value={a.id}>{a.email}</option>)}</select>
        <p>One line per group. Enter the Sollux property ID, category and Drive file IDs separated by spaces. Check destinations before starting.</p>
        <textarea aria-label="Original file list" className="input-dark w-full h-24" value={text} onChange={e=>setText(e.target.value)} placeholder="propertyID TAX fileID fileID"/>
        <button className="btn btn-primary text-xs" disabled={busy||!token||!total} onClick={()=>void submit('start')}>Queue {total} originals for {new Set(rows.map(r=>r[0])).size} properties</button>
      </details>
    </div>}
  </details>;
}
