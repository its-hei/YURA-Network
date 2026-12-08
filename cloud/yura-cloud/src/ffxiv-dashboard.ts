// Four persistent, editable Discord messages: EVENT, FASHION, PATCH, DALAMUD.
// Every announcement's previous version goes into that message's history
// thread before the main message is edited. No daily no-news posts.
import type {LiveEvent} from "./ffxiv-events";
import {discordFfxivRequest} from "./ffxiv-discord-api.ts";
import {fashionPeriod,isCurrentFashion,reportWeek} from "./ffxiv-fashion-website.ts";
import {mergeDalamudStatus,normalizeDalamudStatus,type DalamudOfficialStatus} from "./ffxiv-dalamud-status.ts";

interface Env {DB:D1Database; DISCORD_BOT_TOKEN?:string}
export type SourceItem={source:string;id:string;title:string;url:string;date:number;image?:string;imageProxy?:string;guideImage?:string};
export type Sources={
  fashion?:SourceItem;patch?:SourceItem;dalamud?:SourceItem;events:LiveEvent[]|null;
};
export type BoardConfig={guildId:string;channelId:string;fashion:boolean;events:boolean;dalamud:boolean;lodestone:boolean};
type Category="event"|"fashion"|"patch"|"dalamud";
type Current={id:string;title:string;url:string;end?:number;image?:string;imageProxy?:string;guideImage?:string;expires?:number;
  fashionArchived?:boolean;otherEvents?:Current[];dalamudStatus?:DalamudOfficialStatus;dalamudStatusFresh?:boolean};
type Post={anchor:string;thread:string;current:Current|null;retiredId?:string;renderRevision?:number;pendingDelete?:string};
const RENDER_REVISION=14;
const ORDER:Category[]=["event","fashion","patch","dalamud"];
const LABEL:Record<Category,string>={
  event:"🎉 AKTUALNY EVENT",fashion:"👗 FASHION REPORT",
  patch:"⚔️ AKTUALNY PATCH",dalamud:"🟢 DALAMUD • WERSJA STABILNA"
};
// Distinct Discord embed stripes, with emoji fallbacks in plain text.
export const FFXIV_CARD_PALETTE:Record<Category,{color:number;marker:string}>={
  event:{color:0xF5A544,marker:"🟠"},
  fashion:{color:0xD976BD,marker:"🟣"},
  patch:{color:0x5CA9F5,marker:"🔵"},
  dalamud:{color:0x43C6A2,marker:"🟢"}
};
const LEGACY:Partial<Record<Category,string>>={
  fashion:"fashion",patch:"lodestone",dalamud:"dalamud"
};
const ID=/^\d{15,22}$/;
const NO_PINGS={parse:[]};
const keyFor=(cfg:BoardConfig,category:Category)=>"ffxiv_board_v3_"+cfg.guildId+"_"+cfg.channelId+"_"+category;
const canonical=(category:Category)=>"**"+LABEL[category]+"**";
const safe=(v:unknown,n=160)=>String(v??"").replace(/[\r\n]/g," ").slice(0,n);
function eventEndPoland(time?:number):string {
  if(!time||!Number.isFinite(time))return "termin nieznany";
  return new Intl.DateTimeFormat("pl-PL",{
    timeZone:"Europe/Warsaw",day:"numeric",month:"long",year:"numeric",
    hour:"2-digit",minute:"2-digit",hourCycle:"h23"
  }).format(new Date(time));
}
function fashionResetLabel(expires?:number):string {
  if(!expires || !Number.isFinite(expires))return "👗 Reset: termin nieznany";
  // Use Poland's wall clock time (winter/summer DST) rather than UTC or
  // Discord's viewer-dependent timestamp formatting.
  const pl=new Intl.DateTimeFormat("pl-PL",{
    timeZone:"Europe/Warsaw",day:"numeric",month:"long",year:"numeric",
    hour:"2-digit",minute:"2-digit",hourCycle:"h23"
  });
  return "👗 Reset: "+pl.format(new Date(expires));
}

// Discord can re-sign its own CDN media references when they are used inside
// embeds. Cloudflare Workers, however, are sometimes blocked (HTTP 403) from
// downloading the same attachment. Use an embed URL independently of upload.
export function publicFashionImageUrl(value:string):string {
  try {
    const u=new URL(value);
    if(u.protocol!=="https:")return "";
    const hosts=new Set(["cdn.discordapp.com","media.discordapp.net",
      "images-ext-1.discordapp.net","images-ext-2.discordapp.net",
      "fashionreportxiv.com"]);
    if(!hosts.has(u.hostname))return "";
    if(u.hostname!=="fashionreportxiv.com" &&
       !u.pathname.startsWith("/attachments/"))return "";
    if(!/\.(?:png|jpe?g|webp)$/i.test(u.pathname))return "";
    if(u.hostname!=="fashionreportxiv.com"){
      // Discord documentation recommends passing unsigned attachment paths
      // into embed image URLs; Discord refreshes the URL server-side.
      u.searchParams.delete("ex");
      u.searchParams.delete("is");
      u.searchParams.delete("hm");
    }
    return u.toString();
  }catch{return "";}
}

function validCurrent(v:any):v is Current {
  return !!v && typeof v.id==="string" && typeof v.title==="string" &&
    typeof v.url==="string" && /^https:\/\//.test(v.url);
}
async function getMeta(env:Env,key:string):Promise<string>{
  const r=await env.DB.prepare("SELECT value FROM meta WHERE key=?1").bind(key).first<{value:string}>();
  return String(r?.value??"");
}
async function putMeta(env:Env,key:string,value:string):Promise<void>{
  await env.DB.prepare("INSERT INTO meta(key,value) VALUES(?1,?2) ON CONFLICT(key) DO UPDATE SET value=excluded.value").bind(key,value).run();
}
const api=discordFfxivRequest;
async function loadPost(env:Env,cfg:BoardConfig,category:Category):Promise<Post|null>{
  try {
    const obj=JSON.parse(await getMeta(env,keyFor(cfg,category))||"null");
    if(obj && ID.test(obj.anchor) && ID.test(obj.thread) &&
      (obj.current===null || validCurrent(obj.current))) return obj as Post;
  }catch{}
  return null;
}
async function savePost(env:Env,cfg:BoardConfig,category:Category,value:Post):Promise<void>{
  await putMeta(env,keyFor(cfg,category),JSON.stringify(value));
}
function nextTuesdayResetUTC(time:number):number {
  const d=new Date(time), next=new Date(Date.UTC(d.getUTCFullYear(),d.getUTCMonth(),d.getUTCDate(),8));
  const days=(2-next.getUTCDay()+7)%7;
  next.setUTCDate(next.getUTCDate()+days);
  if(next.getTime()<=time)next.setUTCDate(next.getUTCDate()+7);
  return next.getTime();
}
function toCurrent(category:Category,item:SourceItem|LiveEvent|undefined,at:number):Current|null{
  if(!item)return null;
  if(category==="event"){
    const e=item as LiveEvent;
    if(!Number.isFinite(e.start)||!Number.isFinite(e.end)||e.end<=at||e.start>at)return null;
    return {id:e.url+"-"+e.start+"-"+e.end,title:e.title,url:e.url,end:e.end,...(e.image?{image:e.image}:{})};
  }
  const x=item as SourceItem;
  return {id:x.id,title:x.title,url:x.url,
    ...(category==="fashion"?{expires:nextTuesdayResetUTC(at)}:{}),
    ...(x.image?{image:x.image}:{}),
    ...(x.imageProxy?{imageProxy:x.imageProxy}:{}),
    ...(x.guideImage?{guideImage:x.guideImage}:{})};
}
// The event post stores ALL verified active events in its single existing D1
// record. Previous single-event records remain valid without a migration.
function eventItems(current:Current|null):Current[]{
  if(!current)return [];
  return [current,...(Array.isArray(current.otherEvents)?current.otherEvents:[])]
    .filter(validCurrent)
    .map(x=>({id:x.id,title:x.title,url:x.url,...(x.end?{end:x.end}:{}),
      ...(x.image?{image:x.image}:{})}));
}
export function activeEventSet(events:LiveEvent[],previous:Current|null,at=Date.now()):Current|null{
  const byUrl=new Map<string,Current>();
  // An announcement can disappear from the latest Topics feed while its
  // verified official end date is still in the future. Keep it until then.
  for(const old of eventItems(previous))
    if(old.end && old.end>at)byUrl.set(old.url,old);
  for(const live of events){
    const value=toCurrent("event",live,at);
    if(value)byUrl.set(value.url,value); // Fresh official dates win.
  }
  const ordered=[...byUrl.values()].sort((a,b)=>
    (a.end||Infinity)-(b.end||Infinity)||a.url.localeCompare(b.url));
  const [first,...remaining]=ordered;
  return first?{...first,...(remaining.length?{otherEvents:remaining}:{})}:null;
}
export function renderFfxivCardText(category:Category,x:Current|null):string {
  const header=FFXIV_CARD_PALETTE[category].marker+" "+canonical(category);
  // Discord may suppress rich embeds due to permissions or client settings.
  // All essential information MUST be in regular content, not embed-only.
  if(!x){
    return header+"\n_"+(
      category==="event"?"Brak potwierdzonego trwającego eventu.":
      category==="fashion"?"Oczekujemy na następny Fashion Report.":
      category==="patch"?"Czekamy na oficjalne patch notes.":
      "Nie udało się ustalić stabilnej wersji.")+"_";
  }
  const title=safe(x.title,170).replace(/[*\x60]/g,"");
  const link=(label:string)=>"["+label+"]("+x.url+")";
  const date=(time?:number)=>time&&Number.isFinite(time)
    ? "<t:"+Math.floor(time/1000)+":f>":"brak terminu";
  switch(category){
    case "event":
      // The official link is already clickable in the embedded card below.
      // No duplicated title or plain-text header above the cards.
      return "";
    case "fashion":
      // Plain bot content can display a masked link as raw Markdown;
      // the real clickable link is the Fashion embed's title+URL.
      return "";
    case "patch":
      // As with Event and Fashion, the blue embed title is already a direct
      // clickable Lodestone link. Do not repeat it as plain bot text above.
      return "";
    case "dalamud":
      // The green linked embed has the stable version and information links.
      // No duplicated Markdown or technical distribution URL above it.
      return "";
  }
}
const textFor=renderFfxivCardText;

function embedsFor(category:Category,x:Current|null):unknown[]{
  if(!x)return [];
  // One native embedded preview per concurrently active event, all in the
  // same EVENT message. Discord supports up to 10 embeds per message.
  // If more than 10 are verified, the final embed lists the remaining ones
  // with their official links and deadlines rather than hiding events.
  if(category==="event" && x.otherEvents?.length){
    const items=eventItems(x);
    const detailed=items.slice(0,items.length<=10?10:9);
    const embeds=detailed.map(item=>embedsFor("event",item)[0]);
    if(items.length>10) {
      const others=items.slice(9).map(item=>
        "• ["+safe(item.title,90).replace(/[\\[\\]()*]/g,"")+"]("+item.url+")"+
        " • do "+eventEndPoland(item.end));
      embeds.push({
        color:FFXIV_CARD_PALETTE.event.color,
        title:"Pozostałe aktywne wydarzenia",
        description:others.join("\n").slice(0,3900)
      });
    }
    return embeds;
  }
  const source:Record<Category,string>={
    event:"Lodestone • wydarzenia",fashion:"Fashion Reporter • Discord",
    patch:"Lodestone • patch notes",dalamud:"Dalamud Distribution"
  };
  const at=(time?:number)=>time&&Number.isFinite(time)?"<t:"+Math.floor(time/1000)+":f>":"";
  let title=safe(x.title,180);
  let description="";
  switch(category){
    case "event":
      // Restore the former official Lodestone preview and its optional art.
      if(/FFXVI|Final Fantasy XVI/i.test(title)&&/Crossover Event Returns/i.test(title))
        title="The Path Infernal • FFXIV × FFXVI";
      description="**Trwa teraz** • koniec: "+eventEndPoland(x.end)+
        (x.end?" • <t:"+Math.floor(x.end/1000)+":R>":"");
      if(x.url.includes("/ffxvi/")||/FFXVI|Final Fantasy XVI/i.test(x.title))
        description+="\nNagrody: Torgal (mount), Metian Attire, Torgal Pup.";
      break;
    case "fashion":
      title=fashionResetLabel(x.expires);
      description="";
      break;
    case "patch":
      description="Oficjalne informacje o aktualizacji FFXIV."+(x.guideImage?"\nUnlock Guide • nowe aktywności i wymagania.":"");
      break;
    case "dalamud": {
      const status=x.dalamudStatus?normalizeDalamudStatus(x.dalamudStatus):undefined;
      const servers=status?.servers==="available"?"🟢 Dostępne":
        status?.servers==="unavailable"?"🔴 Niedostępne":"⚪ Niepotwierdzone";
      const plugins=status?.state==="available"?"🟢 Przywrócone":
        status?.state==="unavailable"?"🔴 Niedostępne":
        status?.state==="working"?"🟡 Trwa weryfikacja":"⚪ Brak potwierdzonego statusu";
      title=status?.patch?"Dalamud • Patch "+status.patch:"Dalamud • status pluginów";
      const summary=status?.servers==="unavailable"?"Trwa przerwa techniczna.":
        status?.state==="available"?"Uruchom ponownie grę przez XIVLauncher, aby aktywować pluginy.":
        status?.servers==="available"?"Można już logować się do gry. Pluginy nie zostały jeszcze przywrócone.":
        status?.state==="unavailable"?"Pluginy są niedostępne.":status?.state==="working"?"Trwa sprawdzanie kompatybilności pluginów.":"";
      description="**Serwery:** "+servers+"\n**Pluginy:** "+plugins+
        (summary?"\n\n"+summary:"")+
        (status?"\n\n**Ostatni komunikat:** "+at(status.at):"");
      break;
    }
  }
  const embed:any={
    color:category==="dalamud"&&(x.dalamudStatus?.state==="unavailable"||x.dalamudStatus?.servers==="unavailable")?0xED4245:
       category==="dalamud"&&x.dalamudStatus?.state==="working"?0xF0B232:
       category==="dalamud"&&x.dalamudStatus?.state==="available"?0x23A55A:
       FFXIV_CARD_PALETTE[category].color,title,
    url:category==="fashion"?"https://fashionreportxiv.com/":
      category==="dalamud"?(x.dalamudStatus?.sourceUrl||"https://dalamud.dev/faq/updates/"):x.url,
    ...(description.trim()?{description:description.trim()}:{}),
    ...(category==="fashion"?{}:{footer:{text:category==="dalamud"?
      "Ogłoszenia XIVLauncher & Dalamud • Discord": "Źródło: "+source[category]}})
  };
  if(x.image){
    try {
      const img=new URL(x.image);
      if(img.protocol==="https:"&&(
        (category==="fashion"&&(
          img.hostname==="fashionreportxiv.com" ||
          ["cdn.discordapp.com","media.discordapp.net","images-ext-1.discordapp.net","images-ext-2.discordapp.net"].includes(img.hostname)
        ))||
        ((category==="event"||category==="patch")&&/(?:^|\.)finalfantasyxiv\.com$/.test(img.hostname))))
        embed.image={url:category==="fashion"?publicFashionImageUrl(x.image)||img.toString():img.toString()};
    }catch{}
  }
  if(category==="patch"&&x.guideImage&&/^https:\/\/raw\.githubusercontent\.com\/its-hei\/YURA-Network\/ffxiv-guides\/guides\/\d+\.\d+\/[a-f0-9]{16}\.png$/.test(x.guideImage)){
    embed.image={url:x.guideImage};
  }
  // Linked reset title and attached infographic render as a single card.
  return [embed];
}
export const renderFfxivCardEmbeds=embedsFor;
function changed(a:Current|null,b:Current|null):boolean{
  // A new or finished event requires an update even when the lead event has
  // not changed. Stable order and IDs prevent duplicate Discord PATCH calls.
  return a?.id!==b?.id || a?.url!==b?.url ||
    // Image improvements on the SAME official article are presentation-only
    // changes. A transient page fetch failure must not remove existing art.
    (!!b?.image && a?.image!==b.image) ||
    a?.dalamudStatus?.messageId!==b?.dalamudStatus?.messageId ||
    a?.dalamudStatusFresh!==b?.dalamudStatusFresh ||
    JSON.stringify(a?.otherEvents?.map(x=>x.id)||[])!==JSON.stringify(b?.otherEvents?.map(x=>x.id)||[]);
}
async function ensurePost(env:Env,cfg:BoardConfig,cat:Category,existing:any[]):Promise<Post>{
  const saved=await loadPost(env,cfg,cat);
  // Saved post/thread snowflakes are stable. Do not re-fetch eight objects
  // on every check: Discord's per-channel GET bucket is shared with other
  // operations and repeatedly hit HTTP 429. A failed edit/archival still
  // surfaces an error without creating duplicate posts.
  if(saved)return saved;
  const found=existing.find(m=>m.author?.bot===true && (
    String(m.content??"").startsWith(canonical(cat)) ||
    String(m.content??"").startsWith(FFXIV_CARD_PALETTE[cat].marker+" "+canonical(cat)) ||
    (cat==="fashion" && (
      /^\[👗 Reset: /.test(String(m.content??"")) ||
      (Array.isArray(m.embeds) && m.embeds.some((e:any)=>
        /^👗 Reset: /.test(String(e?.title??""))))
    ))
  ));
  const anchor=found?.id;
  let id=ID.test(String(anchor??""))?String(anchor):"";
  if(!id){
    const created=await api(env,"channels/"+cfg.channelId+"/messages","POST",{
      content:canonical(cat)+"\nŁadowanie aktualnych danych…",allowed_mentions:NO_PINGS
    });
    id=String(created?.id??"");
    if(!ID.test(id))throw new Error("Discord did not return "+cat+" message id");
  }
  let thread="";
  try{
    const t=await api(env,"channels/"+id);
    if([11,12].includes(Number(t.type)) && t.parent_id===cfg.channelId) thread=String(t.id);
  }catch{}
  if(!ID.test(thread)){
    const created=await api(env,"channels/"+cfg.channelId+"/messages/"+id+"/threads","POST",{
      name:"📁 "+LABEL[cat]+" — historia",auto_archive_duration:1440
    });
    thread=String(created?.id??"");
  }
  if(!ID.test(thread))throw new Error("Discord did not return "+cat+" history thread");
  // An existing state already returned above; a genuinely new post has
  // no previous content to archive.
  const state:Post={anchor:id,thread,current:null};
  await savePost(env,cfg,cat,state);
  return state;
}

// Upload a permanent copy of a Fashion infographic to the Discord post.
// A native attachment displays even if rich link embeds are suppressed and
// avoids expiring signed source URLs in archived weekly reports.
const FASHION_IMAGE_HOSTS=new Set([
  "fashionreportxiv.com","www.fashionreportxiv.com",
  "cdn.discordapp.com","media.discordapp.net",
  "images-ext-1.discordapp.net","images-ext-2.discordapp.net"
]);
async function downloadFashionImage(url:string, weekStart?:number, verifiedWeek=false):
Promise<{blob:Blob;filename:string}> {
  const uri=new URL(url);
  if(uri.protocol!=="https:" || !FASHION_IMAGE_HOSTS.has(uri.hostname))
    throw new Error("Image host is not an approved Fashion source");
  // Cloudflare Workers supports only redirect:"follow" or "manual".
  // redirect:"error" rejects BEFORE the HTTP request is even made,
  // which previously broke ALL Fashion images (including publisher).
  // Follow at most two redirects, each restricted to our image hosts.
  let target=uri;
  let response:Response|undefined;
  for(let hop=0;hop<3;hop++){
    response=await fetch(target.toString(),{
      headers:{accept:"image/png,image/jpeg,image/webp"},
      redirect:"manual",
      signal:AbortSignal.timeout(8000)
    });
    if(response.status<300 || response.status>=400)break;
    const location=response.headers.get("location");
    if(!location || hop===2)throw new Error("Fashion image redirect could not be validated");
    const next=new URL(location,target);
    if(next.protocol!=="https:" || !FASHION_IMAGE_HOSTS.has(next.hostname))
      throw new Error("Fashion image redirect to unapproved host");
    target=next;
  }
  if(!response)throw new Error("Fashion source request was not performed");
  if(!response.ok)throw new Error("Fashion image "+uri.hostname+" HTTP "+response.status);
  const mime=(response.headers.get("content-type")||"").split(";")[0].trim().toLowerCase();
  const extension=mime==="image/png"?"png":mime==="image/jpeg"?"jpg":mime==="image/webp"?"webp":"";
  if(!extension)throw new Error("Fashion source did not return a supported image");
  if(weekStart!==undefined) {
    // Fallback uses this same publisher's public guide, but ONLY when its
    // HTTP last-modified date confirms it belongs to this current week.
    // Never show a stale Week 459 solution as Week 460.
    const modified=Date.parse(response.headers.get("last-modified")||"");
    if(Number.isFinite(modified)){
      if(modified<weekStart || modified>Date.now()+86400000)
        throw new Error("Publisher Last-Modified shows an outdated weekly guide");
    }else if(!verifiedWeek){
      throw new Error("Publisher date missing and report week not verified");
    }
  }
  const length=Number(response.headers.get("content-length")||0);
  if(length>8*1024*1024)throw new Error("Fashion image exceeds 8 MB");
  const bytes=await response.arrayBuffer();
  if(bytes.byteLength<9000 || bytes.byteLength>8*1024*1024)
    throw new Error("Fashion image has invalid size");
  return {blob:new Blob([bytes],{type:mime}),filename:"fashion-report."+extension};
}
// The Fashion Reporter art for week 460 is independently confirmed on
// fashionreportxiv.com/hint.png for 21 November 2026. New Friday reports
// must agree with the current Tuesday-reset week before the public image
// is allowed as a backup. Never assume an old guide is a new one.
const WEEK_460_RESET=Date.UTC(2026,10,24,8);
const WEEK_MS=7*86400000;
function verifiedReportWeek(reportId:string,expires?:number):number|null {
  if(!expires)return null;
  const delta=(expires-WEEK_460_RESET)/WEEK_MS;
  if(!Number.isInteger(delta) || delta<0)return null;
  const currentWeek=460+delta;
  const weekMatch=/^discord-fashion-week-(\d{3,4})$/.exec(reportId);
  if(weekMatch)return Number(weekMatch[1])===currentWeek?currentWeek:null;
  // One and only one manually introduced initial report: Week 460.
  if(currentWeek===460 && /^discord-fashion-manual-\d{15,22}$/.test(reportId)
      && Date.now()<WEEK_460_RESET)return 460;
  return null;
}
async function digestImage(blob:Blob):Promise<string>{
  const bytes=await blob.arrayBuffer();
  const digest=await crypto.subtle.digest("SHA-256",bytes);
  return Array.from(new Uint8Array(digest)).map(b=>b.toString(16).padStart(2,"0")).join("");
}
type FashionDownload={blob:Blob;filename:string;publisherWeek?:number;publisherHash?:string};
async function fashionAttachment(env:Env,url:string,expires?:number,proxyUrl?:string,
  reportId=""):Promise<FashionDownload> {
  try{return await downloadFashionImage(url);}
  catch(originalError:any){
    // The Discord media proxy often has different edge access from the
    // signed CDN URL. It is sourced from the same attachment in Discord API.
    if(proxyUrl && proxyUrl!==url){
      try{return await downloadFashionImage(proxyUrl);}
      catch {/* continue to verified publisher fallback */}
    }
    const src=publicFashionImageUrl(url);
    if(!src || !new URL(src).hostname.endsWith("discordapp.com") &&
       !new URL(src).hostname.endsWith("discordapp.net"))throw originalError;
    // Cloudflare Workers cannot always read Discord's attachment CDN even
    // when Discord itself displays it. If the same publisher's public
    // weekly PNG is provably current, use that image as a last-resort
    // native attachment; this does not affect week detection or source ID.
    if(!expires)throw originalError;
    const beginning=expires-7*86400000;
    const verifiedWeek=verifiedReportWeek(reportId,expires);
    try {
      const backup=await downloadFashionImage(
        "https://fashionreportxiv.com/hint.png",beginning,verifiedWeek!==null);
      if(verifiedWeek!==null){
        const hash=await digestImage(backup.blob);
        const lastRaw=await getMeta(env,"ffxiv_fashion_publisher_backup_last_v1");
        let last:{week:number;hash:string}|null=null;
        try{last=JSON.parse(lastRaw||"null");}catch{}
        if(last && last.week!==verifiedWeek && last.hash===hash)
          throw new Error("Backup image is unchanged from previous Fashion week");
        return {...backup,publisherWeek:verifiedWeek,publisherHash:hash};
      }
      return backup;
    } catch(fallbackError:any) {
      throw new Error("Discord source unavailable ("+
        String(originalError?.message||originalError).slice(0,60)+
        "); current-week image backup unavailable ("+
        String(fallbackError?.message||fallbackError).slice(0,80)+")");
    }
  }
}

type DiscordCardPayload={content:string;embeds:unknown[];allowed_mentions:{parse:never[]};attachments?:unknown[]};
export async function deliverCard(
  env:Env,path:string,method:"PATCH"|"POST",category:Category,x:Current|null,
  warnings:string[],oldMessage?:any,archive=false
):Promise<boolean>{
  const content=(archive?"📁 Poprzednia informacja\n":"")+textFor(category,x);
  const payload:DiscordCardPayload={content,embeds:embedsFor(category,x),
    allowed_mentions:NO_PINGS,attachments:[]};
  if(category==="fashion" && x?.image){
    // For a layout-only migration, reuse a previously uploaded file when
    // possible. Discord requires listing retained attachments on message edits.
    const oldAttachment=Array.isArray(oldMessage?.attachments)
      ? oldMessage.attachments.find((a:any)=>String(a.filename||"").startsWith("fashion-report."))
      : null;
    if(method==="PATCH" && oldAttachment?.id){
      payload.attachments=[{id:String(oldAttachment.id),filename:String(oldAttachment.filename)}];
      const rich=payload.embeds[0] as any;
      // Reuse the native attachment inside the linked embed: one image only.
      if(rich)rich.image={url:"attachment://"+String(oldAttachment.filename)};
      await api(env,path,method,payload);
      return true;
    }
    try{
      const image=await fashionAttachment(env,x.image,x.expires,x.imageProxy,x.id);
      const multipart=new FormData();
      const rich=payload.embeds[0] as any;
      if(rich)rich.image={url:"attachment://"+image.filename};
      payload.attachments=[{id:0,filename:image.filename,description:"Fashion Report • rozwiązanie tygodnia"}];
      multipart.append("payload_json",JSON.stringify(payload));
      multipart.append("files[0]",image.blob,image.filename);
      const response=await api(env,path,method,multipart);
      let attachments=Array.isArray(response?.attachments)?response.attachments:[];
      if(!attachments.length && method==="PATCH"){
        // The edit can be applied even when Discord's response omits the
        // attachment list. Verify it before considering the upload failed.
        const live=await api(env,path);
        attachments=Array.isArray(live?.attachments)?live.attachments:[];
      }
      if(!attachments.some((a:any)=>String(a.filename||"").startsWith("fashion-report.")))
        throw new Error("Discord did not confirm the attached infographic");
      // Successful Discord upload is independent of whether D1 can write
      // diagnostics: never roll back an uploaded file due to D1 errors.
      try{
        if(image.publisherWeek!==undefined && image.publisherHash)
          await putMeta(env,"ffxiv_fashion_publisher_backup_last_v1",
            JSON.stringify({week:image.publisherWeek,hash:image.publisherHash}));
        await putMeta(env,"ffxiv_fashion_media_status_v1",
          "OK • plik "+image.filename+" zapisany w wiadomości Discorda");
      }catch{/* Do not remove a successfully uploaded image. */}
      return true;
    }catch(e:any){
      // Discord's CDN often rejects direct Cloudflare Worker downloads with
      // HTTP 403. Keep the full original art referenced by the embed as an
      // UNSIGNED Discord CDN URL, and provide a clickable image link in the
      // message body. Do not replace a successfully uploaded attachment with
      // a JSON PATCH just because its response omitted attachment metadata.
      const reason="fashion attachment: "+String(e?.message||e).slice(0,175);
      warnings.push(reason);
      try{await putMeta(env,"ffxiv_fashion_media_status_v1",reason);}
      catch{/* Preserve the original Discord error for the API caller. */}
      payload.embeds=embedsFor(category,x);
      payload.attachments=[];
      await api(env,path,method,payload);
      return false;
    }
  }
  await api(env,path,method,payload);
  return true;
}

async function threadWrite(env:Env,threadId:string,category:Category,old:Current,warnings:string[]):Promise<void>{
  const t=await api(env,"channels/"+threadId);
  if(t.thread_metadata?.archived){
    if(t.thread_metadata?.locked)throw new Error("Archive thread locked: "+category);
    await api(env,"channels/"+threadId,"PATCH",{archived:false});
  }
  await deliverCard(env,"channels/"+threadId+"/messages","POST",category,old,warnings,undefined,true);
}
async function rollover(env:Env,cfg:BoardConfig,cat:Category,post:Post,fresh:Current|null,warnings:string[]=[]):Promise<boolean>{
  if(!changed(post.current,fresh)) {
    // After the compact layout was reconciled once, unchanged news requires
    // zero Discord API calls. In particular, no request is made at 10:00
    // just to redisplay already-current Fashion, Patch or Dalamud data.
    if(post.renderRevision===RENDER_REVISION)return false;
    const displayed=await api(env,"channels/"+cfg.channelId+"/messages/"+post.anchor);
    const wanted=textFor(cat,post.current);
    const expectedEmbeds=embedsFor(cat,post.current);
    const actualEmbeds=Array.isArray(displayed.embeds)?displayed.embeds:[];
    // Recover missing/unreadable preview images, and convert old long raw
    // links into the compact one-embed layout exactly once.
    const hasCurrentEmbed=expectedEmbeds.length===actualEmbeds.length &&
      expectedEmbeds.every((wanted:any,i:number)=>
        actualEmbeds[i]?.title===wanted?.title &&
        actualEmbeds[i]?.description===wanted?.description &&
        Number(actualEmbeds[i]?.color)===Number(wanted?.color) &&
        (!wanted?.image || !!actualEmbeds[i]?.image)
      );
    const hasFashionAttachment=cat!=="fashion" || !post.current?.image ||
      (Array.isArray(displayed.attachments) &&
       displayed.attachments.some((a:any)=>String(a.filename||"").startsWith("fashion-report.")));
    // A colored rich embed alone is not evidence that the source image
    // exists on Discord; require a native attachment as well.
    if(displayed.content!==wanted || !hasCurrentEmbed ||
       actualEmbeds.length!==expectedEmbeds.length || !hasFashionAttachment){
      const imageOK=await deliverCard(env,"channels/"+cfg.channelId+"/messages/"+post.anchor,
        "PATCH",cat,post.current,warnings,displayed);
      await savePost(env,cfg,cat,{...post,current:fresh,renderRevision:imageOK?RENDER_REVISION:0});
      return true;
    }
    await savePost(env,cfg,cat,{...post,current:fresh,renderRevision:RENDER_REVISION});
    return false;
  }
  const old=post.current;
  if(old && !((cat==="patch"||cat==="dalamud")&&fresh&&old.id===fresh.id&&old.url===fresh.url)){
    // The patch banner is allowed to arrive after publication. Updating the
    // same Patch's artwork is NOT a new patch and must not archive it.
    // Only events that ACTUALLY ended leave the active panel. Adding a new
    // event must never archive another still-active event.
    const stillActive=new Set(cat==="event"?eventItems(fresh).map(x=>x.id):[]);
    const retired=cat==="event"
      ?eventItems(old).filter(item=>!stillActive.has(item.id))
      :[old];
    for(const previous of retired){
      const archivedKey=keyFor(cfg,cat)+"_archived_"+encodeURIComponent(previous.id).slice(0,300);
      // Swapping Fashion's artwork is not a new completed weekly report.
      const sameWeekSourceSwitch=cat==="fashion" && !!fresh &&
        previous.id.startsWith("image-sha256-") && fresh.id.startsWith("discord-fashion-");
      if(!sameWeekSourceSwitch && await getMeta(env,archivedKey)!=="1"){
        await threadWrite(env,post.thread,cat,previous,warnings);
        await putMeta(env,archivedKey,"1");
      }
    }
  }
  const imageOK=await deliverCard(env,"channels/"+cfg.channelId+"/messages/"+post.anchor,
    "PATCH",cat,fresh,warnings);
  const next={...post,current:fresh,renderRevision:imageOK?RENDER_REVISION:0,
    ...(cat==="fashion" && old && !fresh?{retiredId:old.id}:{})};
  await savePost(env,cfg,cat,next);
  return true;
}
async function oldAnchors(env:Env,cfg:BoardConfig,cat:Category,post:Post):Promise<void>{
  // A cautious migration from the previous 3-message layout. Only bot-owned
  // old-category anchor messages are candidates. Never touch other messages
  // or a thread with user discussion.
  const legacyCat=LEGACY[cat];
  if(!legacyCat)return;
  const key="ffxiv_news_archive_v1_"+cfg.guildId+"_"+cfg.channelId+"_"+legacyCat;
  const finished="ffxiv_board_v3_legacy_finished_"+cfg.channelId+"_"+legacyCat;
  if(await getMeta(env,finished)==="1")return;
  let old:{anchor:string;thread:string}|null=null;
  try{old=JSON.parse(await getMeta(env,key)||"null");}catch{}
  if(!old || !ID.test(String(old.anchor))||old.anchor===post.anchor){
    await putMeta(env,finished,"1");return;
  }
  try{
    const m=await api(env,"channels/"+cfg.channelId+"/messages/"+old.anchor);
    const prefixes:Record<string,string>={
      fashion:"**👗 FASHION REPORT • AKTUALNE**",
      dalamud:"**🟢 DALAMUD • STABLE**",
      lodestone:"**⚔️ FINAL FANTASY XIV • AKTUALNOŚCI**"
    };
    if(!m.author?.bot || !String(m.content??"").startsWith(prefixes[legacyCat]))return;
    const own=await api(env,"users/@me");
    if(m.author.id!==own.id)return;

    // Copy history backwards until there are no more records. Cap at 500 to
    // prevent accidental mass migration; leave the old thread intact if a
    // community member has replied or anything is incomplete.
    const collected:any[]=[];
    let before="";
    for(let page=0;page<6;page++){
      const messages:any=await api(env,"channels/"+old.thread+"/messages?limit=100"+(before?"&before="+before:""));
      if(!Array.isArray(messages))throw new Error("History messages unavailable");
      collected.push(...messages);
      if(messages.some((x:any)=>x.author?.id!==own.id))return;
      if(messages.length<100)break;
      before=String(messages[messages.length-1].id);
      if(page===5)return;
    }
    for(const item of collected.reverse()){
      const sentKey="ffxiv_board_v3_migrated_"+cat+"_"+String(item.id);
      if(await getMeta(env,sentKey)==="1")continue;
      const attachments=(item.attachments||[]).map((a:any)=>String(a.url||"")).filter((x:string)=>/^https:\/\//.test(x));
      const embeds=(item.embeds||[]).map((a:any)=>String(a.image?.url||"")).filter((x:string)=>/^https:\/\//.test(x));
      const lines=["📁 Poprzednia historia ("+LABEL[cat]+")",
        String(item.content||"").slice(0,1200),...attachments,...embeds];
      const t=await api(env,"channels/"+post.thread);
      if(t.thread_metadata?.archived)await api(env,"channels/"+post.thread,"PATCH",{archived:false});
      await api(env,"channels/"+post.thread+"/messages","POST",{content:lines.join("\n").slice(0,1900),allowed_mentions:NO_PINGS});
      await putMeta(env,sentKey,"1");
    }
    // Preserve an old main post if it contained actual news. Placeholder
    // messages contain no history and are safe to replace.
    const body=String(m.content??"");
    if(!body.includes("Nowe wiadomości pojawią się w tym poście.")){
      const t=await api(env,"channels/"+post.thread);
      if(t.thread_metadata?.archived)await api(env,"channels/"+post.thread,"PATCH",{archived:false});
      await api(env,"channels/"+post.thread+"/messages","POST",{
        content:"📁 Poprzednia informacja\n"+body.slice(0,1800),allowed_mentions:NO_PINGS
      });
    }
    await api(env,"channels/"+cfg.channelId+"/messages/"+old.anchor,"DELETE");
    await putMeta(env,finished,"1");
  }catch{
    // On any permission, rate-limit or archival error, preserve the old
    // anchor/thread unchanged instead of risking lost history.
  }
}

// Remove ONLY the obsolete, EMPTY bot placeholders from the old three-card
// layout. This is not bulk message deletion: real news, human discussions
// and threads with any content are preserved. Discord has no move API.
async function cleanupLegacyPlaceholders(env:Env,cfg:BoardConfig,visible:any[],posts:Partial<Record<Category,Post>>):Promise<number> {
  const currentAnchors=new Set(Object.values(posts).filter(Boolean).map(p=>p!.anchor));
  const legacyTitles=[
    "**👗 FASHION REPORT • AKTUALNE**",
    "**🟢 DALAMUD • STABLE**",
    "**⚔️ FINAL FANTASY XIV • AKTUALNOŚCI**"
  ];
  const candidates=visible.filter(m=>{
    const content=String(m?.content??"");
    return m?.author?.bot===true && !currentAnchors.has(String(m.id)) &&
      legacyTitles.some(prefix=>content.startsWith(prefix)) &&
      content.includes("Nowe wiadomości pojawią się w tym poście.") &&
      content.includes("Historia jest zapisywana w wątku.") &&
      !/https?:\/\//i.test(content) && content.length<600 &&
      !(m.attachments||[]).length && !(m.embeds||[]).length;
  });
  if(!candidates.length)return 0;
  const self=await api(env,"users/@me");
  let removed=0;
  for(const m of candidates.slice(0,6)) {
    if(m.author?.id!==self.id || !ID.test(String(m.id)))continue;
    // Thread IDs equal their starter message snowflake when created from a
    // regular message. If any replies exist, leave the entire old post intact.
    let thread:any=null;
    try {
      thread=await api(env,"channels/"+m.id);
    }catch(e:any){
      if(!String(e?.message??"").includes("HTTP 404"))continue;
    }
    if(thread && [11,12].includes(Number(thread.type))) {
      try {
        const history:any=await api(env,"channels/"+m.id+"/messages?limit=100");
        // Even bot-only real history must never be discarded.
        if(!Array.isArray(history) ||
           history.some((x:any)=>x.type!==21 && x.id!==m.id))continue;
      }catch{continue;}
    }
    try {
      await api(env,"channels/"+cfg.channelId+"/messages/"+m.id,"DELETE");
      removed++;
    }catch{/* Unavailable deletion permission: leave it alone. */}
  }
  return removed;
}

export async function updateFourPosts(env:Env,cfg:BoardConfig,src:Sources,opts?:{preview?:boolean}):
Promise<{updated:number;changes:string[];errors:string[]}>{
  if(!ID.test(cfg.channelId)||!ID.test(cfg.guildId))throw new Error("Discord news channel not configured");
  const at=Date.now();
  const events=src.events;
  const expected:Record<Category,Current|null|undefined>={
    event:cfg.events?undefined:null,
    fashion:undefined,
    patch:cfg.lodestone?toCurrent("patch",src.patch,at):undefined,
    dalamud:cfg.dalamud?toCurrent("dalamud",src.dalamud,at):undefined
  };
  // Read the large message list only for first-time setup and one-time
  // migration. Once four posts exist and migration is done, do not poll it.
  const cleanupKey="ffxiv_board_v3_cleanup_done_"+cfg.guildId+"_"+cfg.channelId;
  const cleanupPending=await getMeta(env,cleanupKey)!=="1";
  const cached=await Promise.all(ORDER.map(cat=>loadPost(env,cfg,cat)));
  const needsDiscovery=cached.some(post=>post===null) || cleanupPending;
  const currentList:any=needsDiscovery
    ? await api(env,"channels/"+cfg.channelId+"/messages?limit=100"):[];
  if(!Array.isArray(currentList))throw new Error("Discord channel cannot be read");
  const posts:Partial<Record<Category,Post>>={};
  const errors:string[]=[];
  // Send top-to-bottom in this exact sequence only on the initial migration.
  for(const cat of ORDER){
    try{posts[cat]=await ensurePost(env,cfg,cat,currentList);}
    catch(e:any){errors.push(cat+" setup: "+String(e?.message||e));}
  }
  if(cfg.fashion){
    const post=posts.fashion;
    const live=src.fashion;
    if(post){
      const existing=post.current;
      if(live){
        if(existing?.id===live.id){
          expected.fashion=existing?.expires && existing.expires<=at?null:{
            ...existing,
            // Refresh Discord's short-lived signed CDN URL without marking
            // a new Fashion week or creating an archived duplicate.
            image:live.image||existing.image,
            imageProxy:live.imageProxy||existing.imageProxy
          };
        }else if(post.retiredId===live.id){
          // The source may serve last week's PNG for days after reset.
          expected.fashion=null;
        }else{
          expected.fashion=toCurrent("fashion",live,at);
        }
      }else if(existing?.expires && existing.expires<=at){
        expected.fashion=null;
      }
    }
  }
  if(cfg.events){
    // Include every verified active event plus those still active according
    // to previously confirmed end dates, even after they leave the RSS feed.
    if(events!==null)expected.event=activeEventSet(events,posts.event?.current||null,at);
    else if(posts.event?.current){
      const remaining=activeEventSet([],posts.event.current,at);
      if(changed(posts.event.current,remaining))expected.event=remaining;
    }
  }
  if(cfg.dalamud && posts.dalamud?.current && expected.dalamud &&
    posts.dalamud.current.id===expected.dalamud.id)
    expected.dalamud={...expected.dalamud,
      dalamudStatus:posts.dalamud.current.dalamudStatus,
      dalamudStatusFresh:posts.dalamud.current.dalamudStatusFresh};
  const changes:string[]=[];
  for(const cat of ORDER){
    const post=posts[cat];
    if(!post)continue;
    // On a renderer upgrade, rehydrate each existing message from D1 even
    // when no newly forwarded source message is available. In particular
    // Fashion previously remained a header forever when its source cursor
    // had already consumed Week 460.
    const fresh=expected[cat]===undefined && post.renderRevision!==RENDER_REVISION
      ? post.current : expected[cat];
    if(fresh===undefined)continue; // Failed source: preserve current news.
    try{
      const edited=await rollover(env,cfg,cat,post,fresh,errors);
      if(edited)changes.push(cat);
    }catch(e:any){errors.push(cat+" update: "+String(e?.message||e));}
  }
  // Preserve the latest verified announcement during daily version checks.
  // A NEW stable version intentionally clears an old patch's status: it
  // cannot be assumed compatible until official confirmation.
  // Only migrate legacy bot-owned category anchors after all four canonical
  // messages exist, leaving anything unrecognized untouched.
  for(const cat of ["fashion","patch","dalamud"] as const)
    if(posts[cat])await oldAnchors(env,cfg,cat,posts[cat]!);
  // Only remove true, empty placeholders from the older layout once all
  // four permanent card messages exist. Preserve any posts with history.
  if(cleanupPending && ORDER.every(cat=>Boolean(posts[cat]))) {
    try {
      await cleanupLegacyPlaceholders(env,cfg,currentList,posts);
      // No more destructive legacy cleanup on subsequent daily checks.
      await putMeta(env,cleanupKey,"1");
    } catch(e:any){errors.push("legacy placeholder cleanup: "+String(e?.message||e));}
  }
  return {updated:changes.length,changes,errors};
}

// Ensure only YURA's own Discord user can embed links in this already-private
// news channel. Do not change @everyone, other roles, channel visibility or
// other permission bits. This fixes Discord silently stripping bot embeds.
export async function ensureFfxivEmbedLinks(env:Env,cfg:BoardConfig):Promise<string>{
  const [identity,channel]=await Promise.all([
    api(env,"users/@me"),api(env,"channels/"+cfg.channelId)
  ]);
  const id=String(identity?.id??"");
  if(!ID.test(id)||String(channel?.guild_id)!==cfg.guildId||
     ![0,5].includes(Number(channel?.type))||
     !Array.isArray(channel?.permission_overwrites))
    throw new Error("Cannot validate YURA-only Embed Links channel override");
  const old=channel.permission_overwrites.find((p:any)=>
    String(p.id)===id && Number(p.type)===1);
  const EMBED_LINKS=1n<<14n;
  const oldAllow=BigInt(String(old?.allow??"0")),oldDeny=BigInt(String(old?.deny??"0"));
  const allow=oldAllow|EMBED_LINKS,deny=oldDeny&~EMBED_LINKS;
  if(old && allow===oldAllow && deny===oldDeny)return "already-allowed";
  await api(env,"channels/"+cfg.channelId+"/permissions/"+id,"PUT",{
    type:1,allow:allow.toString(),deny:deny.toString()
  });
  return "enabled-for-yura-only";
}

// Layout-only migration, never posts a new announcement or archives history.
export async function refreshFfxivEventCompact(env:Env,cfg:BoardConfig):
Promise<{checked:number;updated:number;verified:number;errors:string[]}>{
  let checked=0,updated=0,verified=0;
  const errors:string[]=[];
  if(!ID.test(cfg.channelId)||!ID.test(cfg.guildId))
    return {checked,updated,verified,errors:["Invalid FFXIV Discord channel configuration"]};
  try{
    const post=await loadPost(env,cfg,"event");
    if(!post)return {checked,updated,verified,errors:["Event anchor not initialized"]};
    checked=1;
    if(await rollover(env,cfg,"event",post,post.current,errors))updated=1;
    const message=await api(env,"channels/"+cfg.channelId+"/messages/"+post.anchor);
    const desired=embedsFor("event",post.current) as any[];
    const actual=Array.isArray(message?.embeds)?message.embeds:[];
    const bodyOK=String(message?.content??"")===textFor("event",post.current);
    const embedsOK=actual.length===desired.length &&
      desired.every((wanted:any,i:number)=>
        actual[i]?.title===wanted?.title &&
        actual[i]?.url===wanted?.url &&
        actual[i]?.description===wanted?.description &&
        Number(actual[i]?.color)===wanted?.color &&
        (!wanted?.image || !!actual[i]?.image)
      );
    if(bodyOK&&embedsOK)verified=1;
    else errors.push("Discord did not confirm the compact event layout"+
      " (bodyOK="+bodyOK+", embedOK="+embedsOK+", embeds="+actual.length+")");
  }catch(e:any){errors.push(String(e?.message??e).slice(0,220));}
  return {checked,updated,verified,errors};
}

// Add or repair the OFFICIAL headline art on the existing Patch message.
// Preserve the original message ID and thread; return success only after
// Discord REST confirms the image is attached to the blue embed.
export async function refreshFfxivPatchBanner(env:Env,cfg:BoardConfig,artUrl:string):
Promise<{checked:number;updated:number;verified:number;errors:string[]}>{
  let checked=0,updated=0,verified=0;
  const errors:string[]=[];
  if(!ID.test(cfg.channelId)||!ID.test(cfg.guildId))
    return {checked,updated,verified,errors:["Invalid FFXIV Discord channel"]};
  try{
    const image=new URL(artUrl);
    if(image.protocol!=="https:"||image.hostname!=="img.finalfantasyxiv.com"||
      !/^\/t\/[0-9a-f]{40}\.(?:jpg|jpeg|png|webp)$/i.test(image.pathname))
      return {checked,updated,verified,errors:["Banner is not an official Lodestone topic image"]};
    const post=await loadPost(env,cfg,"patch");
    if(!post?.current)return {checked,updated,verified,errors:["Patch anchor not initialized"]};
    checked=1;
    const fresh:Current={...post.current,image:image.toString()};
    const path="channels/"+cfg.channelId+"/messages/"+post.anchor;
    if(changed(post.current,fresh)){
      if(await rollover(env,cfg,"patch",post,fresh,errors))updated++;
    }
    let message=await api(env,path);
    const correct=(m:any)=>{
      const e=Array.isArray(m?.embeds)?m.embeds:[];
      const wanted=embedsFor("patch",fresh) as any[];
      return String(m?.content??"")===textFor("patch",fresh) &&
        e.length===1 && e[0]?.url===wanted[0]?.url &&
        Number(e[0]?.color)===Number(wanted[0]?.color) &&
        !!e[0]?.image && !!e[0]?.image?.url;
    };
    if(!correct(message)){
      // The saved image URL alone is not proof it rendered on Discord.
      await deliverCard(env,path,"PATCH","patch",fresh,errors,message);
      updated++;
      message=await api(env,path);
    }
    if(correct(message))verified=1;
    else errors.push("Discord did not confirm the official Patch banner");
  }catch(e:any){errors.push("patch-banner: "+String(e?.message||e).slice(0,190));}
  return {checked,updated,verified,errors};
}

// One-shot compact Patch update. It edits only the existing PATCH anchor
// (no new posts, no history changes) and verifies the live Discord response.
// This deliberately does not change the global renderRevision, which would
// force unrelated Event/Fashion/Dalamud cards through a migration.
export async function refreshFfxivPatchEmbedOnly(env:Env,cfg:BoardConfig):
Promise<{checked:number;updated:number;verified:number;errors:string[]}>{
  let checked=0,updated=0,verified=0;
  const errors:string[]=[];
  if(!ID.test(cfg.channelId)||!ID.test(cfg.guildId))
    return {checked,updated,verified,errors:["Invalid FFXIV Discord channel"]};
  try {
    const post=await loadPost(env,cfg,"patch");
    if(!post)return {checked,updated,verified,errors:["Patch anchor not initialized"]};
    checked=1;
    if(!post.current) {
      // No published patch notes yet: preserve the informative placeholder.
      verified=1;
      return {checked,updated,verified,errors};
    }
    const path="channels/"+cfg.channelId+"/messages/"+post.anchor;
    let actual=await api(env,path);
    const expected=embedsFor("patch",post.current) as any[];
    const matching=(message:any)=>{
      const embeds=Array.isArray(message?.embeds)?message.embeds:[];
      return String(message?.content??"")===textFor("patch",post.current) &&
        embeds.length===expected.length &&
        expected.every((want:any,i:number)=>
          embeds[i]?.title===want.title &&
          embeds[i]?.url===want.url &&
          embeds[i]?.description===want.description &&
          Number(embeds[i]?.color)===Number(want.color));
    };
    if(!matching(actual)) {
      await deliverCard(env,path,"PATCH","patch",post.current,errors,actual);
      updated=1;
      actual=await api(env,path);
    }
    if(matching(actual))verified=1;
    else errors.push("Discord did not confirm the embed-only Patch card");
  }catch(e:any){
    errors.push("patch: "+String(e?.message??e).slice(0,200));
  }
  return {checked,updated,verified,errors};
}

// Status updates are cosmetic edits to one persistent Dalamud message, not
// releases. They must never generate history entries, duplicate announcements
// or overwrite the stable version source.
export async function refreshFfxivDalamudStatus(env:Env,cfg:BoardConfig,
  status:DalamudOfficialStatus|null,verifyLive=false):
Promise<{checked:number;updated:number;verified:number;errors:string[]}>{
  let checked=0,updated=0,verified=0;
  const errors:string[]=[];
  if(!ID.test(cfg.guildId)||!ID.test(cfg.channelId))
    return {checked,updated,verified,errors:["Invalid news channel"]};
  try{
    let post=await loadPost(env,cfg,"dalamud");
    if(!post?.current)return {checked,updated,verified,errors:["Dalamud version not initialized"]};
    checked=1;
    // Retry deletion after a successful publication if Discord was temporarily unavailable.
    const cleanup=async (saved:Post)=>{
      const old=saved.pendingDelete;
      if(!old||old===saved.anchor||!ID.test(old))return saved;
      try{await api(env,"channels/"+cfg.channelId+"/messages/"+old,"DELETE");}
      catch(e:any){if(!/HTTP 404\b/.test(String(e?.message||e)))throw e;}
      const next={...saved,pendingDelete:undefined};
      await savePost(env,cfg,"dalamud",next);
      return next;
    };
    post=await cleanup(post);
    const current=post.current;
    if(!current)return {checked,updated,verified,errors:["Dalamud version not initialized"]};
    // A missing/new source must never erase a more recent signed-off status.
    const previous=current.dalamudStatus;
    const chosen=status?mergeDalamudStatus(previous,status):previous;
    // No seven-day expiry: a confirmed status stays until a newer notice.
    const freshFlag=!!chosen;
    const fresh:Current={...current,dalamudStatusFresh:freshFlag,
      ...(chosen?{dalamudStatus:chosen}:{})};
    const layoutKey="ffxiv_dalamud_status_layout_v2_"+cfg.guildId+"_"+cfg.channelId;
    const oldLayout=await getMeta(env,layoutKey);
    // New official information gets a new message, not an edit. Repeated polls,
    // manual historical fixtures and presentation-only refreshes stay silent.
    const meaningful=!!chosen&&chosen.sourceKind!=="user-screenshot" &&
      (!previous||chosen.at>=previous.at)&&
      (!previous||chosen.state!==previous.state||chosen.servers!==normalizeDalamudStatus(previous).servers||
        chosen.patch!==normalizeDalamudStatus(previous).patch);
    if(meaningful&&chosen){
      const desired=(embedsFor("dalamud",fresh) as any[])[0];
      // Archive the former status once in the existing history thread, independently
      // of the stable version number. Keep the existing thread ID after rollover.
      if(previous){
        const archivedKey=keyFor(cfg,"dalamud")+"_status_archived_"+previous.messageId;
        if(await getMeta(env,archivedKey)!=="1"){
          // Keep the previous status in D1 even if Discord has removed or
          // locked the old history thread. A broken archive must not block
          // an official availability update.
          await putMeta(env,archivedKey+"_backup",JSON.stringify(current));
          try{
            await threadWrite(env,post.thread,"dalamud",current,errors);
            await putMeta(env,archivedKey,"1");
          }catch(e:any){
            errors.push("dalamud history: "+String(e?.message||e).slice(0,140));
          }
        }
      }
      const created=await api(env,"channels/"+cfg.channelId+"/messages","POST",{
        content:textFor("dalamud",fresh),embeds:[desired],allowed_mentions:NO_PINGS,
        nonce:chosen.messageId.slice(0,25),enforce_nonce:true
      });
      const newId=String(created?.id??"");
      if(!ID.test(newId)||newId===post.anchor)throw Error("Discord did not return a new Dalamud message");
      const actual=Array.isArray(created?.embeds)?created.embeds:[];
      if(created?.content!==textFor("dalamud",fresh)||actual[0]?.description!==desired.description)
        throw Error("Discord did not confirm the new Dalamud status");
      const next:Post={...post,anchor:newId,current:fresh,renderRevision:RENDER_REVISION,pendingDelete:post.anchor};
      await savePost(env,cfg,"dalamud",next);
      updated=1;verified=1;
      await putMeta(env,layoutKey,"1");
      await cleanup(next);
    }else{
      const path="channels/"+cfg.channelId+"/messages/"+post.anchor;
      const desired=(embedsFor("dalamud",fresh) as any[])[0];
      const matches=(message:any)=>{
        const actual=Array.isArray(message?.embeds)?message.embeds:[];
        return message?.content===textFor("dalamud",fresh)&&actual.length===1&&
          actual[0]?.title===desired.title&&actual[0]?.description===desired.description&&
          actual[0]?.url===desired.url&&Number(actual[0]?.color)===Number(desired.color);
      };
      const dirty=oldLayout!=="1"||JSON.stringify(previous)!==JSON.stringify(chosen)||
        current.dalamudStatusFresh!==freshFlag;
      if(!dirty&&(!verifyLive||matches(await api(env,path))))return {checked,updated,verified:1,errors};
      const sent=await deliverCard(env,path,"PATCH","dalamud",fresh,errors);
      if(sent){
        updated=1;
        const message=await api(env,path);
        if(matches(message)){
          verified=1;
          await savePost(env,cfg,"dalamud",{...post,current:fresh});
          await putMeta(env,layoutKey,"1");
        }else errors.push("Discord did not confirm Dalamud status embed");
      }else errors.push("Discord rejected Dalamud status edit");
    }
  }catch(e:any){errors.push("dalamud-status: "+String(e?.message||e).slice(0,180));}
  return {checked,updated,verified,errors};
}

// Refresh only the original Dalamud message, keeping its member-visible
// current version (from the stable distribution feed), anchor ID and history.
// The embed title links to official informational documentation instead of
// the raw distrib/version file. No history rollover is performed.
export async function refreshFfxivDalamudInfo(env:Env,cfg:BoardConfig):
Promise<{checked:number;updated:number;verified:number;errors:string[]}>{
  let checked=0,updated=0,verified=0;
  const errors:string[]=[];
  if(!ID.test(cfg.channelId)||!ID.test(cfg.guildId))
    return {checked,updated,verified,errors:["Invalid FFXIV Discord channel"]};
  try{
    const post=await loadPost(env,cfg,"dalamud");
    if(!post)return {checked,updated,verified,errors:["Dalamud anchor not initialized"]};
    checked=1;
    if(!post.current){
      verified=1; // no confirmed version yet: leave the explanatory placeholder.
      return {checked,updated,verified,errors};
    }
    const path="channels/"+cfg.channelId+"/messages/"+post.anchor;
    let actual=await api(env,path);
    const wanted=(embedsFor("dalamud",post.current) as any[])[0];
    const matches=(message:any)=>{
      const embeds=Array.isArray(message?.embeds)?message.embeds:[];
      return String(message?.content??"")===textFor("dalamud",post.current) &&
        embeds.length===1 && embeds[0]?.title===wanted.title &&
        embeds[0]?.url===wanted.url &&
        embeds[0]?.description===wanted.description &&
        Number(embeds[0]?.color)===Number(wanted.color);
    };
    if(!matches(actual)){
      const posted=await deliverCard(env,path,"PATCH","dalamud",post.current,errors,actual);
      if(posted)updated=1;
      actual=await api(env,path);
    }
    if(matches(actual))verified=1;
    else errors.push("Discord did not confirm the informational Dalamud embed");
  }catch(e:any){errors.push("dalamud: "+String(e?.message??e).slice(0,200));}
  return {checked,updated,verified,errors};
}

// One-time styling migration reads D1 anchors and PATCHes those SAME Discord
// messages, preserving history threads and the existing native Fashion PNG.
// No news feed calls, no newly posted messages and no archive rollover.
export async function refreshFfxivCardPalette(env:Env,cfg:BoardConfig):
Promise<{checked:number;updated:number;verified:number;errors:string[]}>{
  let checked=0,updated=0,verified=0,permissionChecked=false,permissionError="";
  const errors:string[]=[];
  if(!ID.test(cfg.channelId)||!ID.test(cfg.guildId))
    return {checked,updated,verified,errors:["Invalid FFXIV Discord channel configuration"]};
  for(const category of ORDER){
    try{
      const stored=await loadPost(env,cfg,category);
      if(!stored){errors.push(category+": missing original message");continue;}
      checked++;
      // Identical old/new current.id: rollover edits only the existing card.
      if(await rollover(env,cfg,category,stored,stored.current,errors))updated++;
      let message=await api(env,"channels/"+cfg.channelId+"/messages/"+stored.anchor);
      const expected=embedsFor(category,stored.current) as any[];
      // Embeds can be silently stripped if the bot lacks Embed Links, even
      // when PATCH itself returns HTTP 200. Repair a narrowly scoped user
      // override once, then PATCH each anchored post again in-place.
      if(expected.length>0 && Array.isArray(message?.embeds) && message.embeds.length===0){
        if(!permissionChecked){
          permissionChecked=true;
          try {
            const changed=await ensureFfxivEmbedLinks(env,cfg);
            await putMeta(env,"ffxiv_card_palette_embed_permission_v11",changed);
          }catch(e:any){
            permissionError="embed-permission: "+String(e?.message||e).slice(0,140);
          }
        }
        if(await deliverCard(env,"channels/"+cfg.channelId+"/messages/"+stored.anchor,
          "PATCH",category,stored.current,errors,message))updated++;
        message=await api(env,"channels/"+cfg.channelId+"/messages/"+stored.anchor);
      }
      const actual=Array.isArray(message?.embeds)?message.embeds:[];
      const correctContent=message?.content===textFor(category,stored.current);
      const correctEmbed=actual.length===expected.length &&
        expected.every((wanted:any,i:number)=>
          actual[i]?.title===wanted?.title &&
          Number(actual[i]?.color)===Number(wanted?.color) &&
          (!wanted?.image || !!actual[i]?.image));
      const correctAttachment=category!=="fashion" || !stored.current?.image ||
        (Array.isArray(message?.attachments) &&
          message.attachments.some((a:any)=>/^fashion-report\.(png|jpe?g|webp)$/i.test(String(a.filename||""))));
      if(!correctContent||!correctEmbed||!correctAttachment){
        const seen=actual.slice(0,3).map((e:any)=>({
          kind:String(e?.type??"unknown"),color:Number(e?.color??0),
          titleMatch:e?.title===expected[0]?.title,hasImage:!!e?.image
        }));
        errors.push(category+": colour verification failed "+JSON.stringify({
          contentOK:correctContent,embedOK:correctEmbed,imageOK:correctAttachment,
          embedCount:actual.length,seen,expectedColor:expected[0]?.color??null,
          messageFlags:message?.flags??null
        }).slice(0,350));
      }else verified++;
    }catch(e:any){errors.push(category+": "+String(e?.message||e).slice(0,160));}
  }
  // If a moderator grants Embed Links to YURA's server role, a bot-only
  // override may still fail with 403. Live embed verification is authoritative.
  if(permissionError && verified!==4)errors.unshift(permissionError);
  return {checked,updated,verified,errors};
}

// A Discord REST read is the source of truth: a successful Cloud run or
// a green message does not prove that the image was actually uploaded.
export async function verifyFashionReportImage(env:Env,cfg:BoardConfig):
Promise<{attached:boolean;reason:string;messageId?:string}>{
  const state=await loadPost(env,cfg,"fashion");
  if(!state?.current?.image)return {attached:false,reason:"Brak bieżącego Fashion Reportu w Cloud"};
  const message=await api(env,"channels/"+cfg.channelId+"/messages/"+state.anchor);
  const attachment=(Array.isArray(message?.attachments)?message.attachments:[])
    .find((a:any)=>/^fashion-report\.(?:png|jpg|webp)$/i.test(String(a.filename||"")));
  if(attachment?.id)return {
    attached:true,reason:"Plik "+String(attachment.filename)+" zapisany w Discordzie",
    messageId:state.anchor
  };
  return {attached:false,messageId:state.anchor,
    reason:"Wiadomość Fashion Report nie ma załączonej grafiki • sprawdź Attach Files dla YURY"};
}

// Called only at the top of each UTC hour (two compact D1 reads). It does
// NOT poll public news feeds or post a status update. A scheduled event or
// the Fashion Report can expire promptly even when the next news check is
// tomorrow morning.
export async function expireFourPosts(env:Env,cfg:BoardConfig,at=Date.now()):
Promise<{expired:Category[];errors:string[]}> {
  const expired:Category[]=[];
  const errors:string[]=[];
  if(!ID.test(cfg.channelId)||!ID.test(cfg.guildId))return {expired,errors};
  for(const cat of ["event","fashion"] as const){
    try{
      const post=await loadPost(env,cfg,cat);
      if(!post?.current)continue;
      if(cat==="event"){
        const remaining=activeEventSet([],post.current,at);
        if(!changed(post.current,remaining))continue;
        await rollover(env,cfg,cat,post,remaining,errors);
      }else{
        const deadline=post.current.expires;
        if(!deadline || deadline>at)continue;
        await rollover(env,cfg,cat,post,null,errors);
      }
      expired.push(cat);
    }catch(e:any){errors.push(cat+": "+String(e?.message||e));}
  }
  return {expired,errors};
}


/* Production v4: one anchor, one shared history, four ordered sections.
 * Legacy functions above remain available for the migration and regression tests.
 */
type SharedBoard={anchor:string;thread:string;sections:Record<Category,Current|null>;
  retiredFashion?:string;legacy:Partial<Record<Category,Post>>;ready:boolean;cleaned?:boolean};
const sharedKey=(cfg:BoardConfig)=>"ffxiv_board_v4_"+cfg.guildId+"_"+cfg.channelId;
const sharedPath=(cfg:BoardConfig,p:SharedBoard)=>"channels/"+cfg.channelId+"/messages/"+p.anchor;
async function loadShared(env:Env,cfg:BoardConfig):Promise<SharedBoard|null>{
  const raw=await getMeta(env,sharedKey(cfg));
  if(!raw)return null;
  const p=JSON.parse(raw);
  if(!ID.test(p.anchor)||!ID.test(p.thread)||!p.sections)throw Error("Invalid shared FFXIV board");
  return p;
}
async function saveShared(env:Env,cfg:BoardConfig,p:SharedBoard){
  await putMeta(env,sharedKey(cfg),JSON.stringify(p));
}
// Global lease avoids cron and manual refresh overwriting one another across isolates.
async function withSharedLease<T>(env:Env,cfg:BoardConfig,work:()=>Promise<T>):Promise<T>{
  const key=sharedKey(cfg)+"_lease",now=Date.now(),until=String(now+180000);
  const claim=await env.DB.prepare("INSERT INTO meta(key,value) VALUES(?1,?2) ON CONFLICT(key) DO UPDATE SET value=excluded.value WHERE CAST(meta.value AS INTEGER)<=?3").bind(key,until,now).run();
  if(!claim.meta.changes)throw Error("FFXIV board refresh already running");
  try{return await work();}
  finally{await env.DB.prepare("DELETE FROM meta WHERE key=?1 AND value=?2").bind(key,until).run();}
}
const emptyTitles:Record<Category,string>={event:"FFXIV • Eventy",fashion:"Fashion Report",patch:"Patch Notes",dalamud:"Dalamud • status pluginów"};
const emptyDescriptions:Record<Category,string>={event:"Brak potwierdzonego trwającego eventu.",fashion:"Oczekujemy na następny Fashion Report.",patch:"Czekamy na oficjalne patch notes.",dalamud:"**Serwery:** ⚪ Niepotwierdzone\n**Pluginy:** ⚪ Niepotwierdzone"};
export function renderSharedFfxivEmbeds(sections:Record<Category,Current|null>,at=Date.now()):any[]{
  return ORDER.map(cat=>{
    const current=sections[cat];
    if(!current)return {title:emptyTitles[cat],description:cat==="fashion"?emptyDescriptions[cat]+" • Week "+fashionPeriod(at).week:emptyDescriptions[cat],
      color:FFXIV_CARD_PALETTE[cat].color};
    // Exactly four embeds even when multiple events are active. Keep the lead
    // official image and list the remaining events with links in that section.
    const lead=cat==="event"?eventItems(current)[0]:current;
    const embed=embedsFor(cat,lead)[0] as any;
    if(cat==="fashion"&&(current.fashionArchived||!isCurrentFashion(current,at))){
      const week=reportWeek(current.id);
      embed.title="Fashion Report • "+(week===null?"ostatni raport":"Week "+week)+" (archiwalny)";
      embed.description="**Nieaktualne po resecie.** Oczekujemy na Week "+fashionPeriod(at).week+".\nNastępne rozwiązania: "+eventEndPoland(fashionPeriod(at).start+3*86400000+60*60000)+ " (planowany początek ocen).";
    }
    if(cat==="event"){
      const more=eventItems(current).slice(1).map(item=>
        "• ["+safe(item.title,100).replace(/[\[\]()*]/g,"")+"]("+item.url+") • do "+eventEndPoland(item.end));
      if(more.length)embed.description=(embed.description+"\n\n"+more.join("\n")).slice(0,3200);
    }
    return embed;
  });
}
function sharedMatches(message:any,expected:any[],fashion:Current|null){
  const actual=Array.isArray(message?.embeds)?message.embeds:[];
  return message?.content===""&&actual.length===4&&expected.every((e,i)=>
    actual[i]?.title===e.title&&String(actual[i]?.description??"")===String(e.description??"")&&
    String(actual[i]?.url??"")===String(e.url??"")&&Number(actual[i]?.color)===Number(e.color)&&
    (!e.image||!!actual[i]?.image))&&
    (!fashion?.image||(message.attachments||[]).some((a:any)=>/^fashion-report\./.test(String(a.filename))));
}
async function publishShared(env:Env,cfg:BoardConfig,p:SharedBoard,sections:SharedBoard["sections"],existing:any,verifiedFashion?:Blob){
  const embeds=renderSharedFfxivEmbeds(sections),fashion=sections.fashion;
  const payload:DiscordCardPayload={content:"",embeds,allowed_mentions:NO_PINGS,attachments:[]};
  const oldAttachment=(existing?.attachments||[]).find((a:any)=>/^fashion-report\./.test(String(a.filename)));
  const sameFashion=p.sections.fashion?.id===fashion?.id;
  let response:any;
  if(fashion?.image){
    if(oldAttachment&&sameFashion){
      payload.attachments=[{id:String(oldAttachment.id),filename:String(oldAttachment.filename)}];
      embeds[1].image={url:"attachment://"+oldAttachment.filename};
      response=await api(env,sharedPath(cfg,p),"PATCH",payload);
    }else{
      // Do not discard the prior board if an infographic cannot be copied.
      const image=verifiedFashion&&fashion.id.startsWith("website-fashion-week-")?{blob:verifiedFashion,filename:"fashion-report.png"}:
        await fashionAttachment(env,fashion.image,fashion.expires,fashion.imageProxy,fashion.id);
      embeds[1].image={url:"attachment://"+image.filename};
      payload.attachments=[{id:0,filename:image.filename,description:"Fashion Report"}];
      const data=new FormData();data.append("payload_json",JSON.stringify(payload));data.append("files[0]",image.blob,image.filename);
      response=await api(env,sharedPath(cfg,p),"PATCH",data);
    }
  }else response=await api(env,sharedPath(cfg,p),"PATCH",payload);
  if(!sharedMatches(response,embeds,fashion)){
    response=await api(env,sharedPath(cfg,p));
    if(!sharedMatches(response,embeds,fashion))throw Error("Discord did not confirm all four FFXIV embeds");
  }
}
async function initializeShared(env:Env,cfg:BoardConfig):Promise<SharedBoard>{
  const existing=await loadShared(env,cfg);if(existing)return existing;
  const legacy:SharedBoard["legacy"]={};
  for(const cat of ORDER){const post=await loadPost(env,cfg,cat);if(post)legacy[cat]=post;}
  const self=await api(env,"users/@me");
  let anchor=legacy.event?.anchor||"",thread=legacy.event?.thread||"";
  if(anchor){
    const live=await api(env,"channels/"+cfg.channelId+"/messages/"+anchor);
    if(live?.author?.id!==self.id)throw Error("Existing event anchor is not owned by YURA");
  }else{
    const created=await api(env,"channels/"+cfg.channelId+"/messages","POST",{
      content:"",embeds:renderSharedFfxivEmbeds({event:null,fashion:null,patch:null,dalamud:null}),
      allowed_mentions:NO_PINGS,nonce:cfg.channelId,enforce_nonce:true});
    anchor=String(created?.id??"");
  }
  if(!ID.test(anchor))throw Error("Shared FFXIV anchor missing");
  if(!ID.test(thread)){
    try{const t=await api(env,"channels/"+anchor);if(String(t.parent_id)===cfg.channelId)thread=String(t.id);}catch{}
    if(!ID.test(thread)){
      const created=await api(env,"channels/"+cfg.channelId+"/messages/"+anchor+"/threads","POST",{name:"📁 FFXIV — historia",auto_archive_duration:1440});
      thread=String(created?.id??"");
    }
  }
  if(!ID.test(thread))throw Error("Shared history thread missing");
  const p:SharedBoard={anchor,thread,sections:{event:legacy.event?.current??null,
    fashion:legacy.fashion?.current??null,patch:legacy.patch?.current??null,dalamud:legacy.dalamud?.current??null},
    retiredFashion:legacy.fashion?.retiredId,legacy,ready:false};
  await saveShared(env,cfg,p);return p;
}
async function openSharedHistory(env:Env,p:SharedBoard){
  const t=await api(env,"channels/"+p.thread);
  if(t.thread_metadata?.locked)throw Error("Shared history is locked");
  if(t.name!=="📁 FFXIV — historia"||t.thread_metadata?.archived)
    await api(env,"channels/"+p.thread,"PATCH",{name:"📁 FFXIV — historia",archived:false});
}
async function archiveShared(env:Env,cfg:BoardConfig,p:SharedBoard,cat:Category,old:Current,warnings:string[]){
  const identity=cat==="dalamud"?old.dalamudStatus?.messageId||old.id:old.id;
  const key=sharedKey(cfg)+"_archived_"+cat+"_"+encodeURIComponent(identity).slice(0,250);
  if(await getMeta(env,key)==="1")return;
  await openSharedHistory(env,p);
  // Archive only the changed section. Fashion uses its original native image pipeline.
  const before=warnings.length;
  let archived=old;
  if(cat==="fashion"&&old.image){
    const live=await api(env,sharedPath(cfg,p));
    const a=(live.attachments||[]).find((x:any)=>/^fashion-report\./.test(String(x.filename)));
    if(a?.url)archived={...old,image:String(a.url),imageProxy:String(a.proxy_url||"")};
    else if(old.id.startsWith("website-fashion-week-"))throw Error("Cannot archive website Fashion without its saved native image");
  }
  const ok=await deliverCard(env,"channels/"+p.thread+"/messages","POST",cat,archived,warnings,undefined,true);
  if(!ok||warnings.length!==before)throw Error("History not fully archived: "+cat);
  await putMeta(env,key,"1");
}
async function copyLegacyHistory(env:Env,cfg:BoardConfig,p:SharedBoard,cat:Category,post:Post,self:string){
  if(post.thread===p.thread)return;
  const key=sharedKey(cfg)+"_history_"+post.thread;
  if(await getMeta(env,key)==="1")return;
  // Copy each existing entry, preserving author attribution, time, embeds and
  // native files. Keep the old source thread if any entry cannot be copied.
  let thread:any;
  try{thread=await api(env,"channels/"+post.thread);}
  catch(e:any){if(/HTTP 404\b/.test(String(e?.message||e)))return;throw e;}
  if(String(thread.parent_id)!==cfg.channelId)throw Error("Legacy thread outside status channel");
  const all:any[]=[];let before="";
  for(let page=0;page<6;page++){
    const items=await api(env,"channels/"+post.thread+"/messages?limit=100"+(before?"&before="+before:""));
    if(!Array.isArray(items))throw Error("Cannot read legacy history");
    all.push(...items);
    if(items.length<100)break;
    if(page===5)throw Error("Legacy history exceeds migration safety limit");
    before=String(items[items.length-1].id);
  }
  await openSharedHistory(env,p);
  const seen=new Set<string>();
  for(const m of all.reverse()){
    if(m.type===21||m.id===post.anchor||!ID.test(String(m.id)))continue;
    const copied=sharedKey(cfg)+"_copied_"+String(m.id);
    if(await getMeta(env,copied)==="1")continue;
    const originalEmbeds=Array.isArray(m.embeds)?m.embeds:[];
    const payload:any={content:("📁 "+emptyTitles[cat]+" • <t:"+Math.floor(Date.parse(m.timestamp)/1000)+":f>\n"+
      (m.author?.id===self?"":safe(m.author?.username,80)+": ")+String(m.content||"")).slice(0,1900),
      embeds:originalEmbeds.slice(0,10).map((e:any)=>({
        ...(e.title?{title:e.title}:{}),...(e.description?{description:e.description}:{}),
        ...(e.url?{url:e.url}:{}),...(e.color?{color:e.color}:{}),...(e.footer?.text?{footer:{text:e.footer.text}}:{}),
        ...(e.image?.url?{image:{url:publicFashionImageUrl(e.image.url)||e.image.url}}:{})
      })),allowed_mentions:NO_PINGS,nonce:String(m.id),enforce_nonce:true,attachments:[]};
    // Identical historical bot posts (previous Fashion duplicates) need only one copy.
    const signature=JSON.stringify([m.content,originalEmbeds.map((e:any)=>[e.title,e.description,e.image?.url?.split("?")[0]])]);
    if(m.author?.id===self&&seen.has(signature)){await putMeta(env,copied,"1");continue;}
    if(m.author?.id===self)seen.add(signature);
    const files=Array.isArray(m.attachments)?m.attachments:[];
    let sent:any;
    if(files.length){
      const data=new FormData();
      for(let i=0;i<files.length;i++){
        const a=files[i],url=String(a.url||"");
        const u=new URL(url);
        if(u.protocol!=="https:"||!["cdn.discordapp.com","media.discordapp.net"].includes(u.hostname)||Number(a.size)>10*1024*1024)
          throw Error("Legacy attachment requires manual preservation");
        const res=await fetch(url,{redirect:"error"});
        if(!res.ok)throw Error("Legacy attachment unavailable: "+res.status);
        const blob=await res.blob();if(blob.size>10*1024*1024)throw Error("Legacy file too large");
        const filename=String(a.filename||("file-"+i)).replace(/[^a-zA-Z0-9._-]/g,"_");
        payload.attachments.push({id:i,filename});
        for(const e of payload.embeds)if(e.image?.url&&e.image.url.split("?")[0]===url.split("?")[0])e.image={url:"attachment://"+filename};
        data.append("files["+i+"]",blob,filename);
      }
      data.append("payload_json",JSON.stringify(payload));
      sent=await api(env,"channels/"+p.thread+"/messages","POST",data);
    }else sent=await api(env,"channels/"+p.thread+"/messages","POST",payload);
    if(!ID.test(String(sent?.id??""))||(files.length&&(sent.attachments||[]).length<files.length))throw Error("History copy not verified");
    await putMeta(env,copied,"1");
  }
  await putMeta(env,key,"1");
}
async function finishSharedMigration(env:Env,cfg:BoardConfig,p:SharedBoard,warnings:string[]){
  if(p.cleaned)return;
  await openSharedHistory(env,p);
  const self=String((await api(env,"users/@me")).id);
  for(const cat of ORDER){
    const old=p.legacy[cat];if(!old||old.anchor===p.anchor)continue;
    const done=sharedKey(cfg)+"_retired_"+old.anchor;
    if(await getMeta(env,done)==="1")continue;
    try{
      await copyLegacyHistory(env,cfg,p,cat,old,self);
      const live=await api(env,"channels/"+cfg.channelId+"/messages/"+old.anchor).catch((e:any)=>{
        if(/HTTP 404\b/.test(String(e?.message||e)))return null;throw e;
      });
      if(live){
        if(live.author?.id!==self)throw Error("Old anchor not owned by YURA");
        await api(env,"channels/"+cfg.channelId+"/messages/"+old.anchor,"DELETE");
      }
      await putMeta(env,done,"1");
    }catch(e:any){warnings.push(cat+" history migration: "+String(e?.message||e).slice(0,140));}
  }
  if(!warnings.length){p.cleaned=true;await saveShared(env,cfg,p);}
}
function sameSharedSection(cat:Category,a:Current|null,b:Current|null){
  if(cat==="dalamud"){
    const x=a?.dalamudStatus,y=b?.dalamudStatus;
    return (!!a===!!b)&&x?.state===y?.state&&x?.servers===y?.servers&&x?.patch===y?.patch&&x?.messageId===y?.messageId;
  }
  return !changed(a,b)&&a?.title===b?.title&&a?.end===b?.end&&a?.expires===b?.expires&&a?.fashionArchived===b?.fashionArchived&&a?.guideImage===b?.guideImage;
}
async function applyShared(env:Env,cfg:BoardConfig,p:SharedBoard,next:SharedBoard["sections"],verify=false,verifiedFashion?:Blob){
  const errors:string[]=[],changes=ORDER.filter(cat=>!sameSharedSection(cat,p.sections[cat],next[cat]));
  if(!p.ready||changes.length||verify){
    const live=await api(env,sharedPath(cfg,p));
    // Archive only meaningful historical changes, not formatting or same-week art.
    for(const cat of changes){
      const old=p.sections[cat],fresh=next[cat];if(!old)continue;
      const retired=cat==="event"?eventItems(old).filter(e=>!eventItems(fresh).some(f=>f.id===e.id)):
        cat==="dalamud"?(old.dalamudStatus&&fresh?.dalamudStatus&&
          (old.dalamudStatus.state!==fresh.dalamudStatus.state||old.dalamudStatus.servers!==fresh.dalamudStatus.servers||old.dalamudStatus.patch!==fresh.dalamudStatus.patch)?[old]:[]):
        old.id!==fresh?.id&&!(cat==="fashion"&&fresh&&reportWeek(old.id)!==null&&reportWeek(old.id)===reportWeek(fresh.id))?[old]:[];
      for(const entry of retired)await archiveShared(env,cfg,p,cat,entry,errors);
    }
    // A native Fashion attachment on an old separate post is copied before
    // retiring that post. Refresh the signed URL from the actual old message.
    if(!p.ready&&next.fashion?.image&&p.legacy.fashion&&p.legacy.fashion.current?.id===next.fashion.id){
      const old=await api(env,"channels/"+cfg.channelId+"/messages/"+p.legacy.fashion.anchor);
      const a=(old.attachments||[]).find((x:any)=>/^fashion-report\./.test(String(x.filename)));
      if(a?.url)next.fashion={...next.fashion,image:String(a.url),imageProxy:String(a.proxy_url||"")};
    }
    const desired=renderSharedFfxivEmbeds(next);
    if(!sharedMatches(live,desired,next.fashion)||p.sections.fashion?.id!==next.fashion?.id||p.sections.patch?.guideImage!==next.patch?.guideImage)await publishShared(env,cfg,p,next,live,verifiedFashion);
    if(p.sections.fashion&&!next.fashion)p.retiredFashion=p.sections.fashion.id;
    p.sections=next;p.ready=true;await saveShared(env,cfg,p);
  }
  if(!p.cleaned)await finishSharedMigration(env,cfg,p,errors);
  return {updated:changes.length,changes,errors};
}
export async function updateSharedFfxiv(env:Env,cfg:BoardConfig,src:Sources,verify=false,verifiedFashion?:Blob){
  return withSharedLease(env,cfg,async()=>{
    const p=await initializeShared(env,cfg),at=Date.now(),next={...p.sections};
    if(cfg.events)next.event=activeEventSet(src.events||[],next.event,at);
    else next.event=null;
    if(cfg.fashion){
      const old=next.fashion,live=src.fashion;
      if(live&&isCurrentFashion(live,at)){
        if(old?.id===live.id)next.fashion={...old,expires:nextTuesdayResetUTC(at),fashionArchived:false,image:live.image||old.image,imageProxy:live.imageProxy||old.imageProxy};
        else if(isCurrentFashion(old,at)&&reportWeek(old!.id)!==null&&reportWeek(old!.id)===reportWeek(live.id)){
          // Already displayed a verified guide for this week. Keep the native
          // file rather than reposting a duplicate when Discord catches up.
          next.fashion=old;
        }else next.fashion=toCurrent("fashion",live,at);
      }else if(old&&!isCurrentFashion(old,at))next.fashion={...old,fashionArchived:true};
      else if(!old&&live?.image&&reportWeek(live.id)===fashionPeriod(at).week-1){
        // Recover the previous verified Discord report if an older deployment
        // already cleared the card. Do not recover from the mutable website PNG.
        if(live.source==="fashion"&&live.id.startsWith("discord-fashion-week-"))
          next.fashion={...toCurrent("fashion",live,at)!,expires:fashionPeriod(at).start,fashionArchived:true};
      }
    }else next.fashion=null;
    if(cfg.lodestone&&src.patch){
      const fresh=toCurrent("patch",src.patch,at);
      next.patch=fresh&&next.patch?.id===fresh.id?{...next.patch,...fresh,image:fresh.image||next.patch.image}:fresh;
    }
    // Stable distribution version is not an availability signal.
    if(cfg.dalamud&&!next.dalamud&&src.dalamud)next.dalamud=toCurrent("dalamud",src.dalamud,at);
    return applyShared(env,cfg,p,next,verify,verifiedFashion);
  });
}
export async function refreshSharedDalamud(env:Env,cfg:BoardConfig,status:DalamudOfficialStatus|null,verify=false){
  try{return await withSharedLease(env,cfg,async()=>{
    const p=await initializeShared(env,cfg),next={...p.sections};
    const old=next.dalamud;
    if(status){
      const chosen=mergeDalamudStatus(old?.dalamudStatus,status);
      next.dalamud={...(old||{id:"official-dalamud",title:"Dalamud",url:"https://dalamud.dev/faq/updates/"}),
        dalamudStatus:chosen,dalamudStatusFresh:true};
    }
    const r=await applyShared(env,cfg,p,next,verify);
    return {checked:1,updated:r.updated,verified:1,errors:r.errors};
  });}catch(e:any){return {checked:0,updated:0,verified:0,errors:[String(e?.message||e)]};}
}
async function recoverPreviousFashion(env:Env,cfg:BoardConfig,p:SharedBoard,at:number):Promise<Current|null>{
  const id=p.retiredFashion||"",week=reportWeek(id),period=fashionPeriod(at);
  if(week!==period.week-1)return null;
  try{
    const rows=await api(env,"channels/"+p.thread+"/messages?limit=20");
    if(!Array.isArray(rows))return null;
    const self=String((await api(env,"users/@me")).id);
    const expectedReset=fashionResetLabel(period.start);
    for(const row of rows){
      if(String(row.author?.id)!==self||!String(row.content||"").startsWith("📁 Poprzednia informacja"))continue;
      if(!(row.embeds||[]).some((e:any)=>e.title===expectedReset))continue;
      const a=(row.attachments||[]).find((x:any)=>/^fashion-report\./.test(String(x.filename)));
      if(a?.url&&publicFashionImageUrl(String(a.url)))return {
        id,title:"Fashion Report • Week "+week,url:"https://fashionreportxiv.com/",
        image:String(a.url),imageProxy:String(a.proxy_url||""),expires:period.start,fashionArchived:true
      };
    }
  }catch{}
  return null;
}
export async function expireSharedFfxiv(env:Env,cfg:BoardConfig,at=Date.now()){
  try{return await withSharedLease(env,cfg,async()=>{
    const p=await initializeShared(env,cfg),next={...p.sections};
    next.event=activeEventSet([],next.event,at);
    if(cfg.fashion&&next.fashion&&!isCurrentFashion(next.fashion,at))next.fashion={...next.fashion,fashionArchived:true};
    if(cfg.fashion&&!next.fashion)next.fashion=await recoverPreviousFashion(env,cfg,p,at);
    const r=await applyShared(env,cfg,p,next);
    return {expired:r.changes,errors:r.errors};
  });}catch(e:any){return {expired:[],errors:[String(e?.message||e)]};}
}
export async function verifySharedFashion(env:Env,cfg:BoardConfig){
  const p=await loadShared(env,cfg);
  if(!p?.sections.fashion?.image)return {attached:false,reason:"Brak zapisanego Fashion Reportu w Cloud"};
  const live=await api(env,sharedPath(cfg,p));
  const attachment=(live.attachments||[]).find((a:any)=>/^fashion-report\./.test(String(a.filename)));
  return {attached:!!attachment,reason:attachment?"Grafika zapisana w wiadomości FFXIV":"Brak natywnej grafiki",messageId:p.anchor};
}

export async function hasCurrentSharedFashion(env:Env,cfg:BoardConfig,at=Date.now()){
  const p=await loadShared(env,cfg);
  if(p)return p.ready&&!p.sections.fashion?.fashionArchived&&isCurrentFashion(p.sections.fashion,at);
  const legacy=await loadPost(env,cfg,"fashion");
  return false; // legacy anchor still needs migration and verification
}
