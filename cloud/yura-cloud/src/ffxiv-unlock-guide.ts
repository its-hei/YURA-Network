// Public, immutable output of the separate GitHub Actions renderer.
// This Worker does not render images or write any additional D1 rows.
const base="https://raw.githubusercontent.com/its-hei/YURA-Network/ffxiv-guides/";
export function selectUnlockGuide(title:string,manifest:any):string|undefined{
  const patch=title.match(/^Patch\s+(\d+\.\d+)\s+Notes(?:\s|$)/i)?.[1];
  if(!patch||!manifest||manifest.schema!==1)return undefined;
  const entry=manifest.patches?.[patch];
  if(!entry||entry.status!=="ready"||entry.version!==patch||!Number.isInteger(entry.panels)||entry.panels<1||
    typeof entry.path!=="string"||!new RegExp("^guides/"+patch.replace(".","\\.")+"/[a-f0-9]{16}\\.png$").test(entry.path))return undefined;
  return base+entry.path;
}
export async function guideForPatch(title:string,request:typeof fetch=fetch){
  if(!/^Patch\s+\d+\.\d+\s+Notes(?:\s|$)/i.test(title))return undefined;
  try{
    const response=await request(base+"manifest.json",{signal:AbortSignal.timeout(6000),redirect:"manual"});
    if(!response.ok)return undefined;
    const raw=await response.text();
    if(raw.length>200000)return undefined;
    return selectUnlockGuide(title,JSON.parse(raw));
  }catch{return undefined;}
}
