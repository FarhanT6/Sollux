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
// Some bill printers put a single job identifier or whitespace before the PDF.
// Inspect only a bounded prefix. Hash and store the complete unmodified stream.
export function archiveHeader(bytes:Buffer) {
  return /^(?:%PDF-|(?:[ \t\r\n]{1,32}|%%BILLID : [A-Za-z0-9]{1,80}\r?\n)%PDF-\d\.\d(?:\r|\n))/.test(bytes.subarray(0,128).toString('latin1'));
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
      if(header.length<128)header=Buffer.concat([header,chunk.subarray(0,128-header.length)]);
      hash.update(chunk);scoped.update(chunk);done(null,chunk);
    }}),createWriteStream(path,{flags:'wx',mode:0o600}));
    if((expected!==null&&size!==expected)||!archiveHeader(header))throw Error('Invalid original');
    return {path,size,fingerprint:hash.digest('hex'),id:'arc'+scoped.digest('hex'),open:()=>createReadStream(path),clean};
  }catch(e){await clean();throw e}
}
