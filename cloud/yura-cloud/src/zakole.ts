// Pure template rendering. No persistence, per-viewer cache, or extra network work.
export type ZakoleRange = {min:number; max:number};
export function normalizeZakoleRange(value:unknown):ZakoleRange {
  if(value && typeof value==="object" && "min" in value && "max" in value) {
    const {min,max}=value;
    if(typeof min==="number" && typeof max==="number" && Number.isInteger(min) &&
       Number.isInteger(max) && min>=0 && min<=max && max<=100) return {min,max};
  }
  return {min:0,max:15};
}
export function zakoleComment(cm:number,range:ZakoleRange={min:0,max:15}):string {
  if(cm===range.max)return "ZAKOLATHON WORLD RECORD";
  const score=Math.floor((cm-range.min)*30/(range.max-range.min));
  if(score<=3)return "Linia włosów nienaruszona";
  if(score<=8)return "Pierwsze oznaki odwrotu";
  if(score<=12)return "Zakole klasy premium";
  if(score<=17)return "Poziom Vegety";
  if(score<=23)return "Czoło przejmuje kontrolę";
  return "Linia włosów opuściła serwer";
}
export function renderZakole(template:string,user:string,range?:ZakoleRange,random:()=>number=Math.random):string {
  if(!template.includes("{zakole_cm}")&&!template.includes("{zakole_comment}"))return template;
  const valid=normalizeZakoleRange(range);
  const cm=valid.min+Math.floor(random()*(valid.max-valid.min+1));
  return template.replaceAll("{user}",()=>user.replace(/^@+/,""))
    .replaceAll("{zakole_cm}",()=>String(cm))
    .replaceAll("{zakole_comment}",()=>zakoleComment(cm,valid));
}
