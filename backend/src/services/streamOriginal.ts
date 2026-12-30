import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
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

type Staged={wrapped:boolean;path:string;size:number;fingerprint:string;id:string;open:()=>ReturnType<typeof createReadStream>;clean:()=>Promise<void>};
export async function stageLarge(input:Readable,expected:number|null,user:string,property:string):Promise<Staged>{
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
    if(expected!==null && size!==expected)throw Error('Drive size changed');
    if(expected!==null && size===expected && size>16384 && size<=8*1024*1024 && header.subarray(0,8).equals(Buffer.from('rtfd\0\0\0\0'))){
      // Apple single-file wrapper. Retain the exact linearized PDF attachment only
      // when both lengths, the terminal marker and both name records agree.
      const bytes=await readFile(path);
      const length=bytes.readUInt32LE(101);
      const payload=bytes.subarray(16384,16384+length);
      const tail=bytes.subarray(16384+length);
      const declared=payload.subarray(0,256).toString('latin1').match(/^%PDF-\d\.\d[\r\n][\s\S]*?\/Linearized\s+1\s*\/L\s+(\d+)\b/);
      const n=tail.length>=8?tail.readUInt32LE(4):0;
      if(declared && Number(declared[1])===length && /%%EOF\s*$/.test(payload.subarray(-32).toString('latin1'))
        && n>4 && n<=255 && tail.length===2*(8+n)+38 && tail.readUInt32LE(0)===1
        && tail.subarray(0,8+n).equals(tail.subarray(8+n,16+2*n)) && /\.pdf$/i.test(tail.subarray(8,8+n).toString())){
        await clean();
        const file=await stageLarge(Readable.from([payload]),null,user,property);
        return {...file,wrapped:true};
      }
    }
    if(!archiveHeader(header))throw Error('Invalid original');
    return {wrapped:false,path,size,fingerprint:hash.digest('hex'),id:'arc'+scoped.digest('hex'),open:()=>createReadStream(path),clean};
  }catch(e){await clean();throw e}
}
