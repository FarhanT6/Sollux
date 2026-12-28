import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

export async function storedDigest(input:Readable){
  const hash=createHash('sha256');
  for await(const part of input)hash.update(part);
  return hash.digest('hex');
}
export async function stageLarge(input:Readable,expected:number|null,user:string,property:string){
  const folder=await mkdtemp(join(tmpdir(),'sollux-'));
  const clean=()=>rm(folder,{recursive:true,force:true});
  try {
    const path=join(folder,'original');
    const hash=createHash('sha256'), scoped=createHash('sha256').update(JSON.stringify([user,property]));
    let size=0,header=Buffer.alloc(0);
    await pipeline(input,new Transform({transform(chunk:Buffer,_encoding,done){
      size+=chunk.length;
      if(size>(expected??125*1024*1024))return done(Error('Drive size changed'));
      if(header.length<5)header=Buffer.concat([header,chunk.subarray(0,5-header.length)]);
      hash.update(chunk);scoped.update(chunk);done(null,chunk);
    }}),createWriteStream(path,{flags:'wx',mode:0o600}));
    if((expected!==null&&size!==expected)||header.toString()!=='%PDF-')throw Error('Invalid original');
    return {path,size,fingerprint:hash.digest('hex'),id:'arc'+scoped.digest('hex'),open:()=>createReadStream(path),clean};
  }catch(e){await clean();throw e}
}
