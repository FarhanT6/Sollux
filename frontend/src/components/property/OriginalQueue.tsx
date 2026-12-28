import { useEffect, useState } from 'react';
import api, { getDriveStatus } from '../../api/client';

type Item={source:string;propertyId:string;status:string;reason:string|null;ocrPages:number;category:string};
const base='/drive/originals';
export default function OriginalQueue(){
  const [open,setOpen]=useState(false);
  const [items,setItems]=useState<Item[]>([]);
  const [accounts,setAccounts]=useState<{id:string;email:string}[]>([]);
  const [token,setToken]=useState('');
  const [text,setText]=useState('');
  const [note,setNote]=useState('');
  const [busy,setBusy]=useState(false);
  const load=async()=>{
    setItems((await api.get<Item[]>(base)).data);
    setNote(old=>old.startsWith('Refresh failed')||old.startsWith('Queue unavailable')?'':old);
  };
  useEffect(()=>{
    if(!open)return;
    void getDriveStatus().then(r=>{setAccounts(r.accounts);if(r.accounts.length===1)setToken(r.accounts[0].id)}).catch(()=>setNote('Check Drive connection.'));
    const refresh=()=>void load().catch(()=>setNote('Queue unavailable. Refresh to retry.'));
    refresh();
    const timer=setInterval(refresh,30000);
    return ()=>clearInterval(timer);
  },[open]);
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
  const counts=items.reduce<Record<string,number>>((a,i)=>{a[i.status]=(a[i.status]||0)+1;return a},{});
  return <details className="card p-3 mb-3 text-sm" onToggle={e=>setOpen(e.currentTarget.open)}>
    <summary className="cursor-pointer text-amber-400">Background imports · All properties</summary>
    {open&&<div className="mt-3 space-y-3">
      <p>Copies original PDFs to Sollux, verifies stored bytes and reads scanned pages with local OCR. No paid AI or ledger entries. Stored means the original is ready and queued for text review. You can close this page.</p>
      <p className="font-semibold">{items.length} tracked · {Object.entries(counts).map(([k,v])=>v+' '+k).join(' · ')} · {items.reduce((n,i)=>n+i.ocrPages,0)} OCR pages</p>
      <div className="flex gap-3 flex-wrap">
        {['pause','resume','retry'].map(a=><button key={a} className="btn text-xs" disabled={busy} onClick={()=>void submit(a)}>{a==='pause'?'Pause waiting files':a==='resume'?'Resume paused files':'Retry exceptions'}</button>)}
        <button className="btn text-xs" onClick={()=>void load().catch(()=>setNote('Refresh failed.'))}>Refresh progress</button>
      </div>
      {note&&<p role="status">{note}</p>}
      <details><summary className="cursor-pointer">Review flags ({items.filter(i=>i.reason).length})</summary>
        <div className="max-h-52 overflow-auto">{items.filter(i=>i.reason).map(i=><p key={i.source}>{i.category} · {i.status} · {i.reason} · <a className="underline" target="_blank" rel="noreferrer" href={'https://drive.google.com/open?id='+i.source}>Source {i.source.slice(-7)}</a></p>)}</div>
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
