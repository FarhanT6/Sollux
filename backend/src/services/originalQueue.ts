import { gzip } from 'node:zlib';
import { promisify } from 'node:util';
import { writeFile } from 'node:fs/promises';
import { archiveConsumer, inlineDrain } from '../workers/inlineDrain';
import { openSync, closeSync, readFileSync } from 'node:fs';
import { setPriority } from 'node:os';
import { fork } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { Router } from 'express';
import { z } from 'zod';
import type { DocumentCategory, OriginalTask } from '@prisma/client';
import { db } from '../config/db';
import { attachDbUser } from '../middleware/requireAuth';
import { listPropertyFiles } from './propertyFiles';
import { reviewPages } from './archiveReview';
import { storedDigest, stageLarge } from './streamOriginal';
import { uploadDocument, streamStored, putOriginal } from './s3Service';
import { Readable } from 'node:stream';

const categories=['TAX','INSURANCE','LEASE','LEGAL','CONTRACT','MAINTENANCE','HOA','EXPENSE_RECEIPT','CORRESPONDENCE','OTHER'] as const;
const key=z.string().regex(/^[\w-]{6,160}$/);
const plan=z.array(z.tuple([key,z.enum(categories),z.array(key).min(1).max(500)])).min(1).max(400);
const digest=(b:Buffer|string)=>createHash('sha256').update(b).digest('hex');
type Source=(token:string,user:string,id:string)=>Promise<{name:string,bytes:Buffer}|{name:string,stream:import("node:stream").Readable,size:number}>;
type Report=ReturnType<typeof reviewPages>&{ocr:number[]};
// Keep the web process responsive on small containers. A held OCR task
// always retains a verified, downloadable original.
function room(){
  try {
    const max=Number(readFileSync('/sys/fs/cgroup/memory.max','utf8'));
    const used=Number(readFileSync('/sys/fs/cgroup/memory.current','utf8'));
    // Exclude reclaimable disk cache so sequential reads cannot stall the queue.
    let reclaimable=0;
    try{
      const stats=readFileSync('/sys/fs/cgroup/memory.stat','utf8');
      reclaimable=Number(stats.match(/^inactive_file (\d+)/m)?.[1]??0);
    }catch{}
    if(Number.isFinite(max))return (max-used+reclaimable)/1048576;
  }catch{}
  return typeof process.availableMemory==='function'?process.availableMemory()/1048576:Infinity;
}
export function inspectPdf(fd:number,mode:"normal"|"recover"|"text-only"="normal"):Promise<Report>{
  return new Promise((resolve,reject)=>{
    if(room()<170)return reject(Error('Low memory'));
    const child=fork(join(__dirname,'localOcr.js'),mode==='normal'?[]:['--'+mode],{
      stdio:[fd,'ignore','ignore','ipc'],env:{PATH:process.env.PATH,OMP_THREAD_LIMIT:'1',MALLOC_ARENA_MAX:'2',RAYON_NUM_THREADS:'1',UV_THREADPOOL_SIZE:'1'},
      execArgv:['--expose-gc','--max-old-space-size=128']
    });
    // Keep CPU-heavy OCR behind interactive traffic on shared machines.
    try { if(child.pid)setPriority(child.pid, 10); } catch { /* unsupported platform */ }
    const guard=setInterval(()=>{if(room()<96)child.kill('SIGKILL')},50);
    const timer=setTimeout(()=>child.kill('SIGKILL'),mode==='normal'?360000:75000);
    child.on('error',reject);
    child.on('message',(r:Report)=>resolve(r));
    child.on('close',()=>{clearInterval(guard);clearTimeout(timer);reject(Error('OCR failed'))});

  });
}
const pause=(reason:string)=>({status:'review',reason});
const cache=new Map<string,string>();
// Existing keys include legacy tax, statement, lease and policy attachments.
// A missing comparison must not silently produce a second upload.
async function duplicate(t:OriginalTask,fingerprint:string){
  const keys=new Set<string>();
  await listPropertyFiles(t.userId,t.propertyId,keys);

  let incomplete=false;
  for(const k of keys){
    if(/^https?:/i.test(k)){incomplete=true;continue}
    const index=t.userId+'|'+k;
    let hash=cache.get(index);
    if(!hash){
      try{
        hash=await storedDigest(await streamStored(k));
        if(cache.size>25000)cache.clear();
        cache.set(index,hash);
      }catch{incomplete=true;continue}
    }
    if(hash===fingerprint)return 'same';
  }
  return incomplete?'unknown':'clear';
}

async function run(t:OriginalTask,source:Source){
  const {userId,propertyId}=t;
  const owner=await db.property.findFirst({where:{userId,id:propertyId},select:{id:true}});
  if(!owner)return pause('Check property');
  const file=await source(t.tokenId,userId,t.source);
  const {name}=file;
  const staged='stream' in file
    ? await stageLarge(file.stream,file.size,userId,propertyId)
    : await stageLarge(Readable.from([file.bytes]),file.bytes.length,userId,propertyId);
  try{
    const {id,fingerprint}=staged;
    const existing=await db.document.findFirst({where:{id,userId,propertyId}});
    if(!existing){
      const changed=await db.document.findFirst({where:{userId,propertyId,notes:{endsWith:'open?id='+t.source}}});
      if(changed)return pause('Source changed since prior archive');
      const match=await duplicate(t,fingerprint);
      if(match==='same')return {status:'duplicate',reason:'Identical stored bytes'};
      if(match==='unknown')return pause('Could not check every older attachment');
    }
    const path=existing?.s3Key||userId+'/documents/'+propertyId+'/archive/'+id+'.pdf';
    if(!existing){
      if(!await db.originalTask.findFirst({where:{id:t.id,claim:t.claim,status:'working'}}))return pause('Claim expired');
      await putOriginal(path,staged.open(),staged.size,Buffer.from(fingerprint,'hex').toString('base64'));
    }
    if(await storedDigest(await streamStored(path))!==fingerprint)return pause('Stored copy differs from Drive');
    cache.set(userId+'|'+path,fingerprint);
    if(!existing)await db.document.create({data:{id,userId,propertyId,category:t.category as DocumentCategory,
      title:staged.wrapped?name.replace(/\.pdf$/i,"")+" (embedded PDF).pdf":name,s3Key:path,s3Url:path,sourceType:'ARCHIVE',notes:'Archive · Original verified · https://drive.google.com/open?id='+t.source}});
    if(existing&&!existing.notes?.endsWith('open?id='+t.source))return {status:'duplicate',documentId:id,reason:'Identical stored bytes'};
    return {status:'stored',documentId:id,reason:null};
  }finally{await staged.clean()}
}

async function extractStored(t:OriginalTask){
  const {userId,propertyId,documentId}=t;
  if(!documentId)return pause('Missing archive ID');
  const id=documentId;
  const doc=await db.document.findFirst({where:{id,userId,propertyId}});
  if(!doc)return pause('Original removed');
  const path=doc.s3Key;
  if(room()<170)return {status:'verified',documentId,reason:'Original saved. OCR needs retry'};
  // Pass a verified private file directly as stdin. The web process never
  // assembles the PDF or parses its object graph.
  const staged=await stageLarge(await streamStored(path),null,userId,propertyId);
  const status='verified';
  try{
    if(staged.id!==id)return pause('Check stored copy');
    if(room()<170+staged.size/1048576)return {status,documentId,reason:'Original saved. OCR needs retry'};
    const inspect=async(mode:'normal'|'recover'|'text-only')=>{
      const fd=openSync(staged.path,'r');
      try{return await inspectPdf(fd,mode)}finally{closeSync(fd)}
    };
    let report:Report;
    try{report=await inspect(t.reason?.startsWith('Recovering')?'recover':'normal')}
    catch{
      // Reopen at offset zero. A failed rasterizer must not lose native text.
      if(room()<180)throw Error('Low memory');
      report=await inspect('text-only');
    }
    await uploadDocument(path+'.review.json',Buffer.from(JSON.stringify(report)),'application/json');
    const reason=reviewSummary(report.issues);
    if(!doc.notes?.includes("Archive •"))await db.document.updateMany({where:{id,userId,propertyId},data:{pageCount:report.pageCount,
      notes:'Archive · Original verified · '+report.lines.length+' lines · '+report.ocr.length+' OCR pages'+(reason?' · '+reason:'')+' · https://drive.google.com/open?id='+t.source
    }});
    return {status,documentId,reason,ocrPages:report.ocr.length};
  }catch{return {status,documentId,reason:'Original saved. OCR needs retry'}}
  finally{await staged.clean()}
}

// Retain every issue in the private report. The index only contains short,
// searchable labels and page numbers, never extracted content or bill amounts.
export function reviewSummary(issues:string[]){
  if(!issues.length)return null;
  const groups=new Map<string,Set<number>>();
  for(const issue of issues){
    const label=/reading|meter/i.test(issue)?'Meter check'
      :/charges|summary|billed/i.test(issue)?'Amount check'
      :/Partial|limit|first 250/i.test(issue)?'Partial review'
      :/Check OCR/i.test(issue)?'Low confidence'
      :/OCR or visual/i.test(issue)?'Visual check'
      :/render|read page/i.test(issue)?'Page error':'Manual check';
    let pages=groups.get(label);
    if(!pages){pages=new Set<number>();groups.set(label,pages)}
    const pageList=issue.match(/\bpages?\s+(\d+(?:,\s*\d+)*)/i)?.[1];
    if(pageList)for(const page of pageList.split(','))pages.add(Number(page));
  }
  return issues.length+' review flags · '+Array.from(groups,([name,pages])=>
    name+(pages.size?' p. '+[...pages].sort((a,b)=>a-b).slice(0,6).join(', ')+(pages.size>6?'…':''):'')
  ).join(' · ');
}

// Walk a snapshot one private report at a time. Only enrich an unchanged
// warning. An interrupted pass can resume by skipping already indexed rows.
const indexing=new Set<string>();
async function indexReports(userId:string,rows:{id:string;documentId:string|null;propertyId:string;reason:string|null}[]){
  try{
    for(const row of rows){
      if(!row.documentId || room()<120)continue;
      try{
        const doc=await db.document.findFirst({where:{id:row.documentId,userId,propertyId:row.propertyId},select:{s3Key:true}});
        if(!doc)continue;
        const stream=await streamStored(doc.s3Key+'.review.json');
        const parts:Buffer[]=[];
        let bytes=0;
        for await(const part of stream){
          bytes+=part.length;
          if(bytes>6*1024*1024)throw Error('Report too large');
          parts.push(part);
        }
        const {issues}=JSON.parse(Buffer.concat(parts).toString('utf8'));
        if(!Array.isArray(issues)||!issues.length||issues.some(i=>typeof i!=='string')||issues.length+' review flags'!==row.reason)continue;
        await db.originalTask.updateMany({
          where:{id:row.id,userId,propertyId:row.propertyId,status:'verified',documentId:row.documentId,reason:row.reason},
          data:{reason:reviewSummary(issues)}
        });
      }catch{/* Keep the original warning if a report is unavailable. */}
      await new Promise(resolve=>setTimeout(resolve,150));
    }
  }finally{indexing.delete(userId)}
}

// Keep comparison results separate from immutable PDFs, reports and billing data.
// A changed source or warning set gets its own comparison.
const checkPrefix='pdf-check-v1:';
const checkKey=(r:{id:string;documentId:string|null;reason:string|null})=>
  checkPrefix+r.id+':'+digest(JSON.stringify([r.documentId,r.reason]));
function readCheck(value?:string){
  if(!value)return null;
  if(value==='waiting'||value.startsWith('running:'))return {label:value==='waiting'?'Waiting':'Running'};
  try{return JSON.parse(value)}catch{return {label:'Check unavailable'}}
}

async function compareTask(key:string){
  const id=key.slice(checkPrefix.length).split(':')[0];
  const task=await db.originalTask.findFirst({where:{id,status:'verified'}});
  if(!task?.documentId||!task.reason||checkKey(task)!==key)return {label:'Record changed'};
  const {userId,propertyId,documentId}=task;
  const doc=await db.document.findFirst({where:{id:documentId,userId,propertyId,property:{userId}},select:{s3Key:true}});
  if(!doc)return {label:'Original unavailable'};
  const staged=await stageLarge(await streamStored(doc.s3Key),null,userId,propertyId);
  try{
    if(staged.id!==documentId)return {label:'Original mismatch'};
    const parts:Buffer[]=[];
    let length=0;
    for await(const part of await streamStored(doc.s3Key+'.review.json')){
      length+=part.length;
      if(length>12*1024*1024)return {label:'Report size limit'};
      parts.push(part);
    }
    const path=staged.path+'.report';
    await writeFile(path,Buffer.concat(parts),{mode:0o600,flag:'wx'});
    const fd=openSync(staged.path,'r');
    try{
      const report=openSync(path,'r');
      try{
        return await new Promise<object>((resolve,reject)=>{
          const child=fork(join(__dirname,'compareOriginal.js'),[],{
            stdio:[fd,'ignore','ignore','ipc',report],
            env:{PATH:process.env.PATH,OMP_THREAD_LIMIT:'1',MALLOC_ARENA_MAX:'2',RAYON_NUM_THREADS:'1',UV_THREADPOOL_SIZE:'1'},
            execArgv:['--expose-gc','--max-old-space-size=144']
          });
          try{if(child.pid)setPriority(child.pid,12)}catch{}
          const guard=setInterval(()=>{if(room()<96)child.kill('SIGKILL')},100);
          const timer=setTimeout(()=>child.kill('SIGKILL'),480000);
          child.on('message',resolve);
          child.on('error',reject);
          child.on('close',()=>{clearInterval(guard);clearTimeout(timer);reject(Error('Comparison incomplete'))});
        });
      }finally{closeSync(report)}
    }finally{closeSync(fd)}
  }finally{await staged.clean()}
}

async function compareNext(){
  if(room()<235)return false;
  const stale=new Date(Date.now()-12*60*1000);
  const job=await db.appSetting.findFirst({
    where:{key:{startsWith:checkPrefix},OR:[{value:'waiting'},{value:{startsWith:'running:'},updatedAt:{lt:stale}}]},
    orderBy:[{updatedAt:'asc'},{key:'asc'}]
  });
  if(!job)return false;
  const key=job.key;
  const value='running:'+randomUUID();
  const got=await db.appSetting.updateMany({where:{key,value:job.value},data:{value,updatedAt:new Date()}});
  if(!got.count)return false;
  const result=await compareTask(key).catch(()=>({label:'Check incomplete'}));
  await db.appSetting.updateMany({where:{key,value},data:{value:JSON.stringify(result),updatedAt:new Date()}});
  return true;
}

export function originalQueue(source:Source){
  const router=Router();
  router.use(attachDbUser);
  router.post('/',async(req,res,next)=>{
    try{
      const input=z.object({tokenId:key,rows:plan}).safeParse(req.body);
      if(!input.success)return res.status(400).json({error:'Check the property, category and Drive IDs.'});
      const {rows,tokenId}=input.data;
      const userId=req.dbUserId!;
      const ids=[...new Set(rows.map(r=>r[0]))];
      if(!(await db.driveToken.findFirst({where:{userId,id:tokenId}})) ||
          await db.property.count({where:{userId,id:{in:ids}}})!==ids.length)
        return res.status(403).json({error:'Check Drive and property ownership.'});
      const tasks=rows.flatMap(([propertyId,category,files])=>files.map(source=>({
        userId,propertyId,category,source,tokenId,priority:categories.indexOf(category),
        id:digest(JSON.stringify([userId,source]))
      })));
      if(tasks.length>7000||new Set(tasks.map(t=>t.id)).size!==tasks.length)
        return res.status(400).json({error:'Remove repeated IDs or split this batch.'});
      const result=await db.originalTask.createMany({data:tasks,skipDuplicates:true});
      res.json({queued:result.count,existing:tasks.length-result.count});
    }catch(e){next(e)}
  });
  router.get('/',async(req,res,next)=>{
    try{
      const userId=req.dbUserId!;
      if(req.query.view==='comparisons'){
        const rows=await db.originalTask.findMany({where:{userId,status:'verified',reason:{contains:' review flags'},documentId:{not:null}},
          select:{id:true,documentId:true,reason:true}});
        const jobs=await db.appSetting.findMany({where:{key:{in:rows.map(checkKey)}},select:{value:true}});
        const counts:Record<string,number>={};
        let pages=0,numeric=0,unread=0;
        for(const job of jobs){
          const c=readCheck(job.value);
          const label=c?.label||'Check incomplete';
          counts[label]=(counts[label]||0)+1;
          pages+=c?.count||0;
          numeric+=c?.pages?.numbers?.length||0;
          unread+=c?.pages?.unread?.length||0;
        }
        return res.set('Cache-Control','no-store').json({counts,pages,numeric,unread,total:jobs.length});
      }
      if(req.query.view==='summary'){
        const groups=await db.originalTask.groupBy({
          by:['status'],where:{userId},_count:{_all:true,reason:true},_sum:{ocrPages:true},
        });
        const counts:Record<string,number>={};
        let total=0,flags=0,pages=0;
        for(const g of groups){
          counts[g.status]=g._count._all;
          total+=g._count._all;
          flags+=g._count.reason;
          pages+=g._sum.ocrPages??0;
        }
        return res.set('Cache-Control','no-store').json({counts,total,flags,pages});
      }
      if(req.query.view==='flags'){
        const offset=Number(req.query.offset??0);
        if(!Number.isSafeInteger(offset)||offset<0||offset>2147483647)return res.sendStatus(400);
        const rows=await db.originalTask.findMany({
          where:{userId,reason:{not:null}},orderBy:[{status:'desc'},{id:'asc'}],skip:offset,take:50,
          select:{source:true,category:true,status:true,reason:true}
        });
        return res.set('Cache-Control','no-store').json(rows);
      }
      const rows=await db.originalTask.findMany({where:{userId:req.dbUserId!},
        select:{id:true,source:true,propertyId:true,category:true,status:true,reason:true,ocrPages:true,documentId:true}});
      if(req.query.view==='index'){
        const ids=[...new Set(rows.flatMap(r=>r.documentId?[r.documentId]:[]))];
        const keys=rows.filter(r=>r.reason&&r.status==='verified').map(checkKey);
        const [docs,states]=await Promise.all([
          db.document.findMany({where:{userId,id:{in:ids}},select:{id:true,title:true,propertyId:true}}),
          db.appSetting.findMany({where:{key:{in:keys}},select:{key:true,value:true}})
        ]);
        const checks=new Map(states.map(c=>[c.key,c.value]));
        const names=new Map(docs.map(d=>[d.id,d]));
        const index=rows.map(r=>{
          const doc=r.documentId?names.get(r.documentId):null;
          const item=req.query.compact==='1'?{source:r.source,propertyId:r.propertyId,category:r.category,status:r.status,reason:r.reason,ocrPages:r.ocrPages}:r;
          return {...item,comparison:r.reason&&r.status==='verified'?readCheck(checks.get(checkKey(r))):null,title:doc?.propertyId===r.propertyId?doc.title:null};
        });
        res.set('Cache-Control','private, no-store').vary('Accept-Encoding');
        if(req.query.compact==='1'&&req.acceptsEncodings('gzip')==='gzip'){
          const bytes=await promisify(gzip)(JSON.stringify(index),{level:2});
          return res.type('application/json').set('Content-Encoding','gzip').send(bytes);
        }
        return res.json(index);
      }
      res.set('Cache-Control','no-store').json(rows);
    }catch(e){next(e)}
  });
  router.post('/control',async(req,res,next)=>{
    try{
      const userId=req.dbUserId!;
      if(req.body.action==='compare'){
        const rows=await db.originalTask.findMany({where:{userId,status:'verified',documentId:{not:null},reason:{contains:' review flags'}},
          select:{id:true,documentId:true,reason:true}});
        const result=await db.appSetting.createMany({data:rows.map(r=>({key:checkKey(r),value:'waiting'})),skipDuplicates:true});
        return res.json({count:result.count,note:result.count+' comparisons queued. Refresh the import index for results.'});
      }
      if(req.body.action==='recover'){
        const result=await db.originalTask.updateMany({
          where:{userId,status:'verified',documentId:{not:null},reason:{in:['Original saved. OCR needs retry','Original saved. Page count unavailable, inspect manually.']}},
          data:{status:'stored',attempts:0,available:new Date(),reason:'Recovering stored text and page count'}
        });
        return res.json({count:result.count});
      }
      if(req.body.action==='index'){
        if(indexing.has(userId))return res.json({count:0,note:'Report indexing already running.'});
        const rows=await db.originalTask.findMany({where:{userId,status:'verified',documentId:{not:null},reason:{endsWith:' review flags'}},
          select:{id:true,propertyId:true,documentId:true,reason:true},take:1500});
        if(!indexing.has(userId)){
          indexing.add(userId);
          void indexReports(userId,rows).catch(()=>indexing.delete(userId));
        }
        return res.json({count:rows.length,note:rows.length+' saved reports selected. Refresh the import index to see page warnings.'});
      }
      const action=z.enum(['pause','resume','retry']).parse(req.body.action);
      const where=action==='retry'?{OR:[{status:'review'},{reason:'Original saved. OCR needs retry'}]}:{status:action==='pause'?{in:['queued','stored']}:'paused'};
      if(action==='resume') {
        const stored=await db.originalTask.updateMany({where:{userId,status:'paused',documentId:{not:null}},data:{status:'stored'}});
        const queued=await db.originalTask.updateMany({where:{userId,status:'paused',documentId:null},data:{status:'queued'}});
        res.json({count:stored.count+queued.count});return;
      }
      res.json(await db.originalTask.updateMany({where:{userId,...where},data:{
        status:action==='pause'?'paused':'queued',attempts:0,available:new Date(),reason:null
      }}));
    }catch(e){next(e)}
  });
  if (process.env.NODE_ENV !== 'test') inlineDrain.register(archiveConsumer(startArchiveLoop(source)));
  return router;
}

// An existing standalone worker may take extraction. The API remains the
// fallback when no matching worker is online. Both use the same durable claim.
export function startArchiveLoop(source:Source | null, occupied=()=>false){
  let busy=false;
  let draining=false;
  let workerUntil=0;
  let nextCheck=0;
  async function tick(){
    if(busy||draining)return;
    busy=true;
    let delay=15000;
    try{
      // Back off before claiming a job when the service is under pressure.
      if(occupied()||room()<(source?80:220))return;
      const now=new Date();
      let task=source ? await db.originalTask.findFirst({where:{status:{in:['working','queued']},available:{lte:now}},
        orderBy:[{priority:'asc'},{propertyId:'asc'},{createdAt:'asc'},{id:'asc'}]}) : null;
      if(!task){
        if(source && Date.now()<workerUntil)return;
        task=await db.originalTask.findFirst({
          where:{status:{in:['stored','extracting']},available:{lte:now}},
          orderBy:[{priority:'asc'},{createdAt:'asc'},{id:'asc'}]});
        if(draining||occupied())return;
        if(!task){
          // Give ordinary imports priority. Allow inline work only on single-service installations.
          if((!source || process.env.RUN_WORKERS_IN_API==='true') && await compareNext())delay=500;
          return;
        }
        if(Date.now()>nextCheck && process.env.RENDER_GIT_COMMIT){
          nextCheck=Date.now()+30_000;
          const key='archive-ready';
          const value=process.env.RENDER_GIT_COMMIT;
          if(!source){
            await db.appSetting.upsert({where:{key},create:{key,value},update:{value,updatedAt:now}});
          }else{
            const beat=await db.appSetting.findUnique({where:{key}});
            workerUntil=beat?.value===value ? beat.updatedAt.getTime()+65_000 : 0;
            if(Date.now()<workerUntil)return;
          }
        }
      }
      if(draining||occupied())return;
      // A retry of a saved original already has an immutable document ID.
      // extractStored checks property scope and re-hashes the private copy.
      const extracting=task.status==='stored'||task.status==='extracting';
      if(task.status==='queued' && task.documentId){
        await db.originalTask.updateMany({
          where:{id:task.id,status:'queued',claim:task.claim,documentId:task.documentId},
          data:{status:'stored',available:now}
        });
        delay=1500;
        return;
      }
      const claim=randomUUID();
      const got=await db.originalTask.updateMany({where:{id:task.id,status:task.status,claim:task.claim,available:{lte:now}},
        data:{claim,status:extracting?'extracting':'working',available:new Date(Date.now()+900000),attempts:{increment:1}}});
      if(!got.count)return;
      const where={id:task.id,claim};
      try{
        const result=extracting
          ? task.attempts>=4?{status:'verified',reason:'Original saved. OCR needs retry'}:await extractStored(task)
          : task.attempts>=3 ? pause('Repeated interruption. Review before retry')
          : await run({...task,claim},source!);
        await db.originalTask.updateMany({where,data:{...result,claim:null,available:new Date(),attempts:0}});
      }catch{
        await db.originalTask.updateMany({where,data:{claim:null,status:task.attempts>=2?'review':extracting?'stored':'queued',
          available:new Date(Date.now()+60000),reason:'Check Drive access, file size or storage'}});
      }
      delay=1500;
    }catch{console.warn('Original queue temporarily unavailable')}
    finally{busy=false;setTimeout(tick,delay).unref()}
  }
  setTimeout(tick,8000).unref();
  return { stop:()=>{draining=true;}, busy:()=>busy };

}
