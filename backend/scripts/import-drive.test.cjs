const test=require('node:test'), assert=require('node:assert/strict');
const {plan,apply,undo}=require('./import-drive.cjs');
const fs=require('node:fs');
const hash=b=>require('node:crypto').createHash('sha256').update(b).digest('hex');
const row={propertyId:'a',address:'1 Demo Rd',sourceId:'demo_source1',fields:{acquisitionPrice:'100',acquisitionDate:'2022-05-06'}};
function fixture(){
 const p={id:'a',userId:'u',address:row.address,updatedAt:new Date(),acquisitionPrice:null,acquisitionDate:null};
 const db={property:{findFirst:async({where})=>Object.entries(where).every(([k,v])=>v===p[k])?p:null,
 update:async({data})=>Object.assign(p,data,{updatedAt:new Date()})}};
 for(const k of ['timelineEntry','document']){
   const list=[];
   db[k]={list,findFirst:async({where})=>list.find(r=>where.OR?where.OR.some(q=>q.id===r.id||q.s3Key&&q.s3Key===r.s3Key):where.id===r.id),
    create:async({data})=>{const r={id:'generated',...data};list.push(r);return r},delete:async()=>list.pop()};
 }
 return {p,db};
}
test('preview is read only, repeated run is empty, journal restores',async()=>{
 const {p,db}=fixture(),jobs=await plan(db,'u',[row]);
 assert.equal(p.acquisitionPrice,null);
 const log=await apply(db,jobs);
 assert.equal(p.acquisitionPrice,'100');
 assert.deepEqual(await plan(db,'u',[row]),[]);
 await undo(db,'u',JSON.parse(JSON.stringify(log)));
 assert.equal(p.acquisitionPrice,null);
 assert.equal(db.timelineEntry.list.length,0);
});
test('reject cross-account, duplicate, invalid and conflicting inputs',async()=>{
 const {db,p}=fixture();
 await assert.rejects(plan(db,'other',[row]));
 await assert.rejects(plan(db,'u',[row,row]));
 for(const fields of [{userId:'u'},{acquisitionDate:'2024-02-31'},{lotSqft:0},{acquisitionPrice:'-1'}])
   await assert.rejects(plan(db,'u',[{...row,fields}]));
 p.acquisitionPrice='125';
 await assert.rejects(plan(db,'u',[row]));
});
test('refuse rollback after edit',async()=>{
 const {db}=fixture(),log=JSON.parse(JSON.stringify(await apply(db,await plan(db,'u',[row]))));
 db.timelineEntry.list[0].detail='updated';
 await assert.rejects(undo(db,'u',log));
});
test('PDF checksum, duplicate and history protection',async t=>{
 const {db}=fixture(),dir=fs.mkdtempSync(require('node:path').join(require('node:os').tmpdir(),'drive-'));
 t.after(()=>fs.rmSync(dir,{recursive:true}));
 const path=dir+'/test.pdf',body='%PDF-1.4 synthetic';
 fs.writeFileSync(path,body);
 const pdf={path,sourceId:row.sourceId,category:'OTHER',pages:1,title:'Test',sha256:hash(body)};
 const batch=[{...row,history:[{sourceId:row.sourceId,date:'2022-05-06',title:'Test',detail:'Verified'}],pdfs:[pdf]}];
 const jobs=await plan(db,'u',batch);
 await apply(db,jobs);
 assert.equal(db.document.list.length,1);
 assert.deepEqual(await plan(db,'u',batch),[]);
 fs.appendFileSync(path,'changed');
 await assert.rejects(plan(db,'u',batch));
});
