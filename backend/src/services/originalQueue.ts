import { readFileSync } from 'node:fs';
import { fork } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { Router } from 'express';
import { z } from 'zod';
import type { DocumentCategory, OriginalTask } from '@prisma/client';
import { db } from '../config/db';
import { attachDbUser } from '../middleware/requireAuth';
import { listPropertyFiles } from './propertyFiles';
import { archiveId, reviewPages } from './archiveReview';
import { storedDigest, stageLarge } from './streamOriginal';
import { downloadDocument, uploadDocument, streamStored, putOriginal } from './s3Service';
import { PDFDocument } from 'pdf-lib';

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
    if(Number.isFinite(max))return (max-used)/1048576;
  }catch{}
  return typeof process.availableMemory==='function'?process.availableMemory()/1048576:Infinity;
}
export function inspectPdf(bytes:Buffer):Promise<Report>{
  return new Promise((resolve,reject)=>{
    if(room()<170)return reject(Error('Low memory'));
    const child=fork(join(__dirname,'localOcr.js'),[],{
      stdio:['pipe','ignore','ignore','ipc'],env:{PATH:process.env.PATH,OMP_THREAD_LIMIT:'1',MALLOC_ARENA_MAX:'2',RAYON_NUM_THREADS:'1',UV_THREADPOOL_SIZE:'1'},
      execArgv:['--expose-gc','--max-old-space-size=128']
    });
    const guard=setInterval(()=>{if(room()<74)child.kill('SIGKILL')},100);
    const timer=setTimeout(()=>child.kill('SIGKILL'),360000);
    child.on('error',reject);
    child.on('message',(r:Report)=>resolve(r));
    child.on('close',()=>{clearInterval(guard);clearTimeout(timer);reject(Error('OCR failed'))});
    child.stdin!.on('error',()=>{});child.stdin!.end(bytes);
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
  if('stream' in file){
    const staged=await stageLarge(file.stream,file.size,userId,propertyId);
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
        title:name,s3Key:path,s3Url:path,sourceType:'ARCHIVE',notes:'Archive · Original verified · https://drive.google.com/open?id='+t.source}});
      if(existing&&!existing.notes?.endsWith('open?id='+t.source))return {status:'duplicate',documentId:id,reason:'Identical stored bytes'};
      return {status:'stored',documentId:id,reason:null};
    }finally{await staged.clean()}
  }
  const {bytes}=file;
  if(bytes.subarray(0,5).toString()!=='%PDF-')return pause('Requires PDF');
  const id=archiveId(userId,propertyId,bytes);
  const existing=await db.document.findFirst({where:{id,userId,propertyId}});
  const changed=await db.document.findFirst({where:{userId,propertyId,notes:{endsWith:'open?id='+t.source},NOT:{id}}});
  if(changed)return pause('Source changed since prior archive');
  if(!existing){
    const match=await duplicate(t,digest(bytes));
    if(match==='same')return {status:'duplicate',reason:'Identical stored bytes'};
    if(match==='unknown')return pause('Could not check every older attachment');
  }
  const path=existing?.s3Key || userId+'/documents/'+propertyId+'/archive/'+id+'.pdf';
  if(!existing){
    const stillActive=await db.originalTask.findFirst({where:{id:t.id,claim:t.claim,status:'working'}});
    if(!stillActive)return pause('Claim expired');
    await uploadDocument(path,bytes,'application/pdf');
  }
  const copy=await downloadDocument(path);
  if(!copy.equals(bytes))return pause('Stored copy differs from Drive');
  cache.set(userId+'|'+path,digest(copy));
  let count=existing?.pageCount||0;
  if(!existing)try{count=(await PDFDocument.load(copy,{updateMetadata:false})).getPageCount()}catch{}
  const previous=existing?.notes?.split('open?id=')[1];
  const data={id,userId,propertyId,category:t.category as DocumentCategory,title:name,
    s3Key:path,s3Url:path,pageCount:count||1,sourceType:'ARCHIVE',
    notes:'Archive · Original verified · https://drive.google.com/open?id='+t.source};
  if(!existing)await db.document.create({data});
  const documentId=id;
  const status=existing && previous!==t.source?'duplicate':'verified';
  if(!count)return {status,documentId,reason:'Original saved. Page count unavailable, inspect manually.'};
  if(status==='duplicate')return {status,documentId,reason:'Identical stored bytes'};
  return {status:'stored',documentId,reason:null};
}

async function extractStored(t:OriginalTask){
  const {userId,propertyId,documentId}=t;
  if(!documentId)return pause('Missing archive ID');
  const id=documentId;
  const doc=await db.document.findFirst({where:{id,userId,propertyId}});
  if(!doc)return pause('Original removed');
  const path=doc.s3Key;
  if(room()<170)return {status:'verified',documentId,reason:'Original saved. OCR needs retry'};
  const copy=await downloadDocument(path);
  if(archiveId(userId,propertyId,copy)!==id)return pause('Check stored copy');
  const status='verified';
  try{
    const report=await inspectPdf(copy);
    await uploadDocument(path+'.review.json',Buffer.from(JSON.stringify(report)),'application/json');
    const reason=report.issues.length?report.issues.length+' review flags':null;
    if(!doc.notes?.includes("Archive •"))await db.document.updateMany({where:{id,userId,propertyId},data:{pageCount:report.pageCount,
      notes:'Archive · Original verified · '+report.lines.length+' lines · '+report.ocr.length+' OCR pages'+(reason?' · '+reason:'')+' · https://drive.google.com/open?id='+t.source
    }});
    return {status,documentId,reason,ocrPages:report.ocr.length};
  }catch{return {status,documentId,reason:'Original saved. OCR needs retry'}}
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
      const rows=await db.originalTask.findMany({where:{userId:req.dbUserId!},
        select:{source:true,propertyId:true,category:true,status:true,reason:true,ocrPages:true,documentId:true}});
      res.set('Cache-Control','no-store').json(rows);
    }catch(e){next(e)}
  });
  router.post('/control',async(req,res,next)=>{
    try{
      const userId=req.dbUserId!;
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
  let busy=false;
  async function tick(){
    if(busy)return;
    busy=true;
    let delay=15000;
    try{
      const now=new Date();
      const task=await db.originalTask.findFirst({where:{status:{in:['working','queued']},available:{lte:now}},
        orderBy:[{priority:'asc'},{propertyId:'asc'},{createdAt:'asc'},{id:'asc'}]}) ?? await db.originalTask.findFirst({
          where:{status:{in:['stored','extracting']},available:{lte:now}},
          orderBy:[{priority:'asc'},{createdAt:'asc'},{id:'asc'}]});
      if(!task)return;
      const extracting=task.status==='stored'||task.status==='extracting';
      const claim=randomUUID();
      const got=await db.originalTask.updateMany({where:{id:task.id,status:task.status,claim:task.claim,available:{lte:now}},
        data:{claim,status:extracting?'extracting':'working',available:new Date(Date.now()+900000),attempts:{increment:1}}});
      if(!got.count)return;
      const where={id:task.id,claim};
      try{
        const result=extracting
          ? task.attempts>=4?{status:'verified',reason:'Original saved. OCR needs retry'}:await extractStored(task)
          : await run({...task,claim},source);
        await db.originalTask.updateMany({where,data:{...result,claim:null,available:new Date(),attempts:0}});
      }catch{
        await db.originalTask.updateMany({where,data:{claim:null,status:task.attempts>=2?'review':extracting?'stored':'queued',
          available:new Date(Date.now()+60000),reason:'Check Drive access, file size or storage'}});
      }
      delay=600;
    }catch{console.warn('Original queue temporarily unavailable')}
    finally{busy=false;setTimeout(tick,delay).unref()}
  }
  if(process.env.NODE_ENV!=='test')setTimeout(tick,8000).unref();
  return router;
}
