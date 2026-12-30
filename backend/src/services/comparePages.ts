// Page-by-page comparison. A repeat OCR result is evidence of agreement only.
// Do not discard punctuation, signs, decimal separators, repeated values or order.
export const normalizeText=(text:string)=>text.normalize('NFC').replace(/(\d)\s+(?=\d)/gu,'$1 ').replace(/\s+/gu,' ').trim();
export function compareText(saved:string,read:string){
  const a=normalizeText(saved),b=normalizeText(read);
  if(!a||!b)return 'unread';
  if(a===b)return 'equal';
  const numbers=(s:string)=>s.replace(/\$\s+/g,'$').match(/[(+-]?\$?[+-]?\d+(?:[.,/:-]\d+)*(?:%|\))?/g)??[];
  return JSON.stringify(numbers(a))!==JSON.stringify(numbers(b))?'numbers':a.replace(/\s+/g,'')===b.replace(/\s+/g,'')?'equal':'wording';
}

type Line={page:number;text:string};
type Report={pageCount:number;lines:Line[];issues:string[];ocr?:number[];weak?:number[]};
export async function comparePages(report:Report,count:number,read:(p:number,scan:boolean,saved:string)=>Promise<{text:string;ocr?:boolean;blank?:boolean;weak?:boolean}>){
  if(!Number.isInteger(count)||count<1||!Array.isArray(report.issues)||!Array.isArray(report.lines))throw Error('Invalid report');
  const lines=new Map<number,string[]>();
  for(const line of report.lines){
    if(!Number.isInteger(line.page)||line.page<1||line.page>count||typeof line.text!=='string')throw Error('Invalid page');
    const parts=lines.get(line.page)??[];parts.push(line.text);lines.set(line.page,parts);
  }
  const scanned=new Set([...(report.ocr??[]),...(report.weak??[])]);
  const pages:Record<string,number[]>={};
  const mark=(issue:string,n:number)=>(pages[issue]??=[]).push(n);
  let native=0,repeated=0,blank=0;
  for(let n=1;n<=Math.min(count,250);n++){
    const saved=(lines.get(n)??[]).join(' ');
    try{
      const check=await read(n,scanned.has(n),saved);
      if(check.blank&&!normalizeText(saved)){blank++;continue}
      const result=compareText(saved,check.text);
      if(result!=='equal')mark(result,n);
      else if(check.weak)mark('uncertain',n);
      else if(check.ocr)repeated++;
      else native++;
    }catch{mark('unread',n)}
  }
  const alerts:string[]=[];
  if(count!==report.pageCount)alerts.push('Page count differs');
  if(count>250||report.issues.some(i=>/partial|size limit|first 250/i.test(i)))alerts.push('Incomplete report');
  if(report.issues.some(i=>/billed|charges|summary|meter/i.test(i)))alerts.push('Billing check');
  const label=alerts.length?alerts[0]:pages.numbers?'Numeric differences':pages.unread?'Unread pages':pages.wording?'Text differences':pages.uncertain?'Weak repeat OCR':repeated?'Repeat OCR agrees':blank?'Blank render included':'Native text agrees';
  return {label,count,native,repeated,blank,pages,alerts};
}
