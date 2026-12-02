// Free, bounded, fail-closed website fallback for missing weekly Fashion art.
export const FASHION_HOME="https://fashionreportxiv.com/";
export const FASHION_PNG=FASHION_HOME+"hint.png";
export const FASHION_STATE=FASHION_HOME+"api/report-state";
const RESET_460=Date.UTC(2026,10,24,8), WEEK=7*86400000;
export function fashionPeriod(at=Date.now()){
  const delta=Math.floor((at-RESET_460)/WEEK)+1;
  return {week:460+delta,start:RESET_460+(delta-1)*WEEK,end:RESET_460+delta*WEEK};
}
export function reportWeek(id:string):number|null{
  const match=/^(?:discord|website)-fashion-week-(\d{3,4})$/.exec(id);
  return match?Number(match[1]):null;
}
export function isCurrentFashion(x:{id:string;date?:number;expires?:number}|null|undefined,at=Date.now()){
  if(!x)return false;
  const period=fashionPeriod(at),week=reportWeek(x.id);
  if(week!==null)return week===period.week&&(!x.expires||x.expires===period.end);
  // Only legacy manual images with evidence of a current-period timestamp
  // or an already recorded current reset remain eligible.
  return (x.date!==undefined&&x.date>=period.start&&x.date<=at+3600000)||
    (x.expires===period.end&&/^discord-fashion-manual-/.test(x.id));
}
function onlyWeek(text:string):number|null{
  const found=[...new Set(Array.from(text.matchAll(/\b(?:fashion\s*report\s*[-:•]?\s*)?week\s*#?\s*(\d{3,4})\b/gi),m=>Number(m[1])))];
  return found.length===1?found[0]:null;
}
export function publisherPageWeek(html:string):number|null{
  // Ignore script code, hidden historical report dropdown options and comments.
  const text=html.replace(/<!--[\s\S]*?-->/g," ").replace(/<(script|style|select)\b[^>]*>[\s\S]*?<\/\1>/gi," ").replace(/<[^>]*>/g," ");
  return onlyWeek(text);
}
// The publisher's own public frontend fetches /api/report-state.
// Only explicit week fields on the current report, never historic arrays.
export function publisherStateWeek(value:any):number|null{
  const fields=["week","weekNumber","week_number","currentWeek","current_week","reportWeek","report_week","fashionWeek","fashion_week"];
  const objects=[value?.lastOptions,value,value?.current,value?.report,value?.currentReport,value?.current_report,value?.state,value?.data];
  const found=new Set<number>();
  for(const obj of objects){
    if(!obj||typeof obj!=="object"||Array.isArray(obj))continue;
    for(const key of fields){
      const raw=obj[key];
      const m=String(raw??"").match(/^(?:week\s*#?\s*)?(\d{3,4})$/i);
      if(m)found.add(Number(m[1]));
    }
  }
  return found.size===1?[...found][0]:null;
}
export function imageMetadataWeek(bytes:Uint8Array):number|null{
  if(bytes.length<33||!bytes.slice(0,8).every((v,i)=>v===[137,80,78,71,13,10,26,10][i]))return null;
  const view=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength),decode=new TextDecoder();
  const values:string[]=[];
  for(let i=8;i+12<=bytes.length;){
    const len=view.getUint32(i),type=decode.decode(bytes.subarray(i+4,i+8));
    if(len>bytes.length-i-12)break;
    if(type==="tEXt"||type==="iTXt"){
      const raw=decode.decode(bytes.subarray(i+8,i+8+len));
      // Uncompressed textual PNG metadata only; never scan compressed pixels.
      if(type==="tEXt")values.push(raw.replace(/\0/g," "));
      else{
        const split=raw.indexOf("\0");
        if(split>=0&&bytes[i+8+split+1]===0)values.push(raw.replace(/\0/g," "));
      }
    }
    i+=12+len;
    if(type==="IEND")break;
  }
  return onlyWeek(values.join(" "));
}
export type PublisherResult={status:string;week:number;hash?:string;blob?:Blob;modified?:number};
export async function fetchPublisherFashion(at=Date.now(),previous?:{week:number;hash:string},get:typeof fetch=fetch):Promise<PublisherResult>{
  const period=fashionPeriod(at),result={week:period.week};
  let pageWeek:number|null=null;
  try{
    const state=await get(FASHION_STATE,{redirect:"manual",headers:{accept:"application/json","cache-control":"no-cache"},signal:AbortSignal.timeout(8000)});
    if(state.ok){
      const raw=await state.text();
      if(raw.length<=1500000){
        const data=JSON.parse(raw);
        pageWeek=publisherStateWeek(data);
        // Actual publisher schema: lastOptions.week is the new Tuesday
        // theme, not proof the Friday scoring solutions or PNG are ready.
        if(data?.lastOptions&&pageWeek===period.week&&
           (data.dyesFresh!==true||data.easy100Fresh!==true||data.easy80Fresh!==true))
          return {...result,status:"website-awaiting-current-solutions"};
      }
    }
  }catch{}
  if(pageWeek===null){
    const page=await get(FASHION_HOME,{redirect:"manual",headers:{accept:"text/html","cache-control":"no-cache"},signal:AbortSignal.timeout(8000)});
    if(page.ok){
      const html=await page.text();
      if(html.length<=1500000)pageWeek=publisherPageWeek(html);
    }
  }
  if(pageWeek!==null&&pageWeek!==period.week)return {...result,status:"website-old-week"};
  const response=await get(FASHION_PNG,{redirect:"manual",headers:{accept:"image/png","cache-control":"no-cache"},signal:AbortSignal.timeout(8000)});
  if(!response.ok||!/^image\/png(?:;|$)/i.test(response.headers.get("content-type")||""))return {...result,status:"website-image-unavailable"};
  if(Number(response.headers.get("content-length")||0)>8000000)return {...result,status:"website-image-too-large"};
  const bytes=new Uint8Array(await response.arrayBuffer());
  if(bytes.length<20000||bytes.length>8000000||!bytes.slice(0,8).every((v,i)=>v===[137,80,78,71,13,10,26,10][i]))
    return {...result,status:"website-invalid-png"};
  const hash=Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",bytes)),x=>x.toString(16).padStart(2,"0")).join("");
  const embedded=imageMetadataWeek(bytes);
  const modified=Date.parse(response.headers.get("last-modified")||"");
  if(embedded!==null&&embedded!==period.week)return {...result,hash,status:"website-old-image-week"};
  if(previous&&previous.week!==period.week&&previous.hash===hash)return {...result,hash,status:"website-unchanged-old-image"};
  // An explicit week in image metadata is strongest. Otherwise demand BOTH
  // the publisher's visible week and the actual image's current reset date.
  // Never guess a week merely from an HTTP 200, ETag or changing file hash.
  if(embedded!==period.week&&(pageWeek!==period.week||!Number.isFinite(modified)||modified<period.start||modified>at+3600000))
    return {...result,hash,status:"website-week-unconfirmed"};
  if(Number.isFinite(modified)&&(modified<period.start||modified>at+3600000))
    return {...result,hash,status:"website-image-outdated"};
  return {...result,hash,modified,status:"website-verified",blob:new Blob([bytes],{type:"image/png"})};
}
