// Pure template rendering. No persistence, per-viewer cache, or extra network work.
export function zakoleComment(cm:number):string {
  if(cm<=3)return "Linia włosów nienaruszona";
  if(cm<=8)return "Pierwsze oznaki odwrotu";
  if(cm<=12)return "Zakole klasy premium";
  if(cm<=17)return "Poziom Vegety";
  if(cm<=23)return "Czoło przejmuje kontrolę";
  if(cm<=29)return "Linia włosów opuściła serwer";
  return "ZAKOLATHON WORLD RECORD";
}
export function renderZakole(template:string,user:string,random:()=>number=Math.random):string {
  if(!template.includes("{zakole_cm}")&&!template.includes("{zakole_comment}"))return template;
  const cm=Math.floor(random()*31);
  return template.replaceAll("{user}",()=>user.replace(/^@+/,""))
    .replaceAll("{zakole_cm}",()=>String(cm))
    .replaceAll("{zakole_comment}",()=>zakoleComment(cm));
}
