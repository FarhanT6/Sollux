import pdfParse from 'pdf-parse';
import { createHash } from 'node:crypto';

// A digest is scoped to one owner's property. The same filename is common across months.
export function archiveId(owner: string, property: string, bytes: Buffer) {
  return 'arc' + createHash('sha256').update(JSON.stringify([owner, property])).update(bytes).digest('hex');
}

const patterns: Record<string, RegExp> = {
  period: /\b(?:BILL FOR\s+[a-z]+\s+20\d\d|(?:billing|service|policy|read)\s+(?:period|dates?)\s*:?.{1,45})/gi,
  terms: /\b(?:monthly rent|security deposit|loan number|policy number|premium|installment|acquisition date|balance due|due date|sales price|effective date|expiration date|payment|late fee|deductible|assessed value|tax year|default date|original bill date|interest rate)\b.{0,65}/gi,
  parcel: /\b\d{3}-\d{3}-\d{3}-\d{3}\b/g,
  date: /\b(?:\d{1,2}[/-]\d{1,2}[/-]\d{2,4}|20\d\d-\d\d-\d\d|(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]* \d{1,2},? \d{4})\b/gi,
  money: /(?:\(\s*)?-?\$\s*-?[\d,]+(?:\.\d+)?\)?/g,
  percent: /\b\d+(?:\.\d+)?\s*%/g,
  measurement: /[\d,.]+\s*(?:kwh|therms?|gallons?|ccf|sq\.?\s*ft|acres?)\b/gi,
  policy: /\b(?:CPV\d{6,}|policy\s*(?:#|no\.?|number)\s*:?\s*[A-Z0-9-]*\d[A-Z0-9-]*)/gi,
};
const topics: Record<string, RegExp> = {
  acquisition: /closing statement|escrow|disbursement|sales price|grant deed|buyer|seller|recording fee/i,
  lease: /lease|tenan[tcy]|deposit|rent|occupant|late fee|termination|premises|prorat/i,
  tax: /assess|tax|default|delinquen|installment|exemption|parcel|supplemental/i,
  insurance: /premium|coverage|deductible|policy|insured|liability|endorsement|expiration/i,
  utilities: /electric|gas |water|waste|meter|reading|kwh|therm|sewer|service address/i,
  finance: /loan|interest|principal|payment|amount due|balance|credit|penalty|fee|invoice/i,
  compliance: /inspection|violation|notice|permit|deadline|corrective|repair/i,
};

export function reviewPages(pages: string[]) {
  const issues: string[] = [];
  const meters: { page:number; unit:string; measure:string; prior:number; current:number; billed:number; delta:number }[] = [];
  const lines: {page:number;line:number;text:string;topics:string[];values:Record<string,string[]>}[] = [];
  const invoices: {page:number;period:string;unit:string;chargesCents:Record<string,number>;differenceCents:number|null}[] = [];
  let remaining = 300000;
  const limited = new Set<number>();
  pages.forEach((raw,i)=>{
    const page=i+1;
    if (raw.length > remaining) limited.add(page);
    const text=raw.slice(0,remaining);
    remaining-=text.length;
    if ((text.match(/[A-Za-z0-9]/g)||[]).length<35 || /[\x00-\x08\x0e-\x1f\uFFFD]{2}/.test(text))
      issues.push('Page '+page+' needs OCR or visual review');
    const rows=text.split(/\r?\n/).map(t=>t.replace(/\s+/g,' ').trim());
    for (const [j,t] of rows.entries()) {
      if (!t) continue;
      if (lines.length>=6500) { limited.add(page); break; }
      const values:Record<string,string[]>={};
      for(const [field,re] of Object.entries(patterns)){
        const found=t.match(re);
        if(found) values[field]=[...found];
      }
      lines.push({ page,line:j+1,text:t,topics:Object.keys(topics).filter(k=>topics[k].test(t)),values });
    }
    const flat=rows.join(' ');
    const period=flat.match(/bill\s+for\s+([a-z]+\s+20\d\d)/i)?.[1]?.toUpperCase();
    if (!period || !/space\s*\/\s*unit\s*rent/i.test(flat)) return;
    const unit=flat.match(/\bSPACE\s*#?\s*(\d+)\b/i)?.[1]||'';
    for (const m of flat.matchAll(/PRIOR READING\s*:?\s*([\d,.]+)\s*CURRENT READING\s*:?\s*([\d,.]+)\s*(KWH|THERMS?)\s*USED\s*:?\s*([\d,.]+)/gi)) {
      const [prior,current,billed]=[m[1],m[2],m[4]].map(v=>Number(v.replace(/,/g,'')));
      const delta=Number((current-prior).toFixed(5)), measure=m[3].toUpperCase();
      meters.push({page,unit,measure,prior,current,billed,delta});
      if(delta!==billed) issues.push('Page '+page+' '+measure+' reading change '+delta+' vs billed '+billed);
    }
    if(/PRIOR READING/i.test(flat) && meters.filter(m=>m.page===page).length!==(flat.match(/PRIOR READING/gi)||[]).length)
      issues.push('Page '+page+' has an unread meter row');
    const chargesCents:Record<string,number>={};
    const fields:Record<string,string>={rent:'SPACE\\s*/\\s*UNIT\\s+RENT',electric:'ELECTRIC CHG',gas:'GAS CHG',water:'WATER',credit:'(?:RENT CREDIT|REFUND)',total:'TOTAL DUE'};
    const header=flat.split(/UTILITY SERVICE DETAIL/i)[0];
    for(const [key,label] of Object.entries(fields)){
      const found=header.match(new RegExp(label+'\\s*:?\\s*(\\(?\\s*-?\\s*\\$?\\s*[\\d,]+\\.\\d{2}\\)?)','i'))?.[1];
      if(found) chargesCents[key]=Number(found.replace(/\D/g,'')) * (key==='credit'||/[-(]/.test(found)?-1:1);
    }
    for (const key of ['electric','gas']) {
      const amount=flat.match(new RegExp('TOTAL '+key+' CHG:\\s*\\$?([\\d,]+\\.\\d{2})','i'))?.[1];
      if(amount && Number(amount.replace(/\D/g,''))!==chargesCents[key])
        issues.push('Page '+page+' '+key+' detail differs from summary');
    }
    let differenceCents=null;
    if(!unit || !['rent','electric','water','total'].every(k=>Number.isSafeInteger(chargesCents[k]))
       || (/GAS CHG/i.test(header) && !('gas' in chargesCents)) || (/RENT CREDIT|REFUND/i.test(header)&&!('credit' in chargesCents)))
      issues.push('Page '+page+' has an incomplete charge summary');
    else {
      differenceCents=Object.entries(chargesCents).reduce((n,[k,v])=>n+(k==='total'?-v:v),0);
      if(differenceCents) issues.push('Page '+page+' listed charges minus printed total = $'+(differenceCents/100).toFixed(2));
    }
    invoices.push({page,unit,period,chargesCents,differenceCents});
  });
  if(limited.size) issues.push('Review size limit reached on pages '+[...limited].join(', '));
  return {pageCount:pages.length,issues,invoices,meters,lines};
}

export async function reviewPdf(buffer:Buffer, count:number) {
  // Keep page positions even when the parser fails to render a page.
  const pages=Array<string>(Math.min(count,250)).fill('');
  try {
    // pdf.js expects Uint8Array.slice to copy. Node Buffer.slice aliases its backing store.
    await pdfParse(new Uint8Array(buffer) as Buffer,{ max:pages.length, pagerender:async page=>{
      const data=await page.getTextContent({normalizeWhitespace:true});
      let y:number|undefined, line='';
      for(const item of data.items){
        const next=item.transform[5];
        line+=(y==null?'':Math.abs(y-next)>2?'\n':' ')+item.str;
        y=next;
      }
      pages[page.pageNumber-1]=line;
      return '';
    }});
  } catch { /* Unread pages remain explicitly marked for review. */ }
  const report=reviewPages(pages);
  if(count>250) report.issues.push('Only the first 250 pages were inspected');
  return {...report,pageCount:count};
}
