import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startApi, skip, OWNER, type TestApi } from './server';

let api: TestApi;
let memberId: string;
const get = async (path: string) => {
  const response = await fetch(api.url + '/api/' + path);
  assert.equal(response.status, 200);
  return response.json() as Promise<any>;
};

before(async () => {
  if (skip) return;
  api = await startApi({ ADMIN_EMAILS: 'admin@example.test' });
  const db = api.db;
  const me = await db.user.create({data: {...OWNER, trialEndsAt: new Date(Date.now() + 86400000)}});
  const other = await db.user.create({data: {clerkUserId:'other_login', email:'other@example.test', fullName:'Other'}});
  memberId = (await db.householdMember.create({data:{userId:me.id,name:'Family'}})).id;
  for (const [userId, member, name] of [[me.id,null,'My card'],[me.id,memberId,'Family card'],[other.id,null,'Separate card']] as const) {
    const card = await db.creditCard.create({data:{userId,memberId:member,name,issuer:'Example',last4:'1234'}});
    const date = new Date('2026-04-09T00:00:00Z');
    await db.cardPayment.create({data:{cardId:card.id,date,amount:15}});
    await db.cardStatement.create({data:{cardId:card.id,closingDate:new Date('2026-03-25'),dueDate:date,minimumPayment:15,newBalance:75}});
    await db.appSetting.create({data:{
      key:'issuer-receipt:'+userId+':2026-04:'+card.id,
      value:JSON.stringify({cardId:card.id,issuer:'Example',day:'2026-04-09',amount:15,suffix:'1234'}),
    }});
    await db.originalTask.create({data:{
      id:card.id,userId,propertyId:'fixture',tokenId:'fixture',source:card.id,
      category:'OTHER',priority:1,status:'verified',ocrPages:userId === me.id ? 2 : 99,
    }});
  }
});
after(async () => { if (api) await api.stop(); });

test('monthly evidence stays on the selected cards across matching suffixes', {skip}, async () => {
  for (const [member,names] of [['all',['Family card','My card']],['me',['My card']],[memberId,['Family card']]] as const) {
    const result = await get('credit-cards/monthly-payments?month=2026-04&member='+member);
    assert.deepEqual(result.map((row:any) => row.name).sort(),names);
    for (const row of result) {
      assert.equal(row.receipts.length,1);
      assert.equal(row.receipts[0].state,'Matched');
      assert.equal(row.payments.length,1);
      assert.equal(Number(row.statements[0].minimumPayment),15);
    }
  }
});
test('archive totals include only the current account', {skip}, async () => {
  const summary = await get('drive/originals?view=summary');
  assert.equal(summary.total,2);
  assert.equal(summary.pages,4);
});
test('ordinary accounts see their speed check without server-wide traffic', {skip}, async () => {
  const result = await get('speed');
  assert.ok(result.database);
  assert.equal('runtime' in result,false);
});

test('archive pause and resume preserve live claims and stored originals', {skip}, async () => {
  const db = api.db;
  const owner = await db.user.findUniqueOrThrow({where:{clerkUserId:OWNER.clerkUserId}});
  const task = {userId:owner.id,propertyId:'fixture',category:'OTHER',priority:1,tokenId:'fixture'};
  await db.originalTask.createMany({data:[
    {...task,id:'pending',source:'a',status:'queued'},
    {...task,id:'stored',source:'b',status:'stored',documentId:'saved'},
    {...task,id:'active',source:'c',status:'extracting',documentId:'working',claim:'current'},
    {...task,id:'foreign',source:'d',status:'queued',userId:'another-owner'},
  ]});
  const control = async (action:string) => {
    const response = await fetch(api.url+'/api/drive/originals/control',{
      method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({action}),
    });
    assert.equal(response.status,200);
    return (await response.json() as {count:number}).count;
  };
  const read = (id:string) => db.originalTask.findUniqueOrThrow({where:{id}});
  assert.equal(await control('pause'),2);
  assert.equal(await control('pause'),0);
  assert.equal((await read('active')).claim,'current');
  assert.equal((await read('active')).status,'extracting');
  assert.equal((await read('foreign')).status,'queued');
  assert.equal(await control('resume'),2);
  assert.equal(await control('resume'),0);
  assert.equal((await read('pending')).status,'queued');
  const original = await read('stored');
  assert.equal(original.status,'stored');
  assert.equal(original.documentId,'saved');
});
