import { useCallback, useEffect, useRef, useState } from 'react';
import api, { getDriveStatus, getProperties } from '../../api/client';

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
  const [progress,setProgress]=useState('');
  const [checking,setChecking]=useState(false);
  async function compareStatus(){
    setChecking(true);
    try{
      const {data}=await api.get<{counts:Record<string,number>;pages:number;numeric:number;unread:number;total:number}>(base,{params:{view:'comparisons'},timeout:20000});
      if(!data.counts)throw Error();
      const left=(data.counts.Waiting||0)+(data.counts.Running||0);
      const labels=Object.entries(data.counts).map(([name,n])=>n+' '+name).join(' · ');
      setProgress(data.total?new Date().toLocaleTimeString()+' · '+(data.total-left)+' of '+data.total+' finished · '+data.pages+' pages in returned reports · '+data.numeric+' pages with numeric differences · '+data.unread+' unread pages · '+labels:'No PDF comparisons queued.');
    }catch{setProgress('Could not load comparison progress. Try again.')}
    finally{setChecking(false)}
  }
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
        setNote(data.note||data.count+' tasks updated.');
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
        <button className="btn text-xs" disabled={busy} onClick={()=>void submit('recover')}>Recover missing text and page counts</button>
        <button className="btn text-xs" disabled={busy} onClick={()=>void submit('index')}>Index saved warnings</button>
        <button className="btn text-xs" disabled={busy} onClick={()=>void submit('compare')}>Compare flagged reports with PDFs</button>
        <button className="btn text-xs" onClick={()=>void load().catch(()=>setNote('Refresh failed.'))}>Refresh progress</button>
      </div>
      <button className="btn text-xs" disabled={checking} onClick={()=>void compareStatus()}>{checking?'Checking comparisons…':'Check comparison progress'}</button>
      {progress&&<p className="text-xs" role="status">{progress}</p>}
      {note&&<p role="status">{note}</p>}
      <ImportFinder />
      <details onToggle={e=>setShowFlags(e.currentTarget.open)}><summary className="cursor-pointer">All flags including duplicates ({stats?.flags??0})</summary>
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

type Comparison={label:string;count?:number;native?:number;repeated?:number;blank?:number;pages?:Record<string,number[]>;alerts?:string[]};
function checkDetails(c:Comparison){
  if(!c.count)return c.label;
  return [c.label,...(c.alerts||[]).filter(a=>a!==c.label),c.count+' pages',c.native+' native matches',c.repeated+' repeat OCR matches',c.blank+' blank renders',
    ...Object.entries(c.pages||{}).map(([k,v])=>k+' p. '+v.join(', '))].join(' · ');
}
type Entry=Item & {comparison?:Comparison|null;documentId?:string|null;title?:string|null};
function bucket(i:Entry){
  if(i.status==='review')return 'Storage review';
  if(i.status==='duplicate')return 'Exact duplicates';
  if(i.status!=='verified')return 'In progress or paused';
  if(i.reason?.includes('OCR needs retry'))return 'OCR retry';
  if(i.reason?.includes('Page count'))return 'Page count unknown';
  return i.reason?'Extraction warnings':'Verified without warnings';
}

function ImportFinder(){
  const [rows,setRows]=useState<Entry[]>([]);
  const [names,setNames]=useState<Map<string,string>>(new Map());
  const [property,setProperty]=useState('');
  const [category,setCategory]=useState('');
  const [status,setStatus]=useState('Storage review');
  const [query,setQuery]=useState('');
  const [comparison,setComparison]=useState('');
  const [issue,setIssue]=useState('');
  const [limit,setLimit]=useState(50);
  const [message,setMessage]=useState('');
  const [busy,setBusy]=useState(false);
  async function refresh(){
    setBusy(true);
    try{
      const [response,properties]=await Promise.all([api.get<Entry[]>(base,{params:{view:'index',compact:1},timeout:30000}),getProperties()]);
      setNames(new Map(properties.map(p=>[p.id,p.nickname||p.address])));
      setRows(response.data);
      setMessage('Snapshot at '+new Date().toLocaleTimeString());
    }catch{setMessage('Could not refresh the index. Try again.')}
    finally{setBusy(false)}
  }
  useEffect(()=>{setLimit(50)},[property,category,status,query,issue,comparison]);
  const results=new Map<string,number>();
  for(const row of rows)if(row.comparison){
    const label=row.comparison.label;
    results.set(label,(results.get(label)||0)+1);
  }
  const counts=new Map<string,number>();
  const terms=query.trim().toLowerCase().split(/\s+/);
  const matches=rows.filter(i=>{
    if((property&&i.propertyId!==property)||(category&&i.category!==category))return false;
    if(issue && !i.reason?.includes(issue))return false;
    if(comparison && i.comparison?.label!==comparison)return false;
    const text=[i.comparison?checkDetails(i.comparison):'',i.title,names.get(i.propertyId),i.category,i.source,i.reason,i.status].join(' ').toLowerCase();
    if(!terms.every(t=>text.includes(t)))return false;
    const label=bucket(i);
    counts.set(label,(counts.get(label)||0)+1);
    return !status||label===status;
  });
  return <div className="space-y-2">
    <button className="btn text-xs" disabled={busy} onClick={()=>void refresh()}>{busy?'Loading…':rows.length?'Refresh import index':'Filter imports across all properties'}</button>
    <span className="text-xs ml-2" role="status">{message}</span>
    {!!rows.length&&<>
      <div className="flex gap-2 flex-wrap">
        <select aria-label="Import status" className="input-dark text-xs" value={status} onChange={e=>setStatus(e.target.value)}>
          <option value="">All statuses</option>
          {['Storage review','OCR retry','Page count unknown','Extraction warnings','In progress or paused','Verified without warnings','Exact duplicates'].map(s=><option key={s} value={s}>{s} ({counts.get(s)||0})</option>)}
        </select>
        <select aria-label="Import property" className="input-dark text-xs" value={property} onChange={e=>setProperty(e.target.value)}>
          <option value="">All properties</option>
          {Array.from(names.entries()).sort((a,b)=>a[1].localeCompare(b[1])).map(([id,name])=><option key={id} value={id}>{name}</option>)}
        </select>
        <select aria-label="Import category" className="input-dark text-xs" value={category} onChange={e=>setCategory(e.target.value)}>
          <option value="">All categories</option>
          {Array.from(new Set(rows.map(i=>i.category))).sort().map(c=><option key={c}>{c}</option>)}
        </select>
        <select aria-label="Comparison result" className="input-dark text-xs" value={comparison} onChange={e=>{setComparison(e.target.value);setStatus('')}}>
          <option value="">All PDF comparisons</option>
          {[...results.keys()].sort().map(k=><option key={k} value={k}>{k} ({results.get(k)})</option>)}
        </select>
        <select aria-label="Review issue" className="input-dark text-xs" value={issue} onChange={e=>{setIssue(e.target.value);setStatus('')}}>
          <option value="">All review issues</option>
          {['Visual check','Low confidence','Page error','Meter check','Amount check','Partial review','Manual check'].map(label=><option key={label}>{label}</option>)}
        </select>
        <input className="input-dark text-xs" aria-label="Search imports" placeholder="Filename, property, reason, ID…" value={query} onChange={e=>setQuery(e.target.value)}/>
        <button className="btn text-xs" onClick={()=>{setProperty('');setCategory('');setStatus('');setQuery('');setIssue('');setComparison('')}}>Clear filters</button>
      </div>
      {results.size>0&&<p className="text-xs text-gray-400">PDF comparisons · {Array.from(results,([k,n])=>n+' '+k).join(' · ')}. Repeat OCR agreement still needs visual confirmation. Search “numbers p.” for numeric differences across all labels.</p>}
      <p>{matches.length} of {rows.length} imports</p>
      <p className="text-xs text-gray-400">{rows.filter(i=>i.status==='verified'&&i.reason?.endsWith(' review flags')).length} reports without page labels · Counts reflect the last index refresh.</p>
      <div className="max-h-80 overflow-auto text-xs">
        {matches.slice(0,limit).map(i=><div className="py-2" key={i.source}>
          {i.comparison&&<p className="text-gray-300 break-words">{checkDetails(i.comparison)}</p>}
          {i.title&&<div className="font-medium break-words">{i.title}</div>}
          <a className="text-amber-400" href={'/portfolio/'+i.propertyId+'?tab=Documents'} target="_blank" rel="noreferrer">{names.get(i.propertyId)||'Property'}</a>
          {' · '+i.category+' · '+i.status+' · '+(i.reason||bucket(i))+' · '}
          <a className="underline" target="_blank" rel="noreferrer" href={'https://drive.google.com/open?id='+i.source}>Source {i.source.slice(-7)}</a>
        </div>)}
        {matches.length>limit&&<button className="btn text-xs" onClick={()=>setLimit(limit+50)}>Load more</button>}
      </div>
    </>}
  </div>;
}
