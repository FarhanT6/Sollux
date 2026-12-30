// Run one PDF per child. No account credentials, network OCR, or document output in logs.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createCanvas } from '@napi-rs/canvas';
import { createWorker, OEM } from 'tesseract.js';
import { reviewPages } from './archiveReview';

async function extract() {
  const pdfjs = await (Function('return import("pdfjs-dist/legacy/build/pdf.mjs")')() as Promise<any>);
  const file=readFileSync(0);
  const pdf = await pdfjs.getDocument({data:new Uint8Array(file.buffer,file.byteOffset,file.byteLength), isEvalSupported:false,
    useSystemFonts:true, maxImageSize:24000000, stopAtErrors:false, disableFontFace:true}).promise;
  let worker: Awaited<ReturnType<typeof createWorker>> | undefined;
  const recovery=process.argv.includes('--recover');
  const textOnly=process.argv.includes('--text-only');
  const started=Date.now();
  const errors:string[]=[];
  const pages:string[]=[], ocr:number[]=[], weak:number[]=[];
  let remaining=300000;
  try {
    for(let n=1;n<=Math.min(250,pdf.numPages) && remaining>0;n++){
      let page;
      try{page=await pdf.getPage(n)}catch{
        errors.push('Could not read page '+n);pages.push('');continue;
      }
      let text='';
      try {
        const data=await page.getTextContent();
        for(const item of data.items) if(item.str!=null)text+=item.str+(item.hasEOL?'\n':' ');
      }catch{}
      if(text.replace(/\s/g,'').length<90 || /[\uFFFD]{2}/.test(text)){
        if(textOnly || (recovery && Date.now()-started>25000)){
          errors.push('Page '+n+' needs OCR or visual review');
        }else try{
        const bounds=page.getViewport({scale:1});
        const viewport=page.getViewport({scale: Math.min(1.65,(recovery?1050:1250)/Math.max(bounds.width,bounds.height))});
        const canvas=createCanvas(Math.ceil(viewport.width),Math.ceil(viewport.height));
        await page.render({canvasContext:canvas.getContext('2d'),viewport}).promise;
        worker ??= await createWorker('eng', OEM.LSTM_ONLY, {
          langPath:join(dirname(require.resolve('@tesseract.js-data/eng')),'4.0.0_best_int'),
          cacheMethod:'none',gzip:true
        });
        const png=canvas.toBuffer('image/png'); canvas.width=1;canvas.height=1;page.cleanup();global.gc?.(); const result=await worker.recognize(png);
        ocr.push(n);
        if(result.data.confidence<75)weak.push(n);
        if(result.data.text.trim().length>text.trim().length)text=result.data.text;
        }catch{errors.push('Page '+n+' rendering or OCR failed')}
      }
      page.cleanup();
      pages.push(text.slice(0,remaining)); remaining-=text.length;
    }
    const report=reviewPages(pages);
    report.issues=Array.from(new Set([...report.issues,...errors]));
    if(weak.length)report.issues.push('Check OCR on pages '+weak.join(', '));
    if(pages.length<pdf.numPages||remaining<0)report.issues.push('Partial review. Inspect remaining pages in original.');
    return {...report,ocr,weak,pageCount:pdf.numPages};
  } finally { await worker?.terminate().catch(()=>{}); await pdf.destroy().catch(()=>{}); }
}
if(require.main===module) extract().then(report=>{
  if(process.send)process.send(report,()=>process.exit(0));
  else console.log(JSON.stringify({pages:report.pageCount,ocr:report.ocr,lines:report.lines.length}));
}).catch(()=>process.exit(1));
