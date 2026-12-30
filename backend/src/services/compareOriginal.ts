import { readFileSync } from 'node:fs';
import { dirname,join } from 'node:path';
import { createCanvas } from '@napi-rs/canvas';
import { createWorker,OEM } from 'tesseract.js';
import { comparePages,normalizeText } from './comparePages';

async function validate(){
  const pdfjs=await (Function('return import("pdfjs-dist/legacy/build/pdf.mjs")')() as Promise<any>);
  const report=JSON.parse(readFileSync(4,'utf8'));
  const bytes=readFileSync(0);
  const pdf=await pdfjs.getDocument({data:new Uint8Array(bytes.buffer,bytes.byteOffset,bytes.length),
    isEvalSupported:false,disableFontFace:true,useSystemFonts:true,stopAtErrors:true}).promise;
  let worker:Awaited<ReturnType<typeof createWorker>>|undefined;
  try{
    return await comparePages(report,pdf.numPages,async(n,scan,saved)=>{
      const page=await pdf.getPage(n);
      try{
        const content=await page.getTextContent();
        const text=content.items.map((i:{str?:string})=>i.str??'').join(' ');
        if(!scan && normalizeText(text).length>=35)return {text};
        const bounds=page.getViewport({scale:1});
        const viewport=page.getViewport({scale:Math.min(2.2,1550/Math.max(bounds.width,bounds.height))});
        const canvas=createCanvas(Math.ceil(viewport.width),Math.ceil(viewport.height));
        const ctx=canvas.getContext('2d');
        try{
          await page.render({canvasContext:ctx,viewport}).promise;
          if(!normalizeText(saved)&&!normalizeText(text)){
            const pixels=ctx.getImageData(0,0,canvas.width,canvas.height).data;
            if(pixels.every(v=>v===255))return {text:'',blank:true};
          }
          worker??=await createWorker('eng',OEM.LSTM_ONLY,{
            langPath:join(dirname(require.resolve('@tesseract.js-data/eng')),'4.0.0_best_int'),cacheMethod:'none',gzip:true
          });
          const result=await worker.recognize(canvas.toBuffer('image/png'));
          return {text:result.data.text,ocr:true,weak:!(result.data.confidence>=75)};
        }finally{canvas.width=1;canvas.height=1}
      }finally{page.cleanup();global.gc?.()}
    });
  }finally{await worker?.terminate().catch(()=>{});await pdf.destroy().catch(()=>{})}
}
if(require.main===module)validate().then(r=>process.send?.(r,()=>process.exit(0))).catch(()=>process.exit(1));
