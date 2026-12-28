import test from 'node:test';
import assert from 'node:assert/strict';
import {parseRef} from '../../src/lib/propertyFiles';
test('original archive IDs survive the property viewer',()=>{
 const id='arc'+'f'.repeat(64);
 assert.equal(parseRef('document:'+id)?.id,id);
 for(const bad of [id+'f','z'.repeat(67),'../'+id]) assert.equal(parseRef('document:'+bad),null);
});
