'use strict';
// Standalone Prisma importer. No HTTP app, workers, AI, or email dependencies.
const fs = require('node:fs');
const {createHash,randomUUID} = require('node:crypto');
const check=(ok,msg)=>{if(!ok)throw Error(msg)};
const hash=b=>createHash('sha256').update(b).digest('hex');
function keys(o,allowed){
  check(o && o.constructor===Object && Object.keys(o).every(k=>allowed.includes(k)), 'Unexpected input field');
}
function str(s,n=200){
  check(typeof s==='string' && s.trim()===s && s.length && s.length<=n,'Invalid string');
  return s;
}
function day(s){
  check(/^\d{4}-\d\d-\d\d$/.test(str(s)) && new Date(s).toISOString().slice(0,10)===s,'Invalid date');
  return new Date(s+'T00:00:00Z');
}
function source(id){
  check(/^[\w-]{10,160}$/.test(str(id)),'Invalid Drive ID');
  return 'https://drive.google.com/open?id='+id;
}
function normalize(k,v){
  if(k==='acquisitionDate')return day(v);
  if(k==='lotSqft'){check(Number.isInteger(v)&&v>0&&v<=2147483647,'Invalid area');return v}
  if(k==='acquisitionPrice')check(/^\d{1,12}(\.\d{1,2})?$/.test(str(v))&&Number(v)>0,'Invalid price');
  return str(v);
}
function patch(p,fields){
  keys(fields,['acquisitionDate','acquisitionPrice','ownerEntity','lotSqft','apn','county']);
  const data={},before={};
  for(const [k,v] of Object.entries(fields)){
    const next=normalize(k,v), old=p[k];
    if(old==null || old===''){data[k]=next;before[k]=old;continue}
    const same=k==='acquisitionDate'?old.toISOString().slice(0,10)===v:
      k==='acquisitionPrice'?Number(old)===Number(v):old===v;
    check(same,'Existing value differs: '+k);
  }
  return {data,before};
}
const json=x=>JSON.stringify(x,(_,v)=>v && v.constructor===Object?
  Object.fromEntries(Object.keys(v).sort().map(k=>[k,v[k]])):v);
async function plan(db,userId,rows){
  check(Array.isArray(rows)&&rows.length>0,'Empty batch');
  const seen=new Set(), jobs=[];
  for(const r of rows){
    keys(r,['propertyId','address','sourceId','fields','history','pdfs']);
    const propertyId=str(r.propertyId), scope={userId,propertyId};
    check(!seen.has(propertyId),'Repeat property');seen.add(propertyId);
    const p=await db.property.findFirst({where:{id:propertyId,userId}});
    check(p && p.address===str(r.address),'Property or account mismatch');
    const {data,before}=patch(p,r.fields||{});
    const events=[],docs=[];
    const history=[...(r.history||[])];
    if(Object.keys(data).length)history.push({sourceId:r.sourceId,title:'Imported property details',
      date:new Date().toISOString().slice(0,10),detail:Object.keys(data).sort().join(', ')});
    for(const h of history){
      keys(h,['sourceId','title','date','detail']);
      const title=str(h.title), occurredAt=day(h.date),detail=str(h.detail,6000)+'\n'+source(h.sourceId);
      const id='drv'+hash(json([scope,h.sourceId,title,h.date])).slice(0,28);
      check(!seen.has(id),'Duplicate history');seen.add(id);
      const old=await db.timelineEntry.findFirst({where:{...scope,OR:[{id},{title,occurredAt}]}});
      if(old){check(old.detail===detail,'History conflict');continue}
      events.push({...scope,id,title,occurredAt,detail,kind:'NOTE'});
    }
    for(const d of r.pdfs||[]){
      keys(d,['path','sourceId','title','category','pages','sha256']);
      check(['TAX','LEASE','INSURANCE','CONTRACT','OTHER','UTILITY','MAINTENANCE'].includes(d.category),'Invalid category');
      check(Number.isInteger(d.pages)&&d.pages>0,'Invalid page count');
      const path=str(d.path,1024),digest=d.sha256;
      verify(path,digest);
      const s3Key=userId+'/'+propertyId+'/migration/'+digest+'.pdf',title=str(d.title);
      const notes=source(d.sourceId);
      for(const value of [s3Key,propertyId+':'+title,propertyId+':'+notes]){
        check(!seen.has(value),'Duplicate document');seen.add(value);
      }
      const old=await db.document.findFirst({where:{...scope,OR:[{s3Key},{title},{notes}]}});
      if(old){check(old.s3Key===s3Key && old.category===d.category,'Document conflict');continue}
      docs.push({path,digest,row:{...scope,s3Key,title,notes,pageCount:d.pages,category:d.category,sourceType:'DRIVE_ARCHIVE'}});
    }
    if(events.length||docs.length)jobs.push({scope,data,before,version:p.updatedAt,events,docs});
  }
  return jobs;
}
function verify(path,digest){
  check(fs.lstatSync(path).isFile(),'Expected regular file');
  const body=fs.readFileSync(path);
  check(body.subarray(0,5).toString()==='%PDF-'&&hash(body)===digest,'PDF content mismatch');
  return body;
}
async function stage(jobs){
  for(const {docs} of jobs)for(const {path,digest,row} of docs){
    const {S3Client,PutObjectCommand,GetObjectCommand}=require('@aws-sdk/client-s3');
    const Bucket=process.env.AWS_S3_BUCKET;check(Bucket,'Explicit bucket required');
    const client=new S3Client({region:process.env.AWS_REGION||'us-west-2'});
    const target={Bucket,Key:row.s3Key};
    try{
      await client.send(new PutObjectCommand({...target,Body:verify(path,digest),
        ContentType:'application/pdf',IfNoneMatch:'*',ChecksumSHA256:Buffer.from(digest,'hex').toString('base64')}));
    }catch(e){
      if(e.$metadata?.httpStatusCode!==412)throw e;
      const obj=await client.send(new GetObjectCommand(target));
      check(hash(await obj.Body.transformToByteArray())===digest,'S3 content mismatch');
    }
  }
}
async function apply(tx,jobs){
  const log=[];
  for(const {scope,version,data,before,events,docs} of jobs){
    const where={id:scope.propertyId,userId:scope.userId,updatedAt:version};
    const p=await tx.property.findFirst({where});
    check(p,'Property changed');
    if(Object.keys(data).length){
      const updated=await tx.property.update({where,data});
      log.push({model:'property',after:{id:p.id,userId:p.userId,updatedAt:updated.updatedAt,...data},before});
    }
    for(const event of events)log.push({model:'timelineEntry',after:await tx.timelineEntry.create({data:event})});
    for(const d of docs)log.push({model:'document',after:await tx.document.create({data:d.row})});
  }
  return log;
}
async function undo(tx,userId,log){
  for(const {model,after,before} of [...log].reverse()){
    check(['property','document','timelineEntry'].includes(model)&&after.userId===userId,'Wrong account or model');
    const where={id:str(after.id),userId},current=await tx[model].findFirst({where});
    check(current,'Missing row');
    if(model==='property'){
      keys(before,['acquisitionDate','acquisitionPrice','ownerEntity','lotSqft','apn','county']);
      check(current.updatedAt.toISOString()===after.updatedAt && Object.values(before).every(v=>v===null||v===''),'Property changed');
      await tx.property.update({where:{...where,updatedAt:current.updatedAt},data:before});
    }else{
      check(json(current)===json(after),'Record changed');
      await tx[model].delete({where});
    }
  }
}
async function main(){
  const [mode,userId,file,journal]=process.argv.slice(2);
  check(['preview','apply','undo'].includes(mode)&&file,'Use preview|apply|undo USER_ID FILE [JOURNAL]');
  str(userId);
  const input=JSON.parse(fs.readFileSync(file,'utf8'));
  const db=new (require('@prisma/client').PrismaClient)();
  const transaction=fn=>db.$transaction(fn,{isolationLevel:'Serializable',timeout:60000});
  try{
    if(mode==='undo'){
      check(input.userId===userId && input.run,'Wrong journal');
      await transaction(tx=>undo(tx,userId,input.log));
      console.log('Rows restored. Archived S3 objects retained.');return;
    }
    const jobs=await plan(db,userId,input);
    console.log(jobs.map(j=>({propertyId:j.scope.propertyId,fields:Object.keys(j.data),
      notes:j.events.length,documents:j.docs.length})));
    if(mode==='preview'||!jobs.length)return;
    check(journal&&!fs.existsSync(journal),'Provide a new private journal path');
    await stage(jobs);
    await transaction(async tx=>{
      const fresh=await plan(tx,userId,input);
      check(json(fresh)===json(jobs),'Preview changed');
      const log=await apply(tx,fresh);
      fs.writeFileSync(journal,json({run:randomUUID(),userId,log}),{flag:'wx',mode:0o600,flush:true});
    });
    console.log('Committed');
  }finally{await db.$disconnect()}
}
module.exports={plan,apply,undo};
if(require.main===module)main().catch(e=>{console.error(e.message);process.exitCode=1});
