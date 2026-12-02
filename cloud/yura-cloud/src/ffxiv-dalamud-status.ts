// Read ONLY announcements mirrored by Discord's Channel Following webhooks
// into the user's configured local announcement mirror. No access to another guild,
// user token, or Discord Gateway is necessary.
//
// A stable version number is never evidence that all plugins work.
// We use explicit status statements, keep the original excerpt, and never
// invent a recovery time.
import {discordFfxivRequest} from "./ffxiv-discord-api.ts";

type Env={DISCORD_BOT_TOKEN?:string};
export type DalamudOfficialStatus={
  messageId:string;
  channelId:string;
  guildId:string;
  headline:string;
  excerpt:string;
  author:string;
  sourceUrl:string;
  at:number;
  state:"available"|"unavailable"|"working"|"unknown";
  eta:string;
  servers?:"available"|"unavailable"|"unknown";
  patch?:string;
  reason?:string;
  sourceKind?:"discord-follow"|"user-screenshot";
  support?:string;
};
const SNOW=/^\d{15,22}$/;
function tidy(value:unknown,max=620):string {
  return String(value??"")
    .replace(/<@!?\d+>|<@&\d+>|<#[0-9]+>/g,"[Discord]")
    .replace(/@(?=everyone|here)/gi,"＠")
    .replace(/[\u0000-\u001f\u007f]/g," ")
    .replace(/\s+/g," ").trim().slice(0,max);
}
export function serverStatus(text:string):DalamudOfficialStatus["servers"]{
  if(/\b(?:game |ffxiv )?servers? (?:are |have been |will be )?(?:down|offline|closed|shut down|taken offline)\b/i.test(text))return "unavailable";
  if(/\b(?:game |ffxiv )?servers? (?:are |have been )?(?:back(?: online)?|online|up|available)\b/i.test(text))return "available";
  return undefined;
}
function patchName(text:string):string|undefined{
  const match=text.match(/\b(?:patch|hotfix)\s+(\d+\.\d+(?:hf\d+)?)/i);
  return match?.[1];
}
export function normalizeDalamudStatus(status:DalamudOfficialStatus):DalamudOfficialStatus{
  return {...status,servers:status.servers??serverStatus(status.headline+" "+status.excerpt),
    patch:status.patch??patchName(status.headline+" "+status.excerpt)};
}
export function mergeDalamudStatus(previous:DalamudOfficialStatus|undefined,next:DalamudOfficialStatus):DalamudOfficialStatus{
  const n=normalizeDalamudStatus(next),p=previous?normalizeDalamudStatus(previous):undefined;
  if(p&&p.at>n.at)return p;
  const samePatch=!n.patch||!p?.patch||n.patch===p.patch||n.patch.startsWith(p.patch+"hf");
  return {...n,servers:n.servers??(samePatch?p?.servers:undefined),
    patch:n.patch??p?.patch};
}
export function classifyDalamudAnnouncement(text:string):DalamudOfficialStatus["state"]{
  const content=text.toLowerCase();
  if(/\bdalamud (?:is |has been )?enabled for patch\s+\d+\.\d+/i.test(content))return "available";
  const servers=serverStatus(content);
  if(servers==="unavailable")return "unavailable";
  const online=/\bplugins? (?:are |is )?(?:back|working|online|available|restored|enabled)\b|\bdalamud (?:is |has been )?(?:back|working|available|restored|live)\b|\bplugin support (?:is |has been )?(?:restored|enabled)\b/i.test(content);
  const offline=/\b(?:dalamud|plugins?) (?:are |is )?(?:currently |still )?(?:disabled|unavailable|offline|down|broken|not working)\b|\b(?:dalamud|plugins?) (?:will not|won't|cannot|can't) (?:work|load|start)\b|\b(?:not available|still disabled|currently disabled|not yet supported|plugins? (?:will not|won't) work)\b/i.test(content);
  const ongoing=/\b(?:working on|investigating|still testing|still being tested|awaiting|waiting for|in progress|under maintenance|being updated|updating dalamud)\b/i.test(content);
  // A new game hotfix may require validation even before a new stable build exists.
  const validation=/\bdalamud (?:will need to be|needs? to be|must be|is being|has to be) (?:re)?validated\b|\bvalidat(?:ing|ion of) (?:dalamud|plugin compatibility)\b|\bchecking (?:dalamud|plugin) compatibility\b/i.test(content);
  const maintenance=/\b(?:game |ffxiv )?servers? (?:are |have been |will be )?(?:down|offline|closed|shut down|taken offline)\b|\b(?:maintenance|hotfix) (?:has (?:started|begun)|is (?:underway|in progress))\b/i.test(content);
  if(online&&offline)return "unknown";
  if(validation&&!online&&!offline)return "working";
  if(maintenance&&!online&&!offline)return "unavailable";
  if(offline)return "unavailable";
  if(online)return "available";
  if(ongoing||servers==="available")return "working";
  return "unknown";
}
export function parseFollowedDalamudMessages(messages:unknown,guildId:string,
  channelId:string,at=Date.now()):
  {status:DalamudOfficialStatus|null;inspected:number;followed:number;qualified:number}{
  if(!Array.isArray(messages))throw Error("Discord messages response invalid");
  let inspected=0,followed=0,qualified=0;
  const candidates:DalamudOfficialStatus[]=[];
  for(const m of messages){
    inspected++;
    if(!m||typeof m!=="object"||!SNOW.test(String(m.id??""))||
      !SNOW.test(String(m.webhook_id??"")))continue;
    followed++;
    const author=tidy(m.author?.username||m.author?.global_name||"",60);
    const embeds=Array.isArray(m.embeds)?m.embeds.slice(0,4):[];
    const raw=[m.content,...embeds.flatMap((e:any)=>[e?.title,e?.description])]
      .filter(Boolean).join("\n");
    const full=tidy(raw,2400);
    // A forwarded message must identify the official Dalamud/XIVLauncher
    // project or KazWolfe and actually contain a relevant statement.
    const identifiable=/kazwolfe|xivlauncher|dalamud|goatcorp/i.test(
      [author,m.author?.global_name,m.author?.username].join(" "));
    const onTopic=/\bdalamud\b|\bplugins?\b|\bxivlauncher\b|\b(?:patch|hotfix)\s*\d+\.\d+/i.test(full);
    const status=classifyDalamudAnnouncement(full);
    if(!identifiable||!onTopic||status==="unknown")continue;
    // A Channel Following webhook is located in our guild, but its source
    // message may belong to another guild. We only read the local mirror.
    const reference=m.message_reference;
    const stamp=Date.parse(String(m.timestamp??""));
    if(!Number.isFinite(stamp)||stamp>at+60000)continue;
    qualified++;
    const sourceGuild=String(reference?.guild_id??guildId);
    const sourceChannel=String(reference?.channel_id??channelId);
    const sourceMessage=String(reference?.message_id??m.id);
    const original=SNOW.test(String(reference?.guild_id??"")) &&
      SNOW.test(String(reference?.channel_id??"")) &&
      SNOW.test(String(reference?.message_id??"")) &&
      SNOW.test(sourceGuild)&&SNOW.test(sourceChannel)&&SNOW.test(sourceMessage);
    const link=original
      ? "https://discord.com/channels/"+sourceGuild+"/"+sourceChannel+"/"+sourceMessage
      : "https://discord.com/channels/"+guildId+"/"+channelId+"/"+m.id;
    const headline=tidy(embeds[0]?.title||raw.split(/\n/).find((x:string)=>x.trim())||"Komunikat Dalamud",110);
    const etaMatch=/\b(?:no|unknown|not announced|no confirmed)\s+(?:ETA|estimated (?:time|date))\b|\b(?:do not|don\x27t|does not|doesn\x27t) have (?:an? )?ETA\b/i.test(full)
      ?null:full.match(/\b(?:ETA|estimated (?:time|release)|expected (?:by|around|at))\s*[:\-]?\s*([^.!?]{3,110})/i);
    const reasonMatch=full.match(/\b(?:because|due to|caused by|waiting for)\s+([^.!?]{8,180})/i);
    candidates.push({
      messageId:String(m.id),channelId,guildId,headline,
      excerpt:tidy(full,510),author:author||"XIVLauncher & Dalamud",
      sourceUrl:link,at:stamp,state:status,
      eta:etaMatch?tidy(etaMatch[1],100):"",servers:serverStatus(full),patch:patchName(full),
      reason:reasonMatch?tidy(reasonMatch[1],180):"",sourceKind:"discord-follow"
    });
  }
  candidates.sort((a,b)=>a.at-b.at||a.messageId.localeCompare(b.messageId));
  let status:DalamudOfficialStatus|undefined;
  for(const candidate of candidates)status=mergeDalamudStatus(status,candidate);
  return {status:status||null,inspected,followed,qualified};
}
export async function pollFollowedDalamud(env:Env,guildId:string,channelId:string,at=Date.now(),after=""){
  if(!SNOW.test(guildId)||!SNOW.test(channelId))throw Error("Invalid Discord source location");
  const base="channels/"+channelId+"/messages?limit=100";
  const cursor=SNOW.test(after)?after:"";
  let page=await discordFfxivRequest(env,base+(cursor?"&after="+cursor:""));
  if(!Array.isArray(page))throw Error("Discord messages response invalid");
  const messages:any[]=[];
  const id=(m:any)=>String(m?.id??"");
  const newer=(a:string,b:string)=>BigInt(a)>BigInt(b);
  // A full page may be a burst. Walk backwards without advancing the cursor
  // until all returned new notices have been processed; the bootstrap is 100 messages.
  for(let i=0;;i++){
    const valid=page.filter((m:any)=>SNOW.test(id(m)));
    messages.push(...valid.filter((m:any)=>!cursor||newer(id(m),cursor)));
    if(!cursor||page.length<100||valid.some((m:any)=>!newer(id(m),cursor)))break;
    if(i>=9||!valid.length)throw Error("Dalamud source backlog exceeds safe scan");
    const oldest=valid.map(id).reduce((a:string,b:string)=>newer(a,b)?b:a);
    page=await discordFfxivRequest(env,base+"&before="+oldest);
    if(!Array.isArray(page))throw Error("Discord messages response invalid");
  }
  const lastId=messages.map(id).reduce((a:string,b:string)=>!a||newer(b,a)?b:a,cursor);
  return {...parseFollowedDalamudMessages(messages,guildId,channelId,at),lastId};
}

// Confirmed KazWolfe statement supplied by the user from the official
// #announcements channel. Keep its real date (10 Nov 2026, 23:05 CET) and
// internally retain screenshot provenance. Never invent a Discord message ID
// or private-server link. A newer forwarded announcement supersedes it.
export function confirmedPatch758Announcement():DalamudOfficialStatus{
  return {
    messageId:"manual-screenshot-kazwolfe-758-20261110",
    channelId:"",guildId:"",
    headline:"Patch 7.58 - Dalamud Updated",
    author:"KazWolfe • XIVLauncher & Dalamud",
    at:Date.parse("2026-11-10T22:05:00Z"),
    state:"available",servers:"available",patch:"7.58",eta:"",sourceUrl:"",sourceKind:"user-screenshot",
    excerpt:"Po patchu 7.58 serwery FFXIV i pluginy Dalamuda zostały przywrócone. Graczom będącym w grze zalecono dokończenie aktywności przed restartem klienta.",
    support:"Jeśli pluginy nie działają: dodaj Dalamud i XIVLauncher do wyjątków antywirusa, spróbuj naprawy gry i uruchom ją bez pluginów z niestandardowych repozytoriów."
  };
}
