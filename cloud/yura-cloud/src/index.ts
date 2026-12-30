import { discordOnboardingInteraction, discordOnboardingAdmin, verifyOnboardingChat, syncDiscordVips } from "./discord-onboarding";
import { selfRolePanelAdmin,ensureSelfRolePanel } from "./discord-self-roles";
import { syncFcLinkshell,fcLinkshellStatus } from "./discord-fc-linkshell";
import { syncDiscordAutoRoles,getDiscordAutoRoles,saveDiscordAutoRoles } from "./discord-auto-roles";
import { ffxivNewsAdmin, scheduleFfxivNews } from "./ffxiv-news";

import { usageScope,measureUsage,usageRoute } from "./usage-telemetry";
import { renderZakole, normalizeZakoleRange, type ZakoleRange } from "./zakole";

interface Env {
  DB: D1Database;
  USAGE_METRICS?: AnalyticsEngineDataset;
  RAFFLE_CLOCK?: DurableObjectNamespace;
  TWITCH_CLIENT_ID: string;
  TWITCH_CLIENT_SECRET: string;
  TWITCH_BROADCASTER_ID: string;
  TWITCH_BOT_USER_ID: string;
  TWITCH_BOT_ACCESS_TOKEN: string;
  TWITCH_BOT_REFRESH_TOKEN: string;
  TWITCH_BROADCASTER_ACCESS_TOKEN: string;
  TWITCH_BROADCASTER_REFRESH_TOKEN: string;
  EVENTSUB_SECRET: string;
  ADMIN_KEY: string;
  DISCORD_BOT_TOKEN?: string;
  CLOUD_PUBLIC_URL?: string;
  POINTS_BASE_PER_10M?: string;
  POINTS_T1_PER_10M?: string;
  POINTS_T2_PER_10M?: string;
  POINTS_T3_PER_10M?: string;
  POINTS_VIP_BONUS_PER_10M?: string;
  POINTS_MOD_BONUS_PER_10M?: string;
  POINTS_ARTIST_BONUS_PER_10M?: string;
  POINTS_CHAT_MESSAGE?: string;
  EXP_PER_MESSAGE?: string;
  EXP_FIRST_MESSAGE_BONUS?: string;
  EXP_PER_LEVEL?: string;
  GAMBLE_COOLDOWN_SECONDS?: string;
}

type TwitchChatEvent = {
  broadcaster_user_id: string;
  chatter_user_id: string;
  chatter_user_login: string;
  chatter_user_name: string;
  message_id?: string;
  message: { text: string };
  badges?: Array<{ set_id: string; id: string; info?: string }>;
};

type Account = {
  twitch_user_id: string;
  login: string;
  display_name: string;
  points: number;
  watch_seconds: number;
  exp: number;
  exp_stream: number;
  exp_stream_key: string;
  last_level_up_utc: string;
  last_write_utc: string;
};

const CLOUD_VERSION = "3.3.182";
const PRESENCE_INTERVAL_MINUTES = 10;
const PRESENCE_SAMPLE_MAX_GAP_SECONDS = 180;

type PendingPresenceUser = {
  user_id: string;
  display_name: string;
  seconds: number;
  last_seen_utc: string;
};

type PendingPresenceState = {
  last_sample_utc: string;
  present_count: number;
  users: Record<string, PendingPresenceUser>;
};

const enc = new TextEncoder();
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), {
  status,
  headers: {
    "content-type": "application/json; charset=utf-8",
    "access-control-allow-origin": "*",
    "cache-control": "no-store"
  }
});
const nowIso = () => new Date().toISOString();
const num = (v: string | undefined, fallback: number) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
};
const norm = (v: string) => v.trim().replace(/^@/, "").toLowerCase();

async function setMeta(env: Env, key: string, value: string) {
  // No write amplification for unchanged state during periodic synchronization.
  await env.DB.prepare("INSERT INTO meta(key,value) VALUES(?1,?2) ON CONFLICT(key) DO UPDATE SET value=excluded.value WHERE meta.value<>excluded.value")
    .bind(key, value).run();
}

async function cloudFlag(env: Env, key: string, fallback = false) {
  // Final Minimal Cloud profile: these modules are Desktop-local even if an older D1
  // installation still contains stale "1" flags. Return before touching D1 so chat
  // messages do not spend reads on disabled history/timer/death/runtime features.
  if (key === "cloud_timers_enabled" ||
      key === "cloud_deaths_enabled" ||
      key === "cloud_stream_events_enabled" ||
      key === "cloud_history_enabled") return false;

  const row = await env.DB.prepare("SELECT value FROM meta WHERE key=?1").bind(key).first<{value:string}>();
  const raw = String(row?.value ?? "").trim();
  if (!raw) return fallback;
  return raw === "1" || raw.toLowerCase() === "true" || raw.toLowerCase() === "on";
}

// Single source for the Cloud chat/leaderboard bot blacklist.
const RANKING_BOT_LOGINS = [
  "yuranetwork", "yuranetworkttv", "streamelements", "nightbot", "sery_bot",
  "serybot", "streamlabs", "moobot", "fossabot", "creatisbot", "botrix"
] as const;

function knownBotLogin(login: string) {
  const x = norm(login);
  return RANKING_BOT_LOGINS.some(name => name === x) || x.includes("botrix");
}

async function logCloudEvent(env: Env, eventType: string, userLogin = "", displayName = "", detail = "", amount = 0) {
  if (!await cloudFlag(env, "cloud_history_enabled", false)) return;
  await env.DB.prepare(`INSERT INTO cloud_events(event_type,user_login,display_name,detail,amount,created_at_utc)
    VALUES(?1,?2,?3,?4,?5,?6)`)
    .bind(String(eventType||"").toUpperCase().slice(0,40), norm(userLogin||""), String(displayName||"").slice(0,120), String(detail||"").slice(0,1000), Math.trunc(Number(amount)||0), nowIso()).run();
}

async function cloudStatus(env: Env) {
  const rows = await env.DB.prepare(`SELECT key,value FROM meta WHERE key IN ('stream_live','stream_started_at_utc','last_presence_sample_utc','presence_count','last_points_awarded','last_watch_added_seconds','presence_pending_json','eventsub_chat_status','eventsub_last_check_utc','eventsub_last_error','eventsub_last_chat_utc','presence_last_error','chat_send_last_error','chat_send_last_error_utc','chat_command_last_error','chat_command_last_error_utc')`).all<{key:string,value:string}>();
  const meta = new Map<string, string>((rows.results ?? []).map(x => [String(x.key), String(x.value ?? "")] as [string, string]));
  const live = meta.get("stream_live") === "1";
  let pendingPresence: PendingPresenceState | null = null;
  try {
    const parsed:any = JSON.parse(meta.get("presence_pending_json") || "null");
    if (parsed && typeof parsed === "object") pendingPresence = parsed as PendingPresenceState;
  } catch {}
  return {
    ok: true, service: "YURA Cloud", version: CLOUD_VERSION, regular_commands_ready: true,
    stream_live: live, stream_started_at_utc: meta.get("stream_started_at_utc") || null,
    last_presence_sample_utc: pendingPresence?.last_sample_utc || meta.get("last_presence_sample_utc") || null,
    present_count: Math.max(0, Number(pendingPresence?.present_count ?? meta.get("presence_count") ?? 0) || 0),
    last_points_awarded: Math.max(0, Number(meta.get("last_points_awarded") ?? 0) || 0),
    last_watch_added_seconds: Math.max(0, Number(meta.get("last_watch_added_seconds") ?? 0) || 0),
    presence_interval_minutes: PRESENCE_INTERVAL_MINUTES,
    eventsub_chat_status: meta.get("eventsub_chat_status") || "unknown",
    eventsub_last_check_utc: meta.get("eventsub_last_check_utc") || null,
    eventsub_last_error: meta.get("eventsub_last_error") || null,
    eventsub_last_chat_utc: meta.get("eventsub_last_chat_utc") || null,
    presence_last_error: meta.get("presence_last_error") || "",
    chat_send_last_error: meta.get("chat_send_last_error") || "",
    chat_send_last_error_utc: meta.get("chat_send_last_error_utc") || null,
    chat_command_last_error: meta.get("chat_command_last_error") || "",
    chat_command_last_error_utc: meta.get("chat_command_last_error_utc") || null,
    discord_leave_status: "local",
    discord_leave_last_check_utc: null,
    discord_leave_last_error: null,
    discord_leave_last_user: null,
    community_watch_status: "manual",
    community_watch_last_check_utc: null,
    community_watch_last_error: null,
    community_followers_total: 0,
    community_subscribers_total: 0,
    community_subscribers_ready: false,
    community_subscribers: [],
    cloud_timers_enabled: false,
    cloud_deaths_enabled: false,
    cloud_stream_events_enabled: false,
    cloud_history_enabled: false,
    cloud_timers_status: "local",
    cloud_timers_last_run_utc: null,
    cloud_timers_last_error: null,
    cloud_timers_active: 0,
    death_state_ready: false,
    death_active_counter: 1,
    death_counts: [0,0,0],
    cloud_stream_last_event_utc: null
  };
}

async function hmacHex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(message));
  return [...new Uint8Array(sig)].map(x => x.toString(16).padStart(2, "0")).join("");
}

async function verifyEventSub(req: Request, env: Env, body: string): Promise<boolean> {
  const id = req.headers.get("Twitch-Eventsub-Message-Id") ?? "";
  const ts = req.headers.get("Twitch-Eventsub-Message-Timestamp") ?? "";
  const actual = req.headers.get("Twitch-Eventsub-Message-Signature") ?? "";
  if (!id || !ts || !actual || !env.EVENTSUB_SECRET) return false;
  const expected = "sha256=" + await hmacHex(env.EVENTSUB_SECRET, id + ts + body);
  if (actual.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < actual.length; i++) diff |= actual.charCodeAt(i) ^ expected.charCodeAt(i);
  return diff === 0;
}


let cachedAppAccessToken = "";
let cachedAppAccessTokenExpiresAt = 0;

async function getAppAccessToken(env: Env, forceRefresh = false) {
  if (!forceRefresh && cachedAppAccessToken && cachedAppAccessTokenExpiresAt > Date.now() + 300000)
    return cachedAppAccessToken;

  const params = new URLSearchParams({ client_id: env.TWITCH_CLIENT_ID, client_secret: env.TWITCH_CLIENT_SECRET, grant_type: "client_credentials" });
  const res = await fetch("https://id.twitch.tv/oauth2/token?" + params.toString(), { method: "POST" });
  if (!res.ok) throw new Error(`Twitch app token ${res.status}: ${await res.text()}`);
  const data:any = await res.json();
  cachedAppAccessToken = String(data.access_token ?? "");
  cachedAppAccessTokenExpiresAt = Date.now() + Math.max(60, Number(data.expires_in ?? 3600) - 60) * 1000;
  return cachedAppAccessToken;
}

async function getEventSubSubscriptions(env: Env) {
  const appToken = await getAppAccessToken(env);
  const res = await fetch("https://api.twitch.tv/helix/eventsub/subscriptions", {
    headers: { "Client-Id": env.TWITCH_CLIENT_ID, "Authorization": `Bearer ${appToken}` }
  });
  if (!res.ok) throw new Error(`EventSub list ${res.status}: ${await res.text()}`);
  const data:any = await res.json();
  return Array.isArray(data?.data) ? data.data : [];
}

function desiredEventSubSpecs(env: Env, callbackBase: string) {
  const callback = callbackBase.replace(/\/$/, "") + "/eventsub";
  return [
    { type: "channel.chat.message", version: "1", condition: { broadcaster_user_id: env.TWITCH_BROADCASTER_ID, user_id: env.TWITCH_BOT_USER_ID }, callback },
    { type: "stream.online", version: "1", condition: { broadcaster_user_id: env.TWITCH_BROADCASTER_ID }, callback },
    { type: "stream.offline", version: "1", condition: { broadcaster_user_id: env.TWITCH_BROADCASTER_ID }, callback },
    { type: "channel.ban", version: "1", condition: { broadcaster_user_id: env.TWITCH_BROADCASTER_ID }, callback },
    { type: "channel.subscription.message", version: "1", condition: { broadcaster_user_id: env.TWITCH_BROADCASTER_ID }, callback }
  ];
}

function sameEventSubCondition(type: string, actual: any, expected: any) {
  if (String(actual?.broadcaster_user_id ?? "") !== String(expected?.broadcaster_user_id ?? "")) return false;
  if (type === "channel.chat.message")
    return String(actual?.user_id ?? "") === String(expected?.user_id ?? "");
  return true;
}

async function ensureEventSub(env: Env, callbackBase: string) {
  const appToken = await getAppAccessToken(env);
  const existing = await getEventSubSubscriptions(env);
  const specs = desiredEventSubSpecs(env, callbackBase);
  const results:any[] = [];

  for (const spec of specs) {
    const matches = existing.filter((x:any) =>
      x?.type === spec.type &&
      sameEventSubCondition(spec.type, x?.condition, spec.condition) &&
      String(x?.transport?.method ?? "") === "webhook" &&
      String(x?.transport?.callback ?? "").replace(/\/$/, "") === spec.callback.replace(/\/$/, "")
    );
    const enabled = matches.find((x:any) => x?.status === "enabled");
    if (enabled) {
      results.push({ type: spec.type, ok: true, status: 200, subscription_status: "enabled", id: enabled.id, reused: true });
      continue;
    }
    const pending = matches.find((x:any) => x?.status === "webhook_callback_verification_pending");
    if (pending) {
      results.push({ type: spec.type, ok: true, status: 200, subscription_status: "webhook_callback_verification_pending", id: pending.id, reused: true });
      continue;
    }

    const res = await fetch("https://api.twitch.tv/helix/eventsub/subscriptions", {
      method: "POST",
      headers: { "Client-Id": env.TWITCH_CLIENT_ID, "Authorization": `Bearer ${appToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        type: spec.type,
        version: spec.version,
        condition: spec.condition,
        transport: { method: "webhook", callback: spec.callback, secret: env.EVENTSUB_SECRET }
      })
    });
    const text = await res.text();
    let parsed:any = null;
    try { parsed = text ? JSON.parse(text) : null; } catch { }
    const sub = Array.isArray(parsed?.data) ? parsed.data[0] : null;
    results.push({
      type: spec.type,
      status: res.status,
      ok: res.status === 202,
      subscription_status: sub?.status ?? null,
      id: sub?.id ?? null,
      response: res.status === 202 ? undefined : text
    });
  }

  const chat = results.find(x => x.type === "channel.chat.message");
  const chatHealthy = Boolean(chat?.ok) && ["enabled", "webhook_callback_verification_pending"].includes(String(chat?.subscription_status ?? ""));
  await env.DB.batch([
    env.DB.prepare("INSERT INTO meta(key,value) VALUES('eventsub_chat_status',?1) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
      .bind(chatHealthy ? String(chat.subscription_status) : `error:${chat?.status ?? 0}`),
    env.DB.prepare("INSERT INTO meta(key,value) VALUES('eventsub_last_check_utc',?1) ON CONFLICT(key) DO UPDATE SET value=excluded.value").bind(nowIso()),
    env.DB.prepare("INSERT INTO meta(key,value) VALUES('eventsub_last_error',?1) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
      .bind(chatHealthy ? "" : String(chat?.response ?? "channel.chat.message subscription unavailable").slice(0, 1000))
  ]);
  const timeout=results.find(x=>x.type==="channel.ban");
  await setMeta(env,"stats_timeout_status",timeout?.subscription_status==="enabled"?"enabled":"unavailable");
  return { ok: chatHealthy, results };
}

// Coordinate refresh ownership across Worker isolates using an expiring D1 lease.
const DESKTOP_PUBLIC_OAUTH_CLIENT_ID = "iiujtq3hqv5rvlqcb81n758jcjzgmh";
type OAuthKind = "bot" | "broadcaster";
async function withOAuthLease<T>(env: Env, kind: OAuthKind, work: () => Promise<T>): Promise<T> {
  const key = "oauth_refresh_lease_" + kind;
  for (let attempt = 0; attempt < 6; attempt++) {
    const owner = new Date(Date.now() + 90000).toISOString() + "|" + crypto.randomUUID();
    const acquired = await env.DB.prepare(`INSERT INTO meta(key,value) VALUES(?1,?2)
      ON CONFLICT(key) DO UPDATE SET value=excluded.value WHERE substr(meta.value,1,24)<=?3`)
      .bind(key, owner, nowIso()).run();
    if (Number(acquired.meta.changes ?? 0) > 0) {
      try { return await work(); }
      finally {
        try { await env.DB.prepare("DELETE FROM meta WHERE key=?1 AND value=?2").bind(key,owner).run(); }
        catch { /* Lease expires automatically. */ }
      }
    }
    await new Promise(resolve => setTimeout(resolve, 750));
  }
  throw new Error("Twitch OAuth refresh busy; retry shortly");
}
// Store a fingerprint only in the private D1 metadata, never in logs or API responses.
async function oauthGrantFingerprint(refresh:string):Promise<string>{
  const bytes=new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(refresh)));
  return Array.from(bytes,b=>b.toString(16).padStart(2,"0")).join("");
}
async function refreshUserToken(env: Env, kind: OAuthKind, observedRefresh: string, observedAccess: string) {
  return withOAuthLease(env, kind, async () => {
    const row = await env.DB.prepare("SELECT access_token,refresh_token,expires_at_utc FROM oauth_tokens WHERE kind=?1").bind(kind).first<any>();
    const access = String(row?.access_token || (kind === "bot" ? env.TWITCH_BOT_ACCESS_TOKEN : env.TWITCH_BROADCASTER_ACCESS_TOKEN) || "");
    const refresh = String(row?.refresh_token || (kind === "bot" ? env.TWITCH_BOT_REFRESH_TOKEN : env.TWITCH_BROADCASTER_REFRESH_TOKEN) || "");
    if (access && (access !== observedAccess || refresh !== observedRefresh) &&
        Date.parse(String(row?.expires_at_utc ?? "")) > Date.now() + 30000) return access;
    if (!refresh) throw new Error("Twitch OAuth refresh grant missing");
    let clientId = env.TWITCH_CLIENT_ID;
    let clientSecret = env.TWITCH_CLIENT_SECRET;
    if (kind === "broadcaster") {
      const syncedClientId = (await getMetaValue(env, "oauth_broadcaster_client_id")).trim();
      if (syncedClientId) {
        clientId = syncedClientId;
        if (clientId !== env.TWITCH_CLIENT_ID || clientId === DESKTOP_PUBLIC_OAUTH_CLIENT_ID) clientSecret = "";
      }
    }
    // Older Desktop versions copied the SAME one-use public refresh grant to
    // Cloud. Do not spend it, even if a legacy sync had already stored it.
    if(kind==="broadcaster" && clientId===DESKTOP_PUBLIC_OAUTH_CLIENT_ID &&
       (await getMetaValue(env,"oauth_broadcaster_owner"))!=="cloud")
      throw new Error("Separate CLOUD AUTH required; legacy Desktop refresh is blocked");
    const rejectedKey="oauth_refresh_rejected_"+kind;
    const fingerprint=await oauthGrantFingerprint(refresh);
    if(await getMetaValue(env,rejectedKey)===fingerprint)
      throw new Error("Twitch "+kind+" invalid refresh token; separate authorization required");
    const body = new URLSearchParams({grant_type:"refresh_token",refresh_token:refresh,client_id:clientId});
    if (clientSecret) body.set("client_secret",clientSecret);
    const res = await fetch("https://id.twitch.tv/oauth2/token",{method:"POST",body,signal:AbortSignal.timeout(20000)});
    if (!res.ok) {
      const detail = await res.json().catch(() => ({})) as any;
      const invalid = (res.status===400||res.status===401) && /invalid refresh token/i.test(String(detail?.message ?? ""));
      if(invalid) await setMeta(env,rejectedKey,fingerprint);
      throw new Error(`Twitch token refresh ${kind} HTTP ${res.status}${invalid ? " invalid refresh token" : ""}`);
    }
    const data:any = await res.json();
    const newAccess = String(data.access_token ?? "").trim();
    const newRefresh = String(data.refresh_token ?? "").trim();
    if (!newAccess || (!newRefresh && clientId === DESKTOP_PUBLIC_OAUTH_CLIENT_ID))
      throw new Error("Twitch returned incomplete OAuth refresh credentials");
    const expiresAt = new Date(Date.now()+Math.max(60,Number(data.expires_in ?? 3600)-60)*1000).toISOString();
    await env.DB.prepare(`INSERT INTO oauth_tokens(kind,access_token,refresh_token,expires_at_utc,updated_at_utc) VALUES(?1,?2,?3,?4,?5)
      ON CONFLICT(kind) DO UPDATE SET access_token=excluded.access_token,refresh_token=excluded.refresh_token,expires_at_utc=excluded.expires_at_utc,updated_at_utc=excluded.updated_at_utc`)
      .bind(kind,newAccess,newRefresh || refresh,expiresAt,nowIso()).run();
    return newAccess;
  });
}

async function getUserToken(env: Env, kind: "bot" | "broadcaster") {
  const row = await env.DB.prepare("SELECT access_token,refresh_token,expires_at_utc FROM oauth_tokens WHERE kind=?1").bind(kind).first<any>();
  const envAccess = kind === "bot" ? env.TWITCH_BOT_ACCESS_TOKEN : env.TWITCH_BROADCASTER_ACCESS_TOKEN;
  const envRefresh = kind === "bot" ? env.TWITCH_BOT_REFRESH_TOKEN : env.TWITCH_BROADCASTER_REFRESH_TOKEN;
  const access = String(row?.access_token || envAccess || "");
  const refresh = String(row?.refresh_token || envRefresh || "");
  const expires = row?.expires_at_utc ? Date.parse(String(row.expires_at_utc)) : 0;
  if (!access && refresh) return refreshUserToken(env, kind, refresh, access);
  if (expires && expires <= Date.now() + 30000 && refresh) return refreshUserToken(env, kind, refresh, access);
  return access;
}

async function twitchApi(env: Env, url: string, init: RequestInit = {}, kind: "bot" | "broadcaster" = "bot"): Promise<Response> {
  let token = await getUserToken(env, kind);
  const requestClientId = kind === "broadcaster"
    ? ((await getMetaValue(env, "oauth_broadcaster_client_id")).trim() || env.TWITCH_CLIENT_ID)
    : env.TWITCH_CLIENT_ID;
  const make = async (tok: string) => {
    const headers = new Headers(init.headers);
    headers.set("Client-Id", requestClientId);
    headers.set("Authorization", `Bearer ${tok}`);
    headers.set("Content-Type", "application/json");
    return fetch(url, { ...init, headers });
  };
  let res = await make(token);
  if (res.status === 401) {
    const row = await env.DB.prepare("SELECT refresh_token FROM oauth_tokens WHERE kind=?1").bind(kind).first<any>();
    const refresh = String(row?.refresh_token || (kind === "bot" ? env.TWITCH_BOT_REFRESH_TOKEN : env.TWITCH_BROADCASTER_REFRESH_TOKEN) || "");
    if (refresh) {
      token = await refreshUserToken(env, kind, refresh, token);
      res = await make(token);
    }
  }
  return res;
}

async function loadDiscordTwitchVips(env:Env) {
  const all:{user_id:string;user_login:string}[]=[];
  const seen=new Set<string>();
  let cursor="";
  do {
    const url="https://api.twitch.tv/helix/channels/vips?broadcaster_id="+encodeURIComponent(env.TWITCH_BROADCASTER_ID)+"&first=100"+(cursor?"&after="+encodeURIComponent(cursor):"");
    const res=await twitchApi(env,url,{},"broadcaster");
    if(!res.ok) throw new Error("Twitch VIP list HTTP "+res.status+"; check channel:manage:vips authorization.");
    const body:any=await res.json();
    if(!Array.isArray(body.data)||body.data.some((v:any)=>!v?.user_id||!v?.user_login)) throw new Error("Invalid Twitch VIP response.");
    all.push(...body.data.map((v:any)=>({user_id:String(v.user_id),user_login:String(v.user_login)})));
    cursor=String(body.pagination?.cursor||"");
    if(cursor&&seen.has(cursor)) throw new Error("Repeated VIP pagination cursor.");
    seen.add(cursor);
  } while(cursor);
  return all;
}

// Diagnostics are best-effort, and never decide whether a command executes.
function safeRuntimeError(error:unknown):string{
  return String(error instanceof Error ? error.message : error)
    .replace(/https?:\/\/[^\s]+/gi,"[URL]")
    .replace(/(?:Bearer\s+|access_token[=:]\s*|refresh_token[=:]\s*|client_secret[=:]\s*)[^\s&,"]+/gi,"[credential]")
    .replace(/[\r\n]+/g," ").slice(0,300);
}
async function rememberRuntimeError(env:Env,key:"presence_last_error"|"chat_send_last_error"|"chat_command_last_error",error:unknown){
  try{
    const message=safeRuntimeError(error);
    const previous=await env.DB.prepare("SELECT key,value FROM meta WHERE key IN (?1,?2)").bind(key,key+"_utc").all<{key:string;value:string}>();
    const prior=new Map((previous.results??[]).map(x=>[x.key,x.value]));
    if(prior.get(key)===message && Date.now()-Date.parse(prior.get(key+"_utc")??"")<15*60000)return;
    await env.DB.batch([
      env.DB.prepare("INSERT INTO meta(key,value) VALUES(?1,?2) ON CONFLICT(key) DO UPDATE SET value=excluded.value WHERE meta.value<>excluded.value")
        .bind(key,message),
      env.DB.prepare("INSERT INTO meta(key,value) VALUES(?1,?2) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
        .bind(key+"_utc",nowIso())
    ]);
  }catch(e){console.warn("Runtime diagnostic unavailable",key,safeRuntimeError(e));}
}
async function sendChat(env: Env, message: string, replyParentMessageId?: string) {
  // Use an App Access Token for the actual send. The durable bot/broadcaster grants
  // authorize the app; App Access is what makes Twitch render the official Chat Bot badge.
  const payload: Record<string, string> = {
    broadcaster_id: env.TWITCH_BROADCASTER_ID,
    sender_id: env.TWITCH_BOT_USER_ID,
    message: message.slice(0, 500)
  };
  if (replyParentMessageId) payload.reply_parent_message_id = replyParentMessageId;

  const make = async (token: string) => fetch("https://api.twitch.tv/helix/chat/messages", {
    method: "POST",
    headers: {
      "Client-Id": env.TWITCH_CLIENT_ID,
      "Authorization": `Bearer ${token}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify(payload)
  });

  try{
    let appToken = await getAppAccessToken(env);
    let res = await make(appToken);
    if (res.status === 401) {
      appToken = await getAppAccessToken(env, true);
      res = await make(appToken);
    }
    if (!res.ok) throw new Error(`Twitch chat send HTTP ${res.status}`);
    const result:any=await res.json();
    // Helix can return 200 even when the message was dropped by Twitch.
    // Do not retry an uncertain send or re-execute a points transaction.
    const sent=result?.data?.[0];
    if(sent?.is_sent!==true)throw new Error("Twitch chat not confirmed: "+String(sent?.drop_reason?.code||"missing confirmation").slice(0,100));
  }catch(e){
    await rememberRuntimeError(env,"chat_send_last_error",e);
    throw e;
  }
}

async function ensureAccount(env: Env, userId: string, loginRaw: string, displayRaw: string) {
  const login = norm(loginRaw);
  const display = displayRaw.trim() || login;
  const now = nowIso();
  await env.DB.prepare(`
    INSERT INTO accounts(login,twitch_user_id,display_name,created_at_utc,last_write_utc)
    VALUES(?1,?2,?3,?4,?4)
    ON CONFLICT(login) DO UPDATE SET
      twitch_user_id=CASE WHEN excluded.twitch_user_id<>'' THEN excluded.twitch_user_id ELSE accounts.twitch_user_id END,
      display_name=excluded.display_name,
      last_write_utc=excluded.last_write_utc
  `).bind(login, userId ?? "", display, now).run();
}

async function addPoints(env: Env, userId: string, loginRaw: string, displayRaw: string, delta: number, reason: string, source: string) {
  const login = norm(loginRaw);
  await ensureAccount(env, userId, login, displayRaw);
  const row = await env.DB.prepare("SELECT points, display_name FROM accounts WHERE login=?1 LIMIT 1").bind(login).first<{points:number,display_name:string}>();
  const before = Number(row?.points ?? 0);
  const after = Math.max(0, before + Math.trunc(delta));
  const actual = after - before;
  const now = nowIso();
  await env.DB.batch([
    env.DB.prepare("UPDATE accounts SET points=?1,last_write_utc=?2 WHERE login=?3").bind(after, now, login),
    env.DB.prepare(`INSERT INTO transactions(twitch_user_id,login,display_name,delta,balance_after,reason,source,created_at_utc)
      VALUES(?1,?2,?3,?4,?5,?6,?7,?8)`)
      .bind(userId ?? "", login, displayRaw || row?.display_name || login, actual, after, reason, source, now)
  ]);
  return after;
}

async function getAccount(env: Env, loginRaw: string): Promise<Account | null> {
  const login = norm(loginRaw);
  const row = await env.DB.prepare(`SELECT twitch_user_id,login,display_name,points,(watch_seconds+watch_seed_seconds) total_watch_seconds,exp,exp_stream,exp_stream_key,last_level_up_utc,last_write_utc FROM accounts WHERE login=?1 LIMIT 1`).bind(login).first<any>();
  if (!row) return null;
  return {
    twitch_user_id: row.twitch_user_id ?? "",
    login: row.login,
    display_name: row.display_name,
    points: Number(row.points ?? 0),
    watch_seconds: Number(row.total_watch_seconds ?? 0),
    exp: Math.max(0, Number(row.exp ?? 0) || 0),
    exp_stream: Math.max(0, Number(row.exp_stream ?? 0) || 0),
    exp_stream_key: String(row.exp_stream_key ?? ""),
    last_level_up_utc: String(row.last_level_up_utc ?? ""),
    last_write_utc: row.last_write_utc ?? ""
  };
}

function formatWatch(seconds: number) {
  const totalMinutes = Math.floor(Math.max(0, seconds) / 60);
  const days = Math.floor(totalMinutes / 1440);
  const hours = Math.floor((totalMinutes % 1440) / 60);
  const minutes = totalMinutes % 60;
  return `${days}d ${String(hours).padStart(2,"0")}h ${String(minutes).padStart(2,"0")}m`;
}

type CommandConfig = {
  enabled: boolean;
  alwaysOnline: boolean;
  streamOn: boolean;
  aliases: string;
  permission: "EVERYONE" | "VIP" | "MOD_BROADCASTER" | "BROADCASTER";
  userCooldown: number;
  globalCooldown: number;
  winPercent?: number;
  critWinPercent?: number;
  defaultDurationSeconds?: number;
  joinConfirmation?: boolean;
  warning20Seconds?: boolean;
  warningFinalThird?: boolean;
};

type CommandSettings = Record<string, CommandConfig>;

type CustomCommandConfig = {
  zakoleRange?: ZakoleRange;
  id: string;
  enabled: boolean;
  aliases: string;
  message: string;
  userCooldown: number;
  globalCooldown: number;
  permission: "EVERYONE" | "VIP" | "MOD_BROADCASTER" | "BROADCASTER";
  alwaysOnline: boolean;
  streamOn: boolean;
  onlyWhenLive: boolean;
};

function defaultCommandSettings(env: Env): CommandSettings {
  return {
    points: { enabled:true, alwaysOnline:false, streamOn:true, aliases:"!points,!pkt,!yura", permission:"EVERYONE", userCooldown:0, globalCooldown:0 },
    gamble: { enabled:true, alwaysOnline:false, streamOn:true, aliases:"!gamble", permission:"EVERYONE", userCooldown:num(env.GAMBLE_COOLDOWN_SECONDS,30), globalCooldown:0, winPercent:50, critWinPercent:1 },
    pokemon: { enabled:true, alwaysOnline:true, streamOn:true, aliases:"!pokemon", permission:"EVERYONE", userCooldown:0, globalCooldown:1 },
    pokeroll: { enabled:true, alwaysOnline:true, streamOn:true, aliases:"!pokeroll", permission:"EVERYONE", userCooldown:0, globalCooldown:1 },
    pokeslots: { enabled:true, alwaysOnline:true, streamOn:true, aliases:"!pokeslots,!pokeslot", permission:"EVERYONE", userCooldown:0, globalCooldown:1 },
    pokebuy: { enabled:true, alwaysOnline:true, streamOn:true, aliases:"!pokebuy", permission:"EVERYONE", userCooldown:0, globalCooldown:1 },
    pokesell: { enabled:true, alwaysOnline:true, streamOn:true, aliases:"!pokesell", permission:"EVERYONE", userCooldown:0, globalCooldown:1 },
    pokeaccept: { enabled:true, alwaysOnline:true, streamOn:true, aliases:"!pokeaccept", permission:"EVERYONE", userCooldown:0, globalCooldown:1 },
    pokecancel: { enabled:true, alwaysOnline:true, streamOn:true, aliases:"!pokecancel", permission:"EVERYONE", userCooldown:0, globalCooldown:1 },
    top: { enabled:true, alwaysOnline:false, streamOn:true, aliases:"!top,!toppoints", permission:"EVERYONE", userCooldown:0, globalCooldown:0 },
    accountage: { enabled:true, alwaysOnline:false, streamOn:true, aliases:"!accountage", permission:"EVERYONE", userCooldown:15, globalCooldown:5 },
    followage: { enabled:true, alwaysOnline:false, streamOn:true, aliases:"!followage", permission:"EVERYONE", userCooldown:15, globalCooldown:5 },
    uptime: { enabled:true, alwaysOnline:false, streamOn:true, aliases:"!uptime", permission:"EVERYONE", userCooldown:15, globalCooldown:5 },
    watchtime: { enabled:true, alwaysOnline:false, streamOn:true, aliases:"!watchtime,!czas", permission:"EVERYONE", userCooldown:15, globalCooldown:5 },
    add: { enabled:true, alwaysOnline:false, streamOn:true, aliases:"!add,!addpoints,!addpkt", permission:"MOD_BROADCASTER", userCooldown:0, globalCooldown:0 },
    remove: { enabled:true, alwaysOnline:false, streamOn:true, aliases:"!remove,!removepoints,!removepkt", permission:"MOD_BROADCASTER", userCooldown:0, globalCooldown:0 },
    deaths: { enabled:true, alwaysOnline:true, streamOn:true, aliases:"!dedge,!deska", permission:"EVERYONE", userCooldown:0, globalCooldown:0 },
    deathsAmount: { enabled:false, alwaysOnline:false, streamOn:false, aliases:"!dedges,!deski", permission:"EVERYONE", userCooldown:0, globalCooldown:0 },
    raffle: { enabled:true, alwaysOnline:false, streamOn:true, aliases:"!raffle", permission:"MOD_BROADCASTER", userCooldown:1, globalCooldown:1, defaultDurationSeconds:60, joinConfirmation:true, warning20Seconds:true },
    sraffle: { enabled:true, alwaysOnline:false, streamOn:true, aliases:"!sraffle", permission:"MOD_BROADCASTER", userCooldown:1, globalCooldown:1, defaultDurationSeconds:60, joinConfirmation:true, warning20Seconds:true },
    autoraffle: { enabled:true, alwaysOnline:false, streamOn:true, aliases:"!autoraffle", permission:"MOD_BROADCASTER", userCooldown:1, globalCooldown:1 },
    jackpot: { enabled:true, alwaysOnline:false, streamOn:true, aliases:"!jackpot", permission:"EVERYONE", userCooldown:1, globalCooldown:1, defaultDurationSeconds:60, joinConfirmation:false },
    alertcontrol: { enabled:true, alwaysOnline:false, streamOn:true, aliases:"!alert", permission:"MOD_BROADCASTER", userCooldown:1, globalCooldown:0 },
    cancelraffle: { enabled:true, alwaysOnline:false, streamOn:true, aliases:"!cancelraffle,!rafflecancel", permission:"MOD_BROADCASTER", userCooldown:1, globalCooldown:1 }
  };
}

function normalizePermission(value: unknown, fallback: CommandConfig["permission"]): CommandConfig["permission"] {
  const v = String(value ?? "").trim().toUpperCase();
  return v === "EVERYONE" || v === "VIP" || v === "MOD_BROADCASTER" || v === "BROADCASTER" ? v : fallback;
}

function normalizeAliases(value: unknown, fallback: string): string {
  const raw = String(value ?? fallback);
  // UI accepts aliases separated by spaces, commas, semicolons or new lines.
  // Canonicalize all of them here so OWN and built-in commands behave identically.
  const out = raw.split(/[\s,;]+/).map(x => x.trim().toLowerCase()).filter(Boolean).map(x => x.startsWith("!") ? x : "!"+x);
  return [...new Set(out)].join(",") || fallback;
}

// Parse the indexed config once per chat command. Reuse it for policy,
// analytics, custom messages and the master flag without isolate-stale caching.
async function readCommandConfig(env:Env):Promise<any>{
  const row=await env.DB.prepare("SELECT value FROM meta WHERE key='command_settings_json' LIMIT 1").first<{value:string}>();
  try{return row?.value?JSON.parse(row.value):null;}catch{return null;}
}
async function loadCommandSettings(env: Env, raw?:any): Promise<CommandSettings> {
  const defaults = defaultCommandSettings(env);
  if(raw===undefined)raw=await readCommandConfig(env);
  if (!raw) return defaults;
  try {
    for (const key of Object.keys(defaults)) {
      const src = raw?.[key];
      if (!src || typeof src !== "object") continue;
      const base = defaults[key];
      const normalized: CommandConfig = {
        enabled: typeof src.enabled === "boolean" ? src.enabled : base.enabled,
        alwaysOnline: typeof src.alwaysOnline === "boolean" ? src.alwaysOnline : base.alwaysOnline,
        streamOn: typeof src.streamOn === "boolean" ? src.streamOn : base.streamOn,
        aliases: normalizeAliases(src.aliases, base.aliases),
        permission: normalizePermission(src.permission, base.permission),
        userCooldown: Math.max(0, Math.min(3600, Math.trunc(Number(src.userCooldown ?? base.userCooldown) || 0))),
        globalCooldown: Math.max(0, Math.min(3600, Math.trunc(Number(src.globalCooldown ?? base.globalCooldown) || 0)))
      };
      if (key === "gamble") {
        normalized.winPercent = Math.max(0, Math.min(100, Number(src.winPercent ?? base.winPercent ?? 50) || 0));
        normalized.critWinPercent = Math.max(0, Math.min(100 - normalized.winPercent, Number(src.critWinPercent ?? base.critWinPercent ?? 1) || 0));
      }
      if (key === "raffle" || key === "sraffle" || key === "jackpot") {
        normalized.defaultDurationSeconds = Math.max(5, Math.min(3600, Math.trunc(Number(src.defaultDurationSeconds ?? base.defaultDurationSeconds ?? 60) || 60)));
        normalized.joinConfirmation = typeof src.joinConfirmation === "boolean" ? src.joinConfirmation : (base.joinConfirmation ?? true);
        normalized.warning20Seconds = typeof src.warning20Seconds === "boolean" ? src.warning20Seconds : (base.warning20Seconds ?? true);
      }
      defaults[key] = normalized;
    }
  } catch {}
  return defaults;
}

async function loadCustomCommands(env: Env, raw?:any): Promise<CustomCommandConfig[]> {
  if(raw===undefined)raw=await readCommandConfig(env);
  if (!raw) return [];
  try {
    if (!Array.isArray(raw?.customCommands)) return [];
    return raw.customCommands.slice(0,100).map((src:any, index:number) => ({
      id: String(src?.id ?? `custom-${index}`).slice(0,80),
      enabled: typeof src?.enabled === "boolean" ? src.enabled : true,
      aliases: normalizeAliases(src?.aliases, ""),
      message: String(src?.message ?? "").slice(0,500),
      ...(src?.zakoleRange != null ? {zakoleRange:normalizeZakoleRange(src.zakoleRange)} : {}),
      userCooldown: Math.max(0, Math.min(3600, Math.trunc(Number(src?.userCooldown ?? 0) || 0))),
      globalCooldown: Math.max(0, Math.min(3600, Math.trunc(Number(src?.globalCooldown ?? 0) || 0))),
      permission: normalizePermission(src?.permission, "EVERYONE"),
      alwaysOnline: typeof src?.alwaysOnline === "boolean" ? src.alwaysOnline : true,
      streamOn: typeof src?.streamOn === "boolean" ? src.streamOn : true,
      onlyWhenLive: typeof src?.onlyWhenLive === "boolean" ? src.onlyWhenLive : false
    })).filter((x:CustomCommandConfig) => x.aliases && x.message);
  } catch { return []; }
}

function commandMasterEnabled(raw:any):boolean {
  return typeof raw?.masterEnabled === "boolean" ? raw.masterEnabled : true;
}

function commandMatchesConfig(cmd: string, cfg: CommandConfig, _masterEnabled: boolean) {
  return cfg.enabled && cfg.aliases.split(",").map(x=>x.trim().toLowerCase()).includes(cmd);
}

function commandLevenshtein(left: string, right: string) {
  if (!left.length) return right.length;
  if (!right.length) return left.length;
  let previous = Array.from({length:right.length+1}, (_,i)=>i);
  let current = new Array<number>(right.length+1);
  for (let i=1;i<=left.length;i++) {
    current[0] = i;
    for (let j=1;j<=right.length;j++) {
      const cost = left[i-1] === right[j-1] ? 0 : 1;
      current[j] = Math.min(current[j-1]+1, previous[j]+1, previous[j-1]+cost);
    }
    [previous,current] = [current,previous];
  }
  return previous[right.length];
}

function commandUsageForSuggestion(key: string, cfg: CommandConfig) {
  const primary = cfg.aliases.split(",").map(x=>x.trim()).find(Boolean) || `!${key}`;
  if (key === "gamble") return `${primary} <kwota|procent%|all>`;
  if (key === "pokemon") return `${primary} (darmowe pierwsze losowanie / sprawdzenie)`;
  if (key === "pokeroll") return `${primary} [nazwa Pokémona] (5 000 YURA)`;
  if (key === "pokeslots") return `${primary} (cennik slotów)`;
  if (key === "pokebuy") return `${primary} (kup następne miejsce)`;
  if (key === "pokesell") return `${primary} @nick <pokemon> <kwota min. 10000>`;
  if (key === "pokeaccept") return `${primary} <pokemon> <kwota oferty>`;
  if (key === "watchtime") return `${primary} [@nick]`;
  if (key === "add") return `${primary} @nick <liczba> lub ${primary} all <liczba>`;
  if (key === "remove") return `${primary} @nick <liczba>`;
  return primary;
}

function findYuraPointsCommandSuggestion(cmd: string, settings: CommandSettings, masterEnabled = true) {
  const keys = ["points","gamble","pokemon","pokeroll","pokeslots","pokebuy","pokesell","pokeaccept","pokecancel","top","watchtime","add","remove"];
  if (!cmd.startsWith("!") || cmd.length < 4) return "";
  let best = "";
  let bestDistance = Number.POSITIVE_INFINITY;
  for (const key of keys) {
    const cfg = settings[key];
    if (!cfg?.enabled) continue;
    for (const aliasRaw of cfg.aliases.split(",")) {
      const alias = aliasRaw.trim().toLowerCase();
      if (!alias) continue;
      const distance = commandLevenshtein(cmd, alias);
      const threshold = Math.max(cmd.length, alias.length) <= 6 ? 1 : 2;
      if (distance <= threshold && distance < bestDistance) {
        bestDistance = distance;
        best = commandUsageForSuggestion(key,cfg);
      }
    }
  }
  return best;
}

function commandPermissionAllows(event: TwitchChatEvent, env: Env, permission: CommandConfig["permission"]) {
  const badges = new Set((event.badges ?? []).map(x => x.set_id));
  const broadcaster = event.chatter_user_id === env.TWITCH_BROADCASTER_ID || badges.has("broadcaster");
  const moderator = badges.has("moderator");
  const vip = badges.has("vip");
  if (permission === "BROADCASTER") return broadcaster;
  if (permission === "MOD_BROADCASTER") return broadcaster || moderator;
  if (permission === "VIP") return broadcaster || moderator || vip;
  return true;
}

async function tryEnterCloudCommandCooldown(env: Env, commandKey: string, userId: string, cfg: CommandConfig) {
  const now = Date.now();
  const checks = [
    { id:"*", seconds:cfg.globalCooldown },
    { id:userId || "unknown", seconds:cfg.userCooldown }
  ];
  for (const check of checks) {
    if (check.seconds <= 0) continue;
    const row = await env.DB.prepare("SELECT expires_at_utc FROM command_cooldowns WHERE command_key=?1 AND user_id=?2")
      .bind(commandKey, check.id).first<{expires_at_utc:string}>();
    if (row?.expires_at_utc && Date.parse(row.expires_at_utc) > now) return false;
  }
  for (const check of checks) {
    if (check.seconds <= 0) continue;
    await env.DB.prepare(`INSERT INTO command_cooldowns(command_key,user_id,expires_at_utc) VALUES(?1,?2,?3)
      ON CONFLICT(command_key,user_id) DO UPDATE SET expires_at_utc=excluded.expires_at_utc`)
      .bind(commandKey, check.id, new Date(now + check.seconds*1000).toISOString()).run();
  }
  return true;
}

// Only successful Jackpot starts consume a cooldown; invalid attempts must reply.
// v2 ignores historical jackpot cooldown rows written before input validation.
const JACKPOT_START_COOLDOWN_KEY = "jackpot-start-v2";
async function remainingJackpotCooldownSeconds(env:Env,userId:string,cfg:CommandConfig):Promise<number> {
  const now=Date.now();
  let remaining=0;
  for(const check of [{id:"*",seconds:cfg.globalCooldown},{id:userId||"unknown",seconds:cfg.userCooldown}]) {
    if(check.seconds<=0)continue;
    const row=await env.DB.prepare("SELECT expires_at_utc FROM command_cooldowns WHERE command_key=?1 AND user_id=?2")
      .bind(JACKPOT_START_COOLDOWN_KEY,check.id).first<{expires_at_utc:string}>();
    const until=Date.parse(String(row?.expires_at_utc||""));
    if(Number.isFinite(until))remaining=Math.max(remaining,Math.ceil((until-now)/1000));
  }
  return Math.max(0,remaining);
}
// Shared, atomic global cooldown/lock for all YURA prize draws.
const RAFFLE_SHARED_START_KEY="raffle-family-v1";
async function enterSharedRaffleStartGate(env:Env,durationSeconds:number,globalCooldownSeconds:number):Promise<number> {
  const now=Date.now();
  const blockMs=Math.max(15000,Math.max(5,durationSeconds)*1000,Math.max(0,globalCooldownSeconds)*1000);
  const end=new Date(now+blockMs).toISOString();
  const current=new Date(now).toISOString();
  const row=await env.DB.prepare(`INSERT INTO command_cooldowns(command_key,user_id,expires_at_utc)
    VALUES(?1,'*',?2)
    ON CONFLICT(command_key,user_id) DO UPDATE SET expires_at_utc=excluded.expires_at_utc
    WHERE command_cooldowns.expires_at_utc<=?3`).bind(RAFFLE_SHARED_START_KEY,end,current).run();
  if(Number(row.meta?.changes||0)===1)return 0;
  const existing=await env.DB.prepare(`SELECT expires_at_utc FROM command_cooldowns WHERE command_key=?1 AND user_id='*'`)
    .bind(RAFFLE_SHARED_START_KEY).first<{expires_at_utc:string}>();
  return Math.max(1,Math.ceil((Date.parse(String(existing?.expires_at_utc||""))-now)/1000)||1);
}
async function tryStartRaffleFamily(env:Env,display:string,durationSeconds:number,cfg:CommandConfig):Promise<boolean>{
  const wait=await enterSharedRaffleStartGate(env,durationSeconds,cfg.globalCooldown);
  if(wait>0){await sendChat(env,`🎟️ @${display} trwa losowanie lub wspólny cooldown Raffle/Jackpot. Spróbuj za ${wait} s.`);return false;}
  return true;
}
function formatAge(iso: string) {
  const started = Date.parse(iso);
  if (!Number.isFinite(started)) return "0 dni";
  const days = Math.max(0, Math.floor((Date.now()-started)/86400000));
  const years = Math.floor(days/365), months = Math.floor((days%365)/30), rest = (days%365)%30;
  const parts:string[] = [];
  if (years) parts.push(`${years} r.`);
  if (months) parts.push(`${months} mies.`);
  if (rest || !parts.length) parts.push(`${rest} dni`);
  return parts.join(" ");
}

function isYuraPointsBotLogin(login: string) {
  const value = norm(login);
  return value === "yuranetwork" || value === "yuranetworkttv" || value === "streamelements" ||
    value === "nightbot" || value === "sery_bot" || value === "serybot" || value === "creatisbot" || value.includes("botrix");
}

async function getCurrentChatters(env: Env) {
  const result:any[] = [];
  let cursor = "";
  do {
    let url = `https://api.twitch.tv/helix/chat/chatters?broadcaster_id=${encodeURIComponent(env.TWITCH_BROADCASTER_ID)}&moderator_id=${encodeURIComponent(env.TWITCH_BOT_USER_ID)}&first=1000`;
    if (cursor) url += `&after=${encodeURIComponent(cursor)}`;
    const res = await twitchApi(env, url, {}, "bot");
    if (!res.ok) throw new Error(`Get Chatters ${res.status}: ${await res.text()}`);
    const body:any = await res.json();
    if (Array.isArray(body?.data)) result.push(...body.data);
    cursor = String(body?.pagination?.cursor ?? "");
  } while (cursor);
  const seen = new Set<string>();
  return result.filter((item:any) => {
    const login = norm(item?.user_login ?? "");
    if (!login || item?.user_id === env.TWITCH_BOT_USER_ID || isYuraPointsBotLogin(login) || seen.has(login)) return false;
    seen.add(login);
    return true;
  });
}

async function twitchUserByLogin(env: Env, login: string) {
  // Get Users accepts a normal user access token. Reuse the already-working bot
  // OAuth token instead of minting an app token, so Regular commands do not
  // depend on TWITCH_CLIENT_SECRET just to read public Twitch data.
  const res = await twitchApi(env, `https://api.twitch.tv/helix/users?login=${encodeURIComponent(norm(login))}`, {}, "bot");
  if (!res.ok) return null;
  const body:any = await res.json();
  return Array.isArray(body?.data) && body.data.length ? body.data[0] : null;
}


type YuraRaffleEntry = { userId:string; login:string; display:string };
type YuraRaffleState = { active:boolean; mode:"single"|"multi"|"auto"|"jackpot"; prize:number; id?:string; jackpotId?:number; endsAtUtc:string; durationSeconds?:number; entries:YuraRaffleEntry[]; winnerCount?:number; warningSent?:boolean; joinConfirmation?:boolean; warning20Seconds?:boolean; warningFinalThird?:boolean };

async function getYuraRaffleState(env: Env): Promise<YuraRaffleState | null> {
  const raw = await getMetaValue(env,"yura_raffle_state_json");
  if (!raw) return null;
  try { return JSON.parse(raw) as YuraRaffleState; } catch { return null; }
}

async function setYuraRaffleState(env: Env, state: YuraRaffleState | null) {
  await setMeta(env,"yura_raffle_state_json", state ? JSON.stringify(state) : "");
}

// Compare-and-swap prevents a timer/chat/cron race from paying a normal raffle twice
// or re-opening it when a late join or warning writes an outdated snapshot.
function isTimedManualRaffle(state:YuraRaffleState|null): state is YuraRaffleState {
  return !!state?.active && (state.mode==="single" || state.mode==="multi");
}
async function replaceManualRaffleState(env:Env, previous:YuraRaffleState, next:YuraRaffleState|null) {
  const updated=await env.DB.prepare("UPDATE meta SET value=?1 WHERE key='yura_raffle_state_json' AND value=?2")
    .bind(next?JSON.stringify(next):"",JSON.stringify(previous)).run();
  return Number(updated.meta.changes??0)===1;
}
function nextRaffleAlarm(state:YuraRaffleState):number {
  const ends=Date.parse(state.endsAtUtc);
  if(!Number.isFinite(ends)) return Date.now()+1000;
  if(!state.warningSent && state.warningFinalThird!==false && state.warning20Seconds!==false) {
    const duration=Math.max(5,Math.min(3600,Math.trunc(Number(state.durationSeconds??60))||60));
    const warning=ends-Math.max(1,Math.ceil(duration/3))*1000;
    if(Date.now()<ends) return Math.max(Date.now()+100,warning);
  }
  return Math.max(Date.now()+100,ends);
}
async function armRaffleClock(env:Env) {
  if(!env.RAFFLE_CLOCK) return;
  try {
    const stub=env.RAFFLE_CLOCK.get(env.RAFFLE_CLOCK.idFromName("main"));
    const result=await stub.fetch("https://raffle-clock.internal/rearm",{method:"POST"});
    if(!result.ok) throw new Error("clock HTTP "+result.status);
  } catch(e) {
    console.warn("YURA raffle clock arm failed; cron recovery remains enabled",String(e));
  }
}
export class RaffleClock {
  constructor(private state:DurableObjectState, private env:Env) {}
  private async rearm(env:Env=this.env) {
    const current=await getYuraRaffleState(env);
    if(!current?.active || !(current.mode==="single" || current.mode==="multi" || current.mode==="jackpot")) return;
    await this.state.storage.setAlarm(Math.max(Date.now()+1000,nextRaffleAlarm(current)));
  }
  async fetch(request:Request) {
    if(request.method==="POST"&&new URL(request.url).pathname==="/market-rearm"){
      await this.state.storage.put("pokemon-market",true);
      await measureUsage(this.env,"POKEMON MARKET",0,env=>this.rearmMarket(env));
      return new Response("ok");
    }
    if(request.method!=="POST"||new URL(request.url).pathname!=="/rearm") return new Response("not found",{status:404});
    await measureUsage(this.env,"RAFFLE CLOCK",0,env=>this.rearm(env));
    return new Response("ok");
  }
  private async rearmMarket(env:Env=this.env){
    const row=await env.DB.prepare("SELECT MIN(COALESCE(finalize_at_utc,expires_at_utc)) AS due FROM pokemon_trade_offers WHERE status='pending'").first<{due:string|null}>();
    if(row?.due)await this.state.storage.setAlarm(Math.max(Date.now()+100,Date.parse(row.due)));
  }
  async alarm() {
    if(await this.state.storage.get<boolean>("pokemon-market")){
      await measureUsage(this.env,"POKEMON MARKET",0,async env=>{
        try{await processPokemonTrades(env);}finally{await this.rearmMarket(env);}
      });
      return;
    }
    await measureUsage(this.env,"RAFFLE CLOCK",0,async env=>{
    const current=await getYuraRaffleState(env);
    if(!current?.active || !(current.mode==="single" || current.mode==="multi" || current.mode==="jackpot")) return;
    // Do not use wall-clock sleeps in the webhook. Alarm survives Worker eviction.
    if(Date.parse(current.endsAtUtc)<=Date.now()) await finishYuraRaffleIfDue(env);
    else await warnYuraRaffleIfDue(env);
    await this.rearm(env);
    });
  }
}

function yuraRaffleWinnerCount(mode:"single"|"multi", count:number) {
  if (mode === "single") return count > 0 ? 1 : 0;
  if (count <= 0) return 0;
  if (count === 1) return 1;
  if (count <= 10) return Math.floor(count/2);
  if (count <= 20) return Math.max(1,Math.floor(count/4));
  if (count <= 50) return Math.max(1,Math.floor(count/5));
  if (count <= 200) return Math.max(1,Math.floor(count/8));
  return Math.max(1,Math.floor(count/20));
}

function cryptoShuffle<T>(items:T[]) {
  const a=[...items];
  for (let i=a.length-1;i>0;i--) {
    const r=crypto.getRandomValues(new Uint32Array(1))[0] / 0x100000000;
    const j=Math.floor(r*(i+1));
    [a[i],a[j]]=[a[j],a[i]];
  }
  return a;
}

// Jackpot entries use D1 triggers: one successful INSERT is one debit, even if Twitch retries !join.
// Credits/refunds are likewise recorded by UNIQUE ledger rows and their AFTER INSERT triggers.
async function jackpotEntries(env: Env, sessionId: number) {
  const rows = await env.DB.prepare("SELECT login,twitch_user_id,display_name,stake FROM jackpot_entries WHERE session_id=?1 ORDER BY joined_at_utc, login").bind(sessionId).all<any>();
  return rows.results ?? [];
}

// Release only the gate owned by this settled Jackpot. Both writes are atomic:
// a stale timer or recovery must never clear a newer Raffle / Jackpot.
async function releaseFinishedJackpot(env:Env,sessionId:number) {
  await env.DB.batch([
    env.DB.prepare(`DELETE FROM command_cooldowns WHERE command_key=?2 AND user_id='*'
      AND EXISTS(SELECT 1 FROM meta WHERE key='yura_raffle_state_json'
        AND json_extract(CASE WHEN json_valid(value) THEN value ELSE '{}' END,'$.mode')='jackpot'
        AND json_extract(CASE WHEN json_valid(value) THEN value ELSE '{}' END,'$.jackpotId')=?1)
      AND EXISTS(SELECT 1 FROM jackpot_sessions WHERE id=?1 AND status IN ('paid','refunded'))`)
      .bind(sessionId,RAFFLE_SHARED_START_KEY),
    env.DB.prepare(`UPDATE meta SET value='' WHERE key='yura_raffle_state_json'
      AND json_extract(CASE WHEN json_valid(value) THEN value ELSE '{}' END,'$.mode')='jackpot'
      AND json_extract(CASE WHEN json_valid(value) THEN value ELSE '{}' END,'$.jackpotId')=?1
      AND EXISTS(SELECT 1 FROM jackpot_sessions WHERE id=?1 AND status IN ('paid','refunded'))`)
      .bind(sessionId)
  ]);
}

async function finishJackpot(env: Env, sessionId: number, cancel = false) {
  const row = await env.DB.prepare("SELECT * FROM jackpot_sessions WHERE id=?1").bind(sessionId).first<any>();
  if (!row) return false;
  if (row.status === "paid" || row.status === "refunded") {
    await releaseFinishedJackpot(env,sessionId);
    return false;
  }
  if (!cancel && row.status === "open" && Date.parse(row.ends_at_utc) > Date.now()) return false;
  const entries = await jackpotEntries(env, sessionId);
  const refund = cancel || entries.length < 2;
  if (row.status === "open") {
    await env.DB.prepare("UPDATE jackpot_sessions SET status=?1 WHERE id=?2 AND status='open'")
      .bind(refund ? "refunding" : "settling",sessionId).run();
  }
  const current = await env.DB.prepare("SELECT status FROM jackpot_sessions WHERE id=?1").bind(sessionId).first<{status:string}>();
  if (current?.status === "refunding") {
    for (const entry of entries) {
      await env.DB.prepare(`INSERT OR IGNORE INTO jackpot_refunds(session_id,login,twitch_user_id,display_name,amount,created_at_utc)
        VALUES(?1,?2,?3,?4,?5,?6)`).bind(sessionId,entry.login,entry.twitch_user_id,entry.display_name,entry.stake,nowIso()).run();
    }
    const count = await env.DB.prepare("SELECT COUNT(*) n FROM jackpot_refunds WHERE session_id=?1").bind(sessionId).first<{n:number}>();
    if (Number(count?.n) !== entries.length) return false;
    const done = await env.DB.prepare("UPDATE jackpot_sessions SET status='refunded' WHERE id=?1 AND status='refunding'").bind(sessionId).run();
    await releaseFinishedJackpot(env,sessionId);
    if ((done.meta?.changes ?? 0) !== 1) return false;
    await sendChat(env, cancel ? `🎰 Jackpot anulowany • wpisowe zwrócone ${entries.length} osobom.`
      : `🎰 Jackpot anulowany • mniej niż 2 uczestników • wpisowe zwrócone.`);
    return true;
  }
  if (current?.status !== "settling" || entries.length < 2) return false;
  const existing = await env.DB.prepare("SELECT login,display_name,amount FROM jackpot_payouts WHERE session_id=?1").bind(sessionId).first<any>();
  if (!existing) {
    const winner = cryptoShuffle(entries)[0];
    const pool = entries.reduce((sum:number,x:any) => sum + Number(x.stake),0);
    await env.DB.prepare(`INSERT OR IGNORE INTO jackpot_payouts(session_id,login,twitch_user_id,display_name,amount,created_at_utc)
      VALUES(?1,?2,?3,?4,?5,?6)`).bind(sessionId,winner.login,winner.twitch_user_id,winner.display_name,pool,nowIso()).run();
  }
  const paid = await env.DB.prepare("SELECT login,display_name,amount FROM jackpot_payouts WHERE session_id=?1").bind(sessionId).first<any>();
  if (!paid) return false;
  const done = await env.DB.prepare("UPDATE jackpot_sessions SET status='paid' WHERE id=?1 AND status='settling'").bind(sessionId).run();
  await releaseFinishedJackpot(env,sessionId);
  if ((done.meta?.changes ?? 0) !== 1) return false;
  await sendChat(env,`🎰 JACKPOT • @${paid.display_name} zgarnia ${Number(paid.amount).toLocaleString('pl-PL')} YURA! • ${entries.length} uczestników.`);
  return true;
}

// Crash recovery: escrow cannot be stranded if the active meta row was lost.
async function recoverJackpots(env: Env) {
  const sessions = await env.DB.prepare(`SELECT id FROM jackpot_sessions
    WHERE status IN ('settling','refunding') OR (status='open' AND ends_at_utc<=?1)
    ORDER BY id LIMIT 10`).bind(nowIso()).all<{id:number}>();
  for (const row of sessions.results ?? []) {
    await finishJackpot(env,Number(row.id));
  }
}

async function warnYuraRaffleIfDue(env: Env) {
  const state=await getYuraRaffleState(env);
  if (!state?.active || state.mode === "auto" || state.mode === "jackpot" || state.warningSent || state.warningFinalThird === false || state.warning20Seconds === false) return false;
  const remainingMs=Date.parse(state.endsAtUtc)-Date.now();
  const durationSeconds=Math.max(5,Math.min(3600,Math.trunc(Number(state.durationSeconds ?? 60)) || 60));
  const warningSeconds=Math.max(1,Math.ceil(durationSeconds/3));
  if (remainingMs <= 0 || remainingMs > warningSeconds*1000) return false;
  const warned={...state,warningSent:true};
  if (!await replaceManualRaffleState(env,state,warned)) return false;
  const remainingSeconds=Math.max(1,Math.ceil(remainingMs/1000));
  await sendChat(env,`🎟️ Raffle nadal otwarty • ostatnie 33% czasu (~${remainingSeconds}s) • wpisz !join • uczestników: ${state.entries.length}.`);
  return true;
}

async function finishYuraRaffleIfDue(env: Env, force=false) {
  const state=await getYuraRaffleState(env);
  if (!state?.active) return false;
  if (!force && Date.parse(state.endsAtUtc)>Date.now()) return false;
  if (state.mode === "jackpot") {
    if (state.jackpotId) await finishJackpot(env,state.jackpotId);
    return true;
  }

  if (state.mode === "auto") {
    if (state.entries.length < 3) {
      await setYuraRaffleState(env,null);
      await sendChat(env,"🎟️ Auto-raffle: potrzeba co najmniej 3 obecnych widzów. Nie przyznano punktów.");
      return true;
    }
    const prize = Math.max(10,Math.trunc(state.prize || 1000));
    const amounts = [Math.floor(prize * 50 / 100),Math.floor(prize * 35 / 100)];
    amounts.push(prize - amounts[0] - amounts[1]);
    const id = state.id || `legacy-${state.endsAtUtc}`;
    const candidates = cryptoShuffle(state.entries);
    for (let rank=1;rank<=3;rank++) {
      let award = await env.DB.prepare("SELECT * FROM raffle_auto_awards WHERE raffle_id=?1 AND rank=?2").bind(id,rank).first<any>();
      if (award) continue;
      const awarded = await env.DB.prepare("SELECT login FROM raffle_auto_awards WHERE raffle_id=?1").bind(id).all<{login:string}>();
      const used = new Set((awarded.results ?? []).map(x=>x.login));
      for (const winner of candidates.filter(x=>!used.has(x.login))) {
        await ensureAccount(env,winner.userId,winner.login,winner.display);
        await env.DB.prepare(`INSERT OR IGNORE INTO raffle_auto_awards
          (raffle_id,rank,login,twitch_user_id,display_name,amount,created_at_utc)
          VALUES(?1,?2,?3,?4,?5,?6,?7)`)
          .bind(id,rank,winner.login,winner.userId,winner.display,amounts[rank-1],nowIso()).run();
        award = await env.DB.prepare("SELECT * FROM raffle_auto_awards WHERE raffle_id=?1 AND rank=?2").bind(id,rank).first<any>();
        if (award) break;
      }
      if (!award) return false; // retry later; no double-payment thanks to UNIQUE rank
    }
    const wins = await env.DB.prepare("SELECT rank,display_name,amount FROM raffle_auto_awards WHERE raffle_id=?1 ORDER BY rank").bind(id).all<any>();
    if ((wins.results ?? []).length !== 3) return false;
    await setYuraRaffleState(env,null);
    await sendChat(env,`🎟️ Auto-raffle • ${prize.toLocaleString('pl-PL')} YURA • ` +
      (wins.results ?? []).map((w:any)=>`${w.rank}. @${w.display_name}: ${Number(w.amount).toLocaleString('pl-PL')}`).join(' • '));
    return true;
  }
  // Only one timer/chat/cron execution may claim the same manual draw.
  if (!await replaceManualRaffleState(env,state,null)) return false;

  if (!state.entries.length) {
    await sendChat(env,"🎟️ Raffle zakończony • brak uczestników.");
    return true;
  }
  const winnerCount=yuraRaffleWinnerCount(state.mode,state.entries.length);
  const winners=cryptoShuffle(state.entries).slice(0,winnerCount);
  const each=Math.max(1,Math.floor(state.prize/Math.max(1,winners.length)));
  for (const w of winners) await addPoints(env,w.userId,w.login,w.display,each,"YURA raffle win","raffle");
  await sendChat(env,`🎟️ Raffle zakończony • ${winners.map(w=>"@"+w.display).join(", ")} • ${each.toLocaleString("pl-PL")} YURA${winners.length>1?" dla każdego":""}.`);
  return true;
}

// EventSub stream.online and the scheduled presence sampler are asynchronous. A command
// may be the first callback after the broadcast begins, while D1 still says offline.
// Only perform a Helix lookup in that stale/offline case; a confirmed LIVE is cached
// immediately so subsequent ONLINE commands do not need an extra network request.
async function isStreamLiveForOnlineCommand(env: Env): Promise<boolean> {
  if ((await getMetaValue(env, "stream_live")) === "1") return true;
  try {
    const stream = await getLiveStreamState(env);
    if (!stream.live) return false;
    await env.DB.batch([
      env.DB.prepare("INSERT INTO meta(key,value) VALUES('stream_live','1') ON CONFLICT(key) DO UPDATE SET value='1'"),
      env.DB.prepare("INSERT INTO meta(key,value) VALUES('stream_started_at_utc',?1) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
        .bind(stream.startedAt || nowIso())
    ]);
    return true;
  } catch (e) {
    // Fail closed: a failed Twitch API call must not activate ONLINE commands offline.
    console.warn("YURA ONLINE command live check failed", String(e));
    return false;
  }
}

// Pokémon assignments are Twitch-chat-only. Twitch EventSub user_id is the
// authoritative identity; the public website never writes these preferences.
const POKEROLL_PRICE = 5000;
const POKEMON_MAX_SPECIES_ID = 1025;
// Uniform public and chat display. Stored legacy species names may be lowercase.
function formatPokemonName(raw:string):string {
  return String(raw||'').trim().replace(/-/g,' ')
    .replace(/(^|\s)(\p{L})/gu,(_,space,letter:string)=>space+letter.toUpperCase());
}
function randomPokemonId(): number {
  // Rejection sampling avoids a small modulo bias.
  const range = 4294967296 - (4294967296 % POKEMON_MAX_SPECIES_ID);
  let n: number;
  do { n = crypto.getRandomValues(new Uint32Array(1))[0]; } while (n >= range);
  return (n % POKEMON_MAX_SPECIES_ID) + 1;
}
async function randomPokemon(env:Env,excludeId?:number):Promise<{id:number,name:string}|null> {
  for (let attempt=0;attempt<4;attempt++) {
    const id=randomPokemonId();
    if(id===excludeId)continue;
    const owned=await env.DB.prepare("SELECT 1 x FROM pokemon_profiles WHERE pokemon_id=?1 UNION ALL SELECT 1 x FROM pokemon_extra_roster WHERE pokemon_id=?1 LIMIT 1").bind(id).first<any>();
    if(owned)continue;
    try {
      const res=await fetch('https://pokeapi.co/api/v2/pokemon-species/'+id+'/',{
        signal:AbortSignal.timeout(5000)
      });
      if(!res.ok)continue;
      const body:any=await res.json();
      const rawName=String(body?.name || '');
      if(Number(body?.id)===id && /^[a-z0-9-]{2,40}$/.test(rawName))
        return {id,name:formatPokemonName(rawName)};
    } catch { /* no charge/assignment if the species cannot be confirmed */ }
  }
  return null;
}
// Follow eligibility is shared by !pokemon, !pokeroll, !dedge and Jackpot.
// Never allow an unverified user to mutate points or Pokémon state.
// Twitch may revoke/rotate the broadcaster grant independently of the bot's
// authorization. Try both OAuth grants (where permitted), and distinguish a
// verified non-follower from API errors or missing OAuth scopes.
type FollowAccess = 'allowed' | 'not-following' | 'unavailable';
const FOLLOW_POSITIVE_GRACE_MS = 15 * 60_000;

async function checkFollowerWithGrant(
  env: Env, chatterId: string, kind: 'broadcaster' | 'bot'
): Promise<FollowAccess> {
  try {
    const url = new URL('https://api.twitch.tv/helix/channels/followers');
    url.searchParams.set('broadcaster_id', String(env.TWITCH_BROADCASTER_ID));
    url.searchParams.set('user_id', chatterId);
    url.searchParams.set('first', '1');
    const response = await twitchApi(env, url.toString(), {}, kind);
    if (!response.ok) {
      console.warn('YURA FOLLOW check unavailable', kind, 'status', response.status);
      return 'unavailable';
    }
    const data: any = await response.json();
    if (!Array.isArray(data?.data)) return 'unavailable';

    // A matching Twitch user_id returned by the followers endpoint is proof
    // of Follow. This endpoint must never be interpreted using the public
    // aggregate follower total alone.
    if (data.data.some((row: any) => String(row?.user_id ?? '') === chatterId))
      return 'allowed';
    if (data.data.length > 0) return 'unavailable';

    // Twitch can return HTTP 200 with only a PUBLIC follower count when
    // moderator:read:followers is missing. Verify the grant's scopes before
    // treating an empty data array as "not following".
    const access = await getUserToken(env, kind);
    if (!access) return 'unavailable';
    const validation = await fetch('https://id.twitch.tv/oauth2/validate', {
      headers: { Authorization: 'OAuth ' + access },
      signal: AbortSignal.timeout(5000)
    });
    if (!validation.ok) return 'unavailable';
    const tokenInfo: any = await validation.json();
    const scopes: string[] = Array.isArray(tokenInfo?.scopes) ? tokenInfo.scopes : [];
    const authenticatedId = String(tokenInfo?.user_id ?? '');
    const expectedId = kind === 'broadcaster'
      ? String(env.TWITCH_BROADCASTER_ID ?? '')
      : String(env.TWITCH_BOT_USER_ID ?? '');
    if (!scopes.includes('moderator:read:followers') || authenticatedId !== expectedId)
      return 'unavailable';

    // A scoped broadcaster or moderator grant confirmed the empty result.
    return 'not-following';
  } catch (error: any) {
    // Do not log OAuth tokens, refresh responses or authorization headers.
    console.warn('YURA FOLLOW check failed', kind, String(error?.name ?? 'error'));
    return 'unavailable';
  }
}

async function pokemonFollowerAccess(env: Env, event: TwitchChatEvent): Promise<FollowAccess> {
  const id = String(event.chatter_user_id || '').trim();
  if (!/^\d+$/.test(id)) return 'unavailable';
  if (id === String(env.TWITCH_BROADCASTER_ID || '')) return 'allowed';
  const key = 'follower_verified_' + id;

  const broadcasterCheck = await checkFollowerWithGrant(env, id, 'broadcaster');
  const check = broadcasterCheck === 'unavailable'
    ? await checkFollowerWithGrant(env, id, 'bot')
    : broadcasterCheck;

  if (check === 'allowed') {
    // Keep a short-lived, positive-only proof for temporary Twitch outages.
    await setMeta(env, key, nowIso());
    return 'allowed';
  }
  if (check === 'not-following') {
    await setMeta(env, key, '');
    return 'not-following';
  }

  // Strict fail-closed: a known, recently Twitch-verified Follow is the ONLY
  // offline grace condition. Unknown viewers and stale proof cannot join.
  try {
    const lastVerified = Date.parse(await getMetaValue(env, key));
    if (Number.isFinite(lastVerified) && lastVerified > 0 &&
        Date.now() >= lastVerified &&
        Date.now() - lastVerified <= FOLLOW_POSITIVE_GRACE_MS)
      return 'allowed';
  } catch { /* No verified proof available. */ }
  return 'unavailable';
}
// Server-side Follow requirement shared by Jackpot, Dedge and Pokémon.
// No changes to Points or state if Twitch cannot confirm a follow.
async function allowFollowOnlyCommand(env:Env,event:TwitchChatEvent,display:string,command:string):Promise<boolean>{
  const access=await pokemonFollowerAccess(env,event);
  if(access==='allowed')return true;
  if(access==='not-following'){
    await sendChat(env,"@"+display+" "+command+" jest dostępne tylko dla obserwujących kanał (Follow). Zaobserwuj kanał i spróbuj ponownie.");
  }else{
    await sendChat(env,"@"+display+" nie mogę teraz potwierdzić Follow na Twitchu — "+command+" nie zostało wykonane. Spróbuj później.");
  }
  return false;
}

async function assignFirstPokemonForChat(env:Env,event:TwitchChatEvent):Promise<{id:number,name:string,created:boolean}|null> {
  const id=String(event.chatter_user_id||'');
  const login=norm(event.chatter_user_login);
  if(!/^\d+$/.test(id)||!login||knownBotLogin(login))return null;
  const saved=await env.DB.prepare('SELECT pokemon_id,pokemon_name FROM pokemon_profiles WHERE twitch_user_id=?1')
    .bind(id).first<any>();
  if(saved) {
    // Any user who previously chose a Twitch avatar now switches to Pokémon on chat.
    await env.DB.prepare(`UPDATE pokemon_profiles SET avatar_mode='pokemon',updated_at_utc=?1
      WHERE twitch_user_id=?2 AND avatar_mode<>'pokemon'`).bind(nowIso(),id).run();
    return {id:Number(saved.pokemon_id),name:formatPokemonName(String(saved.pokemon_name)),created:false};
  }
  const chosen=await randomPokemon(env);
  if(!chosen)return null;
  const joinedAt=nowIso();
  const insert=await env.DB.prepare(`INSERT OR IGNORE INTO pokemon_profiles
    (twitch_user_id,login,avatar_mode,pokemon_id,pokemon_name,updated_at_utc)
    VALUES(?1,?2,'pokemon',?3,?4,?5)`)
    .bind(id,login,chosen.id,chosen.name,joinedAt).run();
  if(Number(insert.meta?.changes||0)===1) {
    await env.DB.prepare(`INSERT OR IGNORE INTO pokemon_first_assignments
      (twitch_user_id,login,pokemon_id,pokemon_name,joined_at_utc,estimated)
      VALUES(?1,?2,?3,?4,?5,0)`)
      .bind(id,login,chosen.id,chosen.name,joinedAt).run();
    return {...chosen,created:true};
  }
  // Concurrent first message: return whichever Pokémon was actually persisted.
  const actual=await env.DB.prepare('SELECT pokemon_id,pokemon_name FROM pokemon_profiles WHERE twitch_user_id=?1')
    .bind(id).first<any>();
  return actual?{id:Number(actual.pokemon_id),name:formatPokemonName(String(actual.pokemon_name)),created:false}:null;
}
const POKEMON_SLOT_PRICES=[0,0,30000,120000,150000,200000];
type PokemonPlace={slot:number;id:number;name:string};
async function getPokemonPlaces(env:Env,userId:string):Promise<{unlocked:number;owned:PokemonPlace[]}>{
  const primary=await env.DB.prepare("SELECT pokemon_id,pokemon_name FROM pokemon_profiles WHERE twitch_user_id=?1").bind(userId).first<any>();
  if(!primary)return {unlocked:0,owned:[]};
  const unlocks=await env.DB.prepare("SELECT slot FROM pokemon_slot_unlocks WHERE twitch_user_id=?1 ORDER BY slot").bind(userId).all<any>();
  const extras=await env.DB.prepare("SELECT slot,pokemon_id,pokemon_name FROM pokemon_extra_roster WHERE twitch_user_id=?1 ORDER BY slot").bind(userId).all<any>();
  const unlocked=Math.min(5,1+(unlocks.results||[]).length);
  return {unlocked,owned:[{slot:1,id:Number(primary.pokemon_id),name:formatPokemonName(String(primary.pokemon_name))},
    ...(extras.results||[]).map((x:any)=>({slot:Number(x.slot),id:Number(x.pokemon_id),name:formatPokemonName(String(x.pokemon_name))}))]};
}
async function buyPokemonPlace(env:Env,event:TwitchChatEvent){
  const id=String(event.chatter_user_id||''),login=norm(event.chatter_user_login);
  const eventId=String(event.message_id||'').trim();
  if(!/^\d+$/.test(id)||!login||!eventId||eventId.length>180)return {status:'invalid',slot:0,price:0};
  const current=await getPokemonPlaces(env,id);
  if(!current.unlocked)return {status:'unassigned',slot:0,price:0};
  if(current.unlocked>=5)return {status:'max',slot:5,price:0};
  const slot=current.unlocked+1,price=POKEMON_SLOT_PRICES[slot];
  await ensureAccount(env,id,login,String(event.chatter_user_name||login));
  const account=await getAccount(env,login);
  if(Number(account?.points||0)<price)return {status:'insufficient',slot,price};
  // First confirm a free species. No payment or slot is written if PokeAPI fails.
  const chosen=await randomPokemon(env);
  if(!chosen)return {status:'unavailable',slot,price};
  try{
    // D1 triggers debit and assign the chosen Pokémon in one atomic INSERT.
    await env.DB.prepare("INSERT INTO pokemon_slot_unlocks(twitch_user_id,slot,login,event_id,price,created_at_utc,pokemon_id,pokemon_name) VALUES(?1,?2,?3,?4,?5,?6,?7,?8)")
      .bind(id,slot,login,eventId,price,nowIso(),chosen.id,chosen.name).run();
    return {status:'bought',slot,price,pokemon:chosen};
  }catch(error:any){
    const message=String(error?.message||'');
    if(message.includes('insufficient_funds'))return {status:'insufficient',slot,price};
    if(message.includes('UNIQUE')||message.includes('unique'))return {status:'duplicate',slot,price};
    if(message.includes('trade_pending'))return {status:'trade-pending',slot,price};
    if(message.includes('species_taken')||message.includes('pokemon_required'))return {status:'unavailable',slot,price};
    throw error;
  }
}
function rollBalanceText(balance:number|null|undefined):string {
  return typeof balance==="number"&&Number.isFinite(balance)
    ? "Saldo: "+balance.toLocaleString("pl-PL")+" YURA."
    : "Saldo niedostępne.";
}
async function rollExtraPokemon(env:Env,event:TwitchChatEvent,slot:number,excludeId?:number){
  const id=String(event.chatter_user_id||''),login=norm(event.chatter_user_login);
  const eventId=String(event.message_id||'').trim();
  if(!/^\d+$/.test(id)||!login||!eventId||eventId.length>180)return {status:'invalid',pokemon:null as {id:number;name:string}|null};
  await ensureAccount(env,id,login,String(event.chatter_user_name||login));
  const account=await getAccount(env,login);
  if(Number(account?.points||0)<POKEROLL_PRICE)return {status:'insufficient',pokemon:null};
  const chosen=await randomPokemon(env,excludeId);
  if(!chosen)return {status:'unavailable',pokemon:null};
  try{
    // Read the actual remaining balance in the same transaction, after the debit trigger.
    const results=await env.DB.batch<{points:number}>([
      env.DB.prepare("INSERT INTO pokemon_slot_rolls(event_id,twitch_user_id,login,slot,pokemon_id,pokemon_name,price,created_at_utc) VALUES(?1,?2,?3,?4,?5,?6,5000,?7)")
        .bind(eventId,id,login,slot,chosen.id,chosen.name,nowIso()),
      env.DB.prepare("SELECT points FROM accounts WHERE login=?1 AND twitch_user_id=?2").bind(login,id)
    ]);
    const balance=results[1]?.results?.[0]?.points;
    return {status:'changed',pokemon:chosen,balance:typeof balance==="number"&&Number.isFinite(balance)?balance:null};
  }catch(error:any){
    const message=String(error?.message||'');
    if(message.includes('insufficient_funds'))return {status:'insufficient',pokemon:null};
    if(message.includes('trade_pending'))return {status:'trade-pending',pokemon:null};
    if(message.includes('UNIQUE')||message.includes('unique'))return {status:'duplicate',pokemon:null};
    if(message.includes('species_taken'))return {status:'unavailable',pokemon:null};
    throw error;
  }
}
async function rerollPokemonForChat(env:Env,event:TwitchChatEvent) {
  const id=String(event.chatter_user_id||'');
  const login=norm(event.chatter_user_login);
  const display=String(event.chatter_user_name||login);
  const messageId=String(event.message_id||'').trim();
  if(!/^\d+$/.test(id)||!login||!messageId||messageId.length>180||knownBotLogin(login))
    return {status:'invalid',balance:0,pokemon:null};
  const saved=await env.DB.prepare('SELECT pokemon_id FROM pokemon_profiles WHERE twitch_user_id=?1')
    .bind(id).first<any>();
  if(!saved)return {status:'unassigned',balance:0,pokemon:null};
  if(await hasOpenPokemonTrade(env,id))return {status:'trade-pending',balance:0,pokemon:null};
  const duplicate=await env.DB.prepare('SELECT 1 FROM pokemon_rerolls WHERE event_id=?1')
    .bind(messageId).first<any>();
  if(duplicate)return {status:'duplicate',balance:0,pokemon:null};
  await ensureAccount(env,id,login,display);
  const current=await getAccount(env,login);
  if(Number(current?.points||0)<POKEROLL_PRICE)return {status:'insufficient',balance:Number(current?.points||0),pokemon:null};
  const chosen=await randomPokemon(env,Number(saved.pokemon_id));
  if(!chosen)return {status:'unavailable',balance:Number(current?.points||0),pokemon:null};
  const at=nowIso();
  // D1 batch is a transaction. Every write after the debit checks changes()
  // from the immediately preceding statement. A repeated Twitch message id
  // never charges again and cannot mutate the Pokémon or transaction history.
  const result=await env.DB.batch([
    env.DB.prepare(`UPDATE accounts SET points=points-?1,last_write_utc=?2
      WHERE login=?3 AND twitch_user_id=?4 AND points>=?1
        AND NOT EXISTS(SELECT 1 FROM pokemon_rerolls WHERE event_id=?5)`)
      .bind(POKEROLL_PRICE,at,login,id,messageId),
    env.DB.prepare(`INSERT INTO pokemon_rerolls
      (event_id,twitch_user_id,login,pokemon_id,pokemon_name,price,created_at_utc)
      SELECT ?1,?2,?3,?4,?5,?6,?7 WHERE changes()=1`)
      .bind(messageId,id,login,chosen.id,chosen.name,POKEROLL_PRICE,at),
    env.DB.prepare(`INSERT INTO transactions
      (twitch_user_id,login,display_name,delta,balance_after,reason,source,created_at_utc)
      SELECT ?1,?2,?3,-?4,points,?5,'pokemon',?6
      FROM accounts WHERE login=?2 AND changes()=1`)
      .bind(id,login,display,POKEROLL_PRICE,'pokeroll '+chosen.name,at),
    env.DB.prepare(`UPDATE pokemon_profiles SET pokemon_id=?1,pokemon_name=?2,
       avatar_mode='pokemon',updated_at_utc=?3
      WHERE twitch_user_id=?4 AND changes()=1`)
      .bind(chosen.id,chosen.name,at,id)
  ]);
  const account=await getAccount(env,login);
  const debited=Number(result[0]?.meta?.changes||0)===1;
  const recorded=Number(result[1]?.meta?.changes||0)===1;
  const audited=Number(result[2]?.meta?.changes||0)===1;
  const assigned=Number(result[3]?.meta?.changes||0)===1;
  if(debited && recorded && audited && assigned)
    return {status:'changed',balance:Number(account?.points||0),pokemon:chosen};
  return {status:'duplicate',balance:Number(account?.points||0),pokemon:null};
}


const POKEMON_TRADE_MIN_PRICE=10000;
const POKEMON_TRADE_TTL_MS=300000;
const POKEMON_TRADE_CONFIRM_MS=15000;
const tradeMoney=(value:number)=>value.toLocaleString("pl-PL");
function findTradePokemon(places:PokemonPlace[],token:string) {
  const key=(value:string)=>String(value||"").toLowerCase().trim().replace(/[\s-]+/g,"");
  return places.find(p=>/^#\d+$/.test(token)?p.id===Number(token.slice(1)):key(p.name)===key(token));
}
async function armPokemonMarketClock(env:Env) {
  if(!env.RAFFLE_CLOCK)return;
  try {
    const stub=env.RAFFLE_CLOCK.get(env.RAFFLE_CLOCK.idFromName("pokemon-market"));
    const response=await stub.fetch("https://raffle-clock.internal/market-rearm",{method:"POST"});
    if(!response.ok)throw new Error("market clock HTTP "+response.status);
  }catch(e){console.warn("Pokemon market clock arm failed; cron recovery enabled",String(e));}
}
async function processPokemonTrades(env:Env):Promise<void> {
  const now=nowIso();
  const expired=await env.DB.prepare("UPDATE pokemon_trade_offers SET status='expired',responded_at_utc=?1 WHERE status='pending' AND finalize_at_utc IS NULL AND expires_at_utc<=?1 RETURNING seller_login,buyer_login").bind(now).all<any>();
  for(const t of expired.results||[]) {
    try{await sendChat(env,"⌛ Oferta wymiany pomiędzy @"+t.seller_login+" a @"+t.buyer_login+" wygasła.");}catch(e){console.warn("Market expiry notice",String(e));}
  }
  const due=await env.DB.prepare("SELECT id FROM pokemon_trade_offers WHERE status='pending' AND finalize_at_utc<=?1 ORDER BY finalize_at_utc LIMIT 25").bind(now).all<{id:string}>();
  for(const row of due.results||[]){
    let paid:any=null;
    try{
      paid=await env.DB.prepare("UPDATE pokemon_trade_offers SET status='accepted',responded_at_utc=?1 WHERE id=?2 AND status='pending' AND finalize_at_utc<=?1 RETURNING seller_login,buyer_login,seller_pokemon_name,buyer_pokemon_name,price")
        .bind(now,row.id).first<any>();
    }catch(e){
      const reason=String((e as Error)?.message||e);
      if(!/seller_changed|buyer_changed|insufficient_funds|seller_account_missing|pokemon_changed|species_taken|missing_reservation|UNIQUE constraint/i.test(reason))throw e;
      const failed=await env.DB.prepare("UPDATE pokemon_trade_offers SET status='cancelled',responded_at_utc=?1 WHERE id=?2 AND status='pending' RETURNING seller_login,buyer_login").bind(nowIso(),row.id).first<any>();
      if(failed)try{await sendChat(env,"❌ Wymiana pomiędzy @"+failed.seller_login+" a @"+failed.buyer_login+" nie powiodła się • Pokémony i punkty bez zmian.");}catch(e){console.warn("Market failure notice",String(e));}
    }
    if(paid)try{await sendChat(env,"✅ Wymiana zakończona! • @"+paid.seller_login+" otrzymał "+formatPokemonName(paid.buyer_pokemon_name)+" + "+tradeMoney(paid.price)+" YURA • @"+paid.buyer_login+" otrzymał "+formatPokemonName(paid.seller_pokemon_name)+".");}catch(e){console.warn("Market completion notice",String(e));}
  }
}
async function hasOpenPokemonTrade(env:Env,userId:string):Promise<boolean>{
  return !!await env.DB.prepare("SELECT 1 x FROM pokemon_trade_offers WHERE status='pending' AND (finalize_at_utc IS NOT NULL OR expires_at_utc>?1) AND (seller_user_id=?2 OR buyer_user_id=?2) LIMIT 1")
    .bind(nowIso(),userId).first<any>();
}
async function handlePokemonTradeCommand(env:Env,event:TwitchChatEvent,key:string,parts:string[],display:string):Promise<void>{
  const id=String(event.chatter_user_id||"").trim(),login=norm(event.chatter_user_login);
  if(!/^\d+$/.test(id)||!login||knownBotLogin(login)||id===env.TWITCH_BOT_USER_ID)return;
  const say=(msg:string)=>sendChat(env,"@"+display+" "+msg);
  const parsePrice=(token:string)=>/^\d+$/.test(token||"")?Number(token):NaN;
  if(key==="pokecancel"){
    if(parts.length!==1){await say("użyj: !pokecancel");return;}
    const now=nowIso();
    const cancelled=await env.DB.prepare("UPDATE pokemon_trade_offers SET status='cancelled',responded_at_utc=?1 WHERE status='pending' AND (seller_user_id=?2 OR buyer_user_id=?2) AND ((finalize_at_utc IS NULL AND expires_at_utc>?1) OR finalize_at_utc>?1) RETURNING seller_login,buyer_login").bind(now,id).first<any>();
    if(!cancelled){await say("❌ nie masz aktywnej wymiany do anulowania.");return;}
    await sendChat(env,"❌ @"+display+" anulował wymianę z @"+(norm(cancelled.seller_login)===login?cancelled.buyer_login:cancelled.seller_login)+" • Pokémony i punkty bez zmian.");
    return;
  }
  await processPokemonTrades(env);
  if(key==="pokesell"){
    if(parts.length<4){await say("użyj: !pokesell @nick [pokemon] [kwota]");return;}
    const pokemonName=parts.slice(2,-1).join(" ");
    const price=parsePrice(parts[parts.length-1]);
    if(!Number.isSafeInteger(price)||price<POKEMON_TRADE_MIN_PRICE){await say("❌ minimalna dopłata wynosi 10 000 YURA.");return;}
    if(price>1000000000){await say("❌ maksymalna dopłata wynosi 1 000 000 000 YURA.");return;}
    const target=norm(parts[1]);
    if(target===login){await say("❌ nie możesz wymieniać się z samym sobą.");return;}
    if(!/^[a-z0-9_]{2,25}$/.test(target)||knownBotLogin(target)){await say("❌ podaj prawidłowego trenera.");return;}
    const user=await twitchUserByLogin(env,target),buyerId=String(user?.id||"");
    if(!/^\d+$/.test(buyerId)||buyerId===id){await say("❌ nie znaleziono trenera @"+target+".");return;}
    const [seller,buyer,sp]=await Promise.all([
      env.DB.prepare("SELECT login FROM pokemon_profiles WHERE twitch_user_id=?1").bind(id).first<any>(),
      env.DB.prepare("SELECT login,pokemon_id,pokemon_name FROM pokemon_profiles WHERE twitch_user_id=?1").bind(buyerId).first<any>(),
      getPokemonPlaces(env,id)
    ]);
    if(!seller||!buyer){await say("❌ obaj trenerzy muszą posiadać Pokémona.");return;}
    if(norm(seller.login)!==login||norm(buyer.login)!==target){await say("❌ zapisany nick trenera jest nieaktualny.");return;}
    const offered=findTradePokemon(sp.owned,pokemonName);
    if(!offered){await say("❌ nie posiadasz Pokémona "+pokemonName+".");return;}
    const at=nowIso(),expiry=new Date(Date.now()+POKEMON_TRADE_TTL_MS).toISOString();
    try{
      await env.DB.prepare("INSERT INTO pokemon_trade_offers(id,seller_user_id,buyer_user_id,seller_login,buyer_login,seller_pokemon_id,seller_pokemon_name,buyer_pokemon_id,buyer_pokemon_name,price,status,created_at_utc,expires_at_utc,seller_slot,buyer_slot) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,'pending',?11,?12,?13,1)")
        .bind(crypto.randomUUID(),id,buyerId,login,target,offered.id,offered.name,Number(buyer.pokemon_id),String(buyer.pokemon_name),price,at,expiry,offered.slot).run();
    }catch(e){
      if(!/participant_busy|UNIQUE constraint/i.test(String(e)))throw e;
      await say("❌ jeden z trenerów uczestniczy już w wymianie.");return;
    }
    await armPokemonMarketClock(env);
    await sendChat(env,"🤝 @"+display+" oferuje @"+target+" "+offered.name+" za Pokémona + "+tradeMoney(price)+" YURA • Akceptuj: !pokeaccept [pokemon] "+price+" • Oferta ważna 5 minut.");
    return;
  }
  if(key==="pokeaccept"){
    if(parts.length<3){await say("użyj: !pokeaccept [pokemon] [kwota]");return;}
    const pokemonName=parts.slice(1,-1).join(" ");
    const offer=await env.DB.prepare("SELECT * FROM pokemon_trade_offers WHERE buyer_user_id=?1 AND status='pending' AND (finalize_at_utc IS NOT NULL OR expires_at_utc>?2) LIMIT 1").bind(id,nowIso()).first<any>();
    if(!offer){await say("❌ nie masz aktywnej oferty wymiany.");return;}
    if(offer.finalize_at_utc){await say("❌ wymiana została już zaakceptowana.");return;}
    const price=parsePrice(parts[parts.length-1]);
    if(price!==Number(offer.price)){await say("❌ cena oferty wynosi "+tradeMoney(offer.price)+" YURA.");return;}
    const places=await getPokemonPlaces(env,id),wanted=findTradePokemon(places.owned,pokemonName);
    if(!wanted){await say("❌ nie posiadasz Pokémona "+pokemonName+".");return;}
    const account=await getAccount(env,login);
    if(!account||account.points<price){await say("❌ wymagane: "+tradeMoney(price)+" YURA • Posiadasz: "+tradeMoney(account?.points||0)+" YURA.");return;}
    const now=nowIso(),finalAt=new Date(Date.now()+POKEMON_TRADE_CONFIRM_MS).toISOString();
    try{
      const changed=await env.DB.prepare("UPDATE pokemon_trade_offers SET buyer_pokemon_id=?1,buyer_pokemon_name=?2,buyer_slot=?3,finalize_at_utc=?4 WHERE id=?5 AND buyer_user_id=?6 AND status='pending' AND finalize_at_utc IS NULL AND expires_at_utc>?7 AND price=?8 RETURNING id")
        .bind(wanted.id,wanted.name,wanted.slot,finalAt,offer.id,id,now,price).first<{id:string}>();
      if(!changed){await say("❌ oferta wygasła lub została już zaakceptowana.");return;}
    }catch(e){
      const reason=String(e);
      if(!/insufficient_funds|seller_changed|buyer_changed|expired|not_pending|UNIQUE constraint/i.test(reason))throw e;
      await say("❌ nie można zaakceptować wymiany • Pokémony i punkty bez zmian.");return;
    }
    await armPokemonMarketClock(env);
    await sendChat(env,"🤝 @"+offer.seller_login+" otrzyma "+wanted.name+" + "+tradeMoney(price)+" YURA • @"+display+" otrzyma "+formatPokemonName(offer.seller_pokemon_name)+" • Finalizacja za 15 sekund • Anuluj: !pokecancel");
  }
}

// Completed trades are retained in pokemon_trade_offers; never expose pending or rejected offers here.
async function apiPokemonMarketHistory(env:Env):Promise<Response>{
  const trades=await env.DB.prepare(
    "SELECT seller_login,buyer_login,seller_pokemon_id,seller_pokemon_name,buyer_pokemon_id,buyer_pokemon_name,price,responded_at_utc FROM pokemon_trade_offers WHERE status='accepted' AND responded_at_utc<>'' ORDER BY responded_at_utc DESC, id DESC LIMIT 200"
  ).all<any>();
  return json({ok:true,updatedAt:nowIso(),trades:(trades.results||[]).map((t:any)=>({
    seller:String(t.seller_login),buyer:String(t.buyer_login),
    pokemonId:Number(t.seller_pokemon_id),pokemonName:formatPokemonName(String(t.seller_pokemon_name)),
    wantedPokemonId:Number(t.buyer_pokemon_id),wantedPokemonName:formatPokemonName(String(t.buyer_pokemon_name)),
    price:Number(t.price),completedAt:String(t.responded_at_utc)
  }))});
}

async function apiPokemonMarket(env:Env):Promise<Response>{
  const offers=await env.DB.prepare("SELECT seller_login,buyer_login,seller_pokemon_id,seller_pokemon_name,buyer_pokemon_id,buyer_pokemon_name,price,created_at_utc,expires_at_utc,finalize_at_utc FROM pokemon_trade_offers WHERE status='pending' AND (finalize_at_utc IS NOT NULL OR expires_at_utc>?1) ORDER BY COALESCE(finalize_at_utc,expires_at_utc) ASC LIMIT 100")
    .bind(nowIso()).all<any>();
  return json({ok:true,minPrice:10000,ttlSeconds:300,updatedAt:nowIso(),offers:(offers.results||[]).map((o:any)=>({
    seller:String(o.seller_login),buyer:String(o.buyer_login),
    pokemonId:Number(o.seller_pokemon_id),pokemonName:formatPokemonName(String(o.seller_pokemon_name)),
    wantedPokemonId:o.finalize_at_utc?Number(o.buyer_pokemon_id):null,wantedPokemonName:o.finalize_at_utc?formatPokemonName(String(o.buyer_pokemon_name)):null,
    price:Number(o.price),createdAt:String(o.created_at_utc),expiresAt:String(o.finalize_at_utc||o.expires_at_utc),confirming:!!o.finalize_at_utc
  }))});
}

async function handleCommand(env: Env, event: TwitchChatEvent) {
  const text = (event.message?.text ?? "").trim();
  if (!text.startsWith("!")) return;
  const parts = text.split(/\s+/);
  const cmd = parts[0].toLowerCase();
  const login = norm(event.chatter_user_login);
  const display = event.chatter_user_name || login;
  // Count recognized calls once by Twitch message ID, even if a command is denied/cooling down.
  // Never affect execution or EXP/points when analytics storage is unavailable.
  // Keep the special cancellation path independent of config/analytics errors.
  let raw:any=null;
  let configError:unknown=null;
  try { raw=await readCommandConfig(env); }
  catch(e) { configError=e; }
  if(configError===null){
    try { await recordViewerCommand(env,event,cmd,raw); } catch(e) { console.warn("Command statistics unavailable",safeRuntimeError(e)); }
  }
  if (cmd === "!pokecancel") { await handlePokemonTradeCommand(env,event,"pokecancel",parts,display); return; }
  if (cmd === "!pokedecline") return;
  if(configError!==null)throw configError;
  const settings = await loadCommandSettings(env,raw);
  const masterEnabled = commandMasterEnabled(raw);

  // Emergency raffle cancel is resolved before warning/auto-finish and before stream-live
  // gating. If a raffle is active, !cancelraffle must always be able to invalidate it
  // immediately instead of racing the scheduled finisher.
  const cancelCfg = settings.cancelraffle;
  if (cancelCfg && commandMatchesConfig(cmd,cancelCfg,masterEnabled)) {
    if (!commandPermissionAllows(event,env,cancelCfg.permission)) return;
    if (!await tryEnterCloudCommandCooldown(env,"cancelraffle",event.chatter_user_id,cancelCfg)) return;
    const active = await getYuraRaffleState(env);
    if (!active?.active) {
      await sendChat(env,`@${display} nie ma aktywnego raffle.`);
      return;
    }
    if (active.mode === "jackpot" && active.jackpotId) {
      // Do not allow cancellation after the deadline to force a refund instead of drawing.
      const timerElapsed = Date.parse(active.endsAtUtc) <= Date.now();
      await finishJackpot(env,active.jackpotId,!timerElapsed);
      // finishJackpot releases its own matching state and gate, before chat.
      return;
    } else if (isTimedManualRaffle(active)) {
      // Claim cancellation before announcing; never erase a subsequent raffle.
      if (!await replaceManualRaffleState(env,active,null)) return;
      await sendChat(env,"🎟️ Raffle anulowany.");
      return;
    } else {
      await sendChat(env,"🎟️ Raffle anulowany.");
    }
    await setYuraRaffleState(env,null);
    return;
  }

  await warnYuraRaffleIfDue(env);
  await finishYuraRaffleIfDue(env);
  if (cmd === "!join") {
    // Automatic viewer accrual excludes the broadcaster; manual entry must not.
    if (!login || knownBotLogin(login) || event.chatter_user_id === env.TWITCH_BOT_USER_ID) return;
    const state = await getYuraRaffleState(env);
    if (!state?.active || state.mode === "auto" || Date.parse(state.endsAtUtc) <= Date.now()) return;
    const isBroadcaster = event.chatter_user_id === env.TWITCH_BROADCASTER_ID;
    if (!isBroadcaster && !await viewerQualification(env,login,event.chatter_user_id)) return;
    if (state.mode === "jackpot") {
      if (!state.jackpotId || isYuraPointsBotLogin(login)) return;
      if(!await allowFollowOnlyCommand(env,event,display,"!join do Jackpot"))return;
      const previous = await env.DB.prepare("SELECT 1 x FROM jackpot_entries WHERE session_id=?1 AND login=?2").bind(state.jackpotId,login).first<any>();
      if (previous) { await sendChat(env,`🎰 @${display} już jesteś w jackpot.`); return; }
      const session = await env.DB.prepare("SELECT stake,status FROM jackpot_sessions WHERE id=?1").bind(state.jackpotId).first<any>();
      if (!session || session.status !== "open") return;
      await ensureAccount(env,event.chatter_user_id,login,display);
      try {
        await env.DB.prepare(`INSERT INTO jackpot_entries(session_id,login,twitch_user_id,display_name,stake,joined_at_utc)
          VALUES(?1,?2,?3,?4,?5,?6)`).bind(state.jackpotId,login,event.chatter_user_id,display,session.stake,nowIso()).run();
      } catch {
        const account = await getAccount(env,login);
        await sendChat(env,account && account.points < session.stake
          ? `🎰 @${display} potrzebujesz ${Number(session.stake).toLocaleString('pl-PL')} YURA (masz ${account.points.toLocaleString('pl-PL')}).`
          : `🎰 @${display} nie można dołączyć (duplikat lub zamknięte losowanie).`);
        return;
      }
      if(state.joinConfirmation===true){
        const count = await env.DB.prepare("SELECT COUNT(*) n FROM jackpot_entries WHERE session_id=?1").bind(state.jackpotId).first<{n:number}>();
        await sendChat(env,`🎰 @${display} dołączył do JACKPOT • ${Number(count?.n || 0)} graczy • pula ${(Number(count?.n || 0)*Number(session.stake)).toLocaleString('pl-PL')} YURA.`);
      }
      return;
    }
    // Retry optimistic writes against the current draw, never revive an expired/cancelled draw.
    let snapshot=state;
    for(let attempt=0;attempt<6;attempt++) {
      if(!isTimedManualRaffle(snapshot)||snapshot.endsAtUtc!==state.endsAtUtc||snapshot.id!==state.id||Date.parse(snapshot.endsAtUtc)<=Date.now()) return;
      if(snapshot.entries.some(x=>x.login===login||(event.chatter_user_id&&x.userId===event.chatter_user_id))) {
        await sendChat(env,`🎟️ @${display} już jesteś w raffle.`);
        return;
      }
      const joined={...snapshot,entries:[...snapshot.entries,{userId:event.chatter_user_id,login,display}]};
      if(await replaceManualRaffleState(env,snapshot,joined)) {
        if(joined.joinConfirmation!==false)
          await sendChat(env,`🎟️ @${display} dołączył do raffle • uczestników: ${joined.entries.length}.`);
        return;
      }
      const fresh=await getYuraRaffleState(env);
      if(!fresh) return;
      snapshot=fresh;
    }
    return;
  }

  let match = Object.entries(settings).find(([,cfg]) => commandMatchesConfig(cmd,cfg,masterEnabled));
  // A permanent spelling alias, including for accounts with older saved settings.
  if(!match && cmd==="!pokeslot" && settings.pokeslots?.enabled)
    match=["pokeslots",settings.pokeslots];
  // Build 311: numeric death increments belong to the same DEDGE command/policy.
  // The legacy DEDGES config is retained only for settings compatibility and is not executable.
  if (match?.[0] === "deathsAmount") match = undefined;
  if (!match) {
    // OWN commands use the same independent CLOUD 24/7 / STREAM ON policy as fixed commands.
    const customCommands = await loadCustomCommands(env,raw);
    const custom = customCommands.find(x => x.enabled &&
      x.aliases.split(",").map(a => a.trim().toLowerCase()).includes(cmd));
    if (custom) {
      if (!custom.alwaysOnline && !(custom.streamOn && await isStreamLiveForOnlineCommand(env))) return;
      const cooldownConfig: CommandConfig = {
        enabled: true, alwaysOnline: custom.alwaysOnline, streamOn: custom.streamOn, aliases: custom.aliases, permission: custom.permission,
        userCooldown: custom.userCooldown, globalCooldown: custom.globalCooldown
      };
      if (!commandPermissionAllows(event,env,custom.permission)) return;
      if (!await tryEnterCloudCommandCooldown(env, `custom:${custom.id}`, event.chatter_user_id, cooldownConfig)) return;
      await sendChat(env, renderZakole(custom.message,display,custom.zakoleRange));
      return;
    }

    const suggestion = findYuraPointsCommandSuggestion(cmd,settings,masterEnabled);
    if (suggestion) await sendChat(env, `@${display} niepoprawna komenda YURA. Spróbuj: ${suggestion}.`);
    return;
  }
  const [key,cfg] = match;

  // ONLINE commands must work on the FIRST chat message after going live.
  // stream_live is refreshed by EventSub/cron, but either may lag the actual start.
  // If the cached flag is still OFFLINE, verify Twitch directly before rejecting.
  if (!cfg.alwaysOnline && !(cfg.streamOn && await isStreamLiveForOnlineCommand(env))) {
    if(key==="jackpot")await sendChat(env,`🎰 @${display} !jackpot działa tylko podczas transmisji (ONLINE).`);
    return;
  }
  // These explicit Follow requirements cannot be overridden by older
  // persisted EVERYONE or moderator permission settings.
  const followerCommands=["jackpot","deaths","pokemon","pokeroll","pokeslots","pokebuy","pokesell","pokeaccept"];
  if(followerCommands.includes(key) && !await allowFollowOnlyCommand(env,event,display,cmd))return;
  if(!followerCommands.includes(key) && !commandPermissionAllows(event,env,cfg.permission))return;
  if (key !== "jackpot" && key !== "raffle" && key !== "sraffle" && key !== "autoraffle" && !await tryEnterCloudCommandCooldown(env,key,event.chatter_user_id,cfg)) return;

  if (key === "alertcontrol") {
    // Alert queue controls are intentionally local: Desktop forwards them to Streamer.bot.
    // Cloud only claims the command so it never emits an "unknown command" reply.
    return;
  }

  if (key === "autoraffle") {
    const active = await getYuraRaffleState(env);
    if (active?.active) { await sendChat(env,`@${display} raffle już trwa.`); return; }
    const prizeArg = parts[1];
    if (prizeArg && (!/^\d+$/.test(prizeArg) || !Number.isSafeInteger(Number(prizeArg)) || Number(prizeArg)<10 || Number(prizeArg)>1000000)) {
      await sendChat(env,`🎟️ @${display} podaj pulę od 10 do 1 000 000 YURA, np. !autoraffle 1000.`); return;
    }
    const prize = prizeArg ? Number(prizeArg) : 1000;
    const chatters = await qualifiedChatters(env,await getCurrentChatters(env));
    if (chatters.length < 3) { await sendChat(env,`🎟️ @${display} auto-raffle wymaga co najmniej 3 widzów.`); return; }
    const entries:YuraRaffleEntry[] = chatters.map((x:any) => ({
      userId:String(x?.user_id ?? ""),login:norm(x?.user_login ?? ""),display:String(x?.user_name ?? x?.user_login ?? "")
    }));
    const duration = 6;
    if(!await tryStartRaffleFamily(env,display,duration,cfg))return;
    const state:YuraRaffleState = {
      active:true,mode:"auto",id:crypto.randomUUID(),prize,
      endsAtUtc:new Date(Date.now()+duration*1000).toISOString(),durationSeconds:duration,
      entries,winnerCount:3,warningSent:true,joinConfirmation:false,warning20Seconds:false,warningFinalThird:false
    };
    await setYuraRaffleState(env,state);
    await sendChat(env,`🎟️ Auto-raffle • pula ${prize.toLocaleString('pl-PL')} YURA • 3 zwycięzców (50/35/15%) • losowanie za 6s.`);
    await new Promise(resolve => setTimeout(resolve,duration*1000));
    await finishYuraRaffleIfDue(env);
    return;
  }

  if (key === "jackpot") {
    const stakeRaw=parts[1];
    const validStake=!!stakeRaw && /^\d+$/.test(stakeRaw)
      && Number.isSafeInteger(Number(stakeRaw)) && Number(stakeRaw)>=1 && Number(stakeRaw)<=1000000;
    // Length is configured in YURA Desktop and synced to Cloud. A second
    // chat argument cannot change the streamer's configured duration.
    if(!validStake || parts.length!==2){
      await sendChat(env,`🎰 @${display} użyj !jackpot <wpisowe>, np. !jackpot 1000. Czas losowania ustawia streamer w aplikacji YURA.`);
      return;
    }
    const active=await getYuraRaffleState(env);
    if(active?.active){
      await sendChat(env,`🎰 @${display} ${active.mode==="jackpot"?"Jackpot":"Inne raffle"} już trwa. ${active.mode==="jackpot"?"Dołącz: !join.":"Spróbuj po zakończeniu."}`);
      return;
    }
    const remaining=await remainingJackpotCooldownSeconds(env,event.chatter_user_id,cfg);
    if(remaining>0){
      await sendChat(env,`🎰 @${display} cooldown Jackpota: jeszcze ${remaining} s. Spróbuj ponownie po odliczaniu.`);
      return;
    }
    const stake=Number(stakeRaw);
    // Opening a jackpot is the author\u2019s first paid !join. Verify the
    // author\u2019s balance before taking the shared Raffle / Jackpot start gate.
    if(isYuraPointsBotLogin(login) || !/^\d+$/.test(String(event.chatter_user_id||""))){
      await sendChat(env,`🎰 @${display} nie można uruchomić Jackpota z konta bota lub bez identyfikatora Twitch.`);
      return;
    }
    await ensureAccount(env,event.chatter_user_id,login,display);
    const authorAccount=await getAccount(env,login);
    if(!authorAccount || Number(authorAccount.points)<stake){
      await sendChat(env,`🎰 @${display} potrzebujesz ${stake.toLocaleString("pl-PL")} YURA, aby uruchomić Jackpot i automatycznie dołączyć (masz ${Number(authorAccount?.points||0).toLocaleString("pl-PL")}).`);
      return;
    }
    const configured=Math.max(5,Math.min(3600,Math.trunc(Number(cfg.defaultDurationSeconds ?? 60))||60));
    const duration=configured;
    const endsAtUtc=new Date(Date.now()+duration*1000).toISOString();
    if(!await tryStartRaffleFamily(env,display,duration,cfg))return;
    const state:YuraRaffleState={active:true,mode:"jackpot",prize:stake,endsAtUtc,durationSeconds:duration,
      entries:[{userId:event.chatter_user_id,login,display}],
      winnerCount:1,warningSent:true,joinConfirmation:cfg.joinConfirmation===true};
    try {
      const createdAt=nowIso();
      // One D1 transaction publishes the funded session AND the active raffle
      // state. The entry trigger debits and audits exactly once. D1 changes
      // includes trigger writes; its value must not be used as an entry count.
      // A missing session yields NULL for the NOT NULL session_id, aborting
      // the entire batch rather than leaving an empty open session.
      await env.DB.batch([
        env.DB.prepare(`INSERT INTO jackpot_sessions(stake,ends_at_utc,created_at_utc) VALUES(?1,?2,?3)`)
          .bind(stake,endsAtUtc,createdAt),
        env.DB.prepare(`INSERT INTO jackpot_entries(session_id,login,twitch_user_id,display_name,stake,joined_at_utc)
          VALUES((SELECT id FROM jackpot_sessions WHERE status='open' AND stake=?4 AND created_at_utc=?5 AND ends_at_utc=?6),?1,?2,?3,?4,?5)`)
          .bind(login,event.chatter_user_id,display,stake,createdAt,endsAtUtc),
        env.DB.prepare(`INSERT INTO meta(key,value)
          VALUES('yura_raffle_state_json',json_set(?1,'$.jackpotId',(SELECT id FROM jackpot_sessions WHERE status='open' AND stake=?2 AND created_at_utc=?3 AND ends_at_utc=?4)))
          ON CONFLICT(key) DO UPDATE SET value=excluded.value`)
          .bind(JSON.stringify(state),stake,createdAt,endsAtUtc)
      ]);
    } catch(e){
      // A failed D1 statement rolls back the session, entry, debit, audit
      // and active state together. Release the gate for a valid retry.
      await env.DB.prepare(`DELETE FROM command_cooldowns WHERE command_key=?1 AND user_id='*'`)
        .bind(RAFFLE_SHARED_START_KEY).run();
      console.warn("Jackpot organizer auto-join failed",String(e));
      const current=await getAccount(env,login);
      await sendChat(env,Number(current?.points||0)<stake
        ? `🎰 @${display} nie masz już wystarczająco punktów (${Number(current?.points||0).toLocaleString("pl-PL")} YURA). Jackpot nie wystartował.`
        : `🎰 @${display} nie udało się bezpiecznie uruchomić Jackpota. Spróbuj ponownie — nie otwarto pustej sesji.`);
      return;
    }
    await armRaffleClock(env);
    await tryEnterCloudCommandCooldown(env,JACKPOT_START_COOLDOWN_KEY,event.chatter_user_id,cfg);
    await sendChat(env,`🎰 Jackpot wystartował! • wpisowe ${stake.toLocaleString("pl-PL")} YURA • dołącz: !join`);
    return;
  }
  if (key === "raffle" || key === "sraffle" || key === "jackpot") {
    const active = await getYuraRaffleState(env);
    if (active?.active) {
      await sendChat(env,`@${display} raffle już trwa lub jest rozliczane. Dołącz: !join.`);
      return;
    }
    const defaultPrize = key === "sraffle" ? 1000 : 5000;
    const prize = Math.max(1,Math.min(1000000,Math.trunc(Number(parts[1] ?? defaultPrize)) || defaultPrize));
    const configuredDuration = Math.max(5,Math.min(3600,Math.trunc(Number(cfg.defaultDurationSeconds ?? 60)) || 60));
    const duration = Math.max(5,Math.min(3600,Math.trunc(Number(parts[2] ?? configuredDuration)) || configuredDuration));
    if(!await tryStartRaffleFamily(env,display,duration,cfg))return;
    const state:YuraRaffleState = { active:true, id:crypto.randomUUID(), mode:key === "sraffle" ? "single" : "multi", prize, endsAtUtc:new Date(Date.now()+duration*1000).toISOString(), durationSeconds:duration, entries:[{ userId:event.chatter_user_id, login, display }], warningSent:false, joinConfirmation:cfg.joinConfirmation !== false, warning20Seconds:cfg.warning20Seconds !== false, warningFinalThird:cfg.warningFinalThird !== false };
    await setYuraRaffleState(env,state);
    await armRaffleClock(env);
    await sendChat(env,key === "sraffle"
      ? `🎟️ Raffle o ${prize.toLocaleString("pl-PL")} YURA • ${duration}s • jeden zwycięzca • wpisz !join.`
      : `🎟️ Multi-raffle o ${prize.toLocaleString("pl-PL")} YURA • ${duration}s • wpisz !join.`);
    return;
  }
  if (key === "deaths") {
    // The broadcaster's own channel may execute numeric increments. Other viewers
    // can increment by one; VIPs and moderators can specify an amount.
    let amount = 1;
    if (parts.length > 1) {
      if (!/^\d+$/.test(parts[1])) return;
      const parsed = Number(parts[1]);
      if (!Number.isSafeInteger(parsed) || parsed < 1) return;
      amount = Math.min(9999, parsed);
      if (amount > 1 && !commandPermissionAllows(event, env, "VIP")) return;
    }
    // A missing ready flag previously silently discarded all commands.
    // Never replace an existing count when initializing the cloud state.
    const rows = await env.DB.prepare("SELECT key,value FROM meta WHERE key IN ('death_active_counter','death_count_1','death_count_2','death_count_3')").all<{key:string,value:string}>();
    const deathMeta = new Map<string,string>((rows.results ?? []).map(x => [String(x.key), String(x.value ?? "")] as [string,string]));
    const active = Math.max(1, Math.min(3, Math.trunc(Number(deathMeta.get("death_active_counter") ?? 1)) || 1));
    const keyName = `death_count_${active}`;
    await env.DB.batch([
      env.DB.prepare("INSERT INTO meta(key,value) VALUES('death_state_ready','1') ON CONFLICT(key) DO UPDATE SET value='1'"),
      env.DB.prepare("INSERT INTO meta(key,value) VALUES('death_active_counter',?1) ON CONFLICT(key) DO NOTHING").bind(String(active)),
      env.DB.prepare("INSERT INTO meta(key,value) VALUES(?1,'0') ON CONFLICT(key) DO NOTHING").bind(keyName),
      env.DB.prepare("UPDATE meta SET value=CAST(MIN(999999,MAX(0,CAST(value AS INTEGER))+?1) AS TEXT) WHERE key=?2").bind(amount,keyName)
    ]);
    const next = Math.max(0,Number(await getMetaValue(env,keyName)) || 0);
    await logCloudEvent(env, "DEATHS", login, display, `RPG ${active} +${amount} -> ${next}`, amount);
    return;
  }

  if (key === "points") {
    const target = parts[1] ? norm(parts[1]) : login;
    const row = await getAccount(env, target);
    await sendChat(env, `@${display} ${target}: ${(row?.points ?? 0).toLocaleString("pl-PL")} YURA.`);
    return;
  }
  if (key === "pokesell" || key === "pokeaccept" || key === "pokecancel") {
    await handlePokemonTradeCommand(env,event,key,parts,display);return;
  }
  if (key === "pokemon") {
    if(parts.length!==1) {
      await sendChat(env,`@${display} użyj !pokemon, aby wylosować pierwszego Pokémona za darmo lub sprawdzić już przypisanego. Nowe losowanie: !pokeroll (5 000 YURA).`);
      return;
    }
    let assigned=null;
    try { assigned=await assignFirstPokemonForChat(env,event); }
    catch (ex) { console.warn("Pokemon initial draw unavailable",String((ex as Error)?.name||"error")); }
    if(!assigned) {
      await sendChat(env,`@${display} nie udało się pobrać Pokémona. Spróbuj ponownie za chwilę; żadne punkty nie zostały pobrane.`);
    } else if(assigned.created) {
      await sendChat(env,`🎲 @${display} Twój pierwszy Pokémon to ${assigned.name} (#${assigned.id})! Jest Twój na stałe i nic nie kosztował. Nowy los: !pokeroll za 5 000 YURA.`);
    } else {
      const places=await getPokemonPlaces(env,String(event.chatter_user_id||''));
      const owned=places.owned.map(p=>p.name+' (#'+p.id+')').join(', ');
      await sendChat(env,`🎮 @${display} Twoje Pokémony (${places.owned.length}/5): ${owned}.`);
    }
    return;
  }
  if (key === "pokeslots" || key === "pokebuy") {
    if(parts.length!==1){await sendChat(env,`@${display} użyj !${key} bez argumentów.`);return;}
    const userId=String(event.chatter_user_id||'');
    const places=await getPokemonPlaces(env,userId);
    if(key==="pokeslots"){
      const prices=POKEMON_SLOT_PRICES.slice(1).map((price,i)=>"#"+(i+1)+" "+(price===0?"DARMOWY":price.toLocaleString("pl-PL"))).join(" • ");
      const next=places.unlocked===0?" • Pierwszy: !pokemon":places.unlocked<5?" • Kup kolejny: !pokebuy":"";
      await sendChat(env,`🎮 @${display} Cennik slotów: ${prices} YURA. Odblokowano: ${places.unlocked}/5${next}`);return;
    }
    if(!places.unlocked){await sendChat(env,`@${display} najpierw użyj !pokemon, aby otrzymać darmowego Pokémona.`);return;}
    const result=await buyPokemonPlace(env,event);
    if(result.status==='bought' && result.pokemon)
      await sendChat(env,`✅ @${display} odblokował slot ${result.slot}/5 i wylosował ${result.pokemon.name} (#${result.pokemon.id})!`);
    else if(result.status==='unavailable')
      await sendChat(env,`@${display} nie udało się bezpiecznie wylosować Pokémona. Zakup anulowany, punkty nie zostały pobrane.`);
    else if(result.status==='insufficient')await sendChat(env,`@${display} miejsce ${result.slot}/5 kosztuje ${result.price.toLocaleString('pl-PL')} YURA. Sprawdź !points.`);
    else if(result.status==='max')await sendChat(env,`@${display} wszystkie 5 miejsc masz już odblokowane.`);
    else if(result.status==='trade-pending')await sendChat(env,`@${display} zakończ najpierw aktywną ofertę wymiany.`);
    return;
  }
  if (key === "pokeroll") {
    const places=await getPokemonPlaces(env,String(event.chatter_user_id||''));
    if(!places.unlocked){await sendChat(env,`@${display} najpierw użyj !pokemon — pierwszy Pokémon jest za darmo.`);return;}
    const target=parts.slice(1).join(' ').trim();
    if(places.unlocked>1 && !target){
      await sendChat(env,`@${display} masz ${places.unlocked} odblokowanych miejsc. Podaj nazwę posiadanego Pokémona, np. !pokeroll charizard (!pokemon pokaże kolekcję).`);return;
    }
    const selected=target ? findTradePokemon(places.owned,target) : null;
    if(target && !selected){
      await sendChat(env,`@${display} nie masz Pokémona ${target}. Użyj !pokemon, aby sprawdzić kolekcję.`);return;
    }
    const openSlot=Array.from({length:places.unlocked},(_,i)=>i+1).find(n=>!places.owned.some(x=>x.slot===n));
    if(openSlot && (selected || places.unlocked===1)){
      const result=await rollExtraPokemon(env,event,openSlot);
      if(result.status==='changed' && result.pokemon)
        await sendChat(env,`🎲 @${display} nowy Pokémon: ${result.pokemon.name} (#${result.pokemon.id})! Kolekcja ${places.owned.length+1}/${places.unlocked}. ${selected ? selected.name + ' pozostaje w kolekcji. ' : ''}• ${rollBalanceText(result.balance)}`);
      else if(result.status==='insufficient')await sendChat(env,`@${display} !pokeroll wymaga 5 000 YURA.`);
      else if(result.status==='trade-pending')await sendChat(env,`@${display} najpierw zakończ aktywną wymianę.`);
      else if(result.status==='unavailable')await sendChat(env,`@${display} nie udało się wylosować wolnego Pokémona. Nie pobrano punktów.`);
      return;
    }
    if(!selected){
      await sendChat(env,`@${display} wszystkie odblokowane miejsca są zajęte. Wskaż Pokémona do zastąpienia, np. !pokeroll charizard, albo kup kolejne miejsce komendą !pokebuy.`);return;
    }
    if(selected && selected.slot>1){
      const result=await rollExtraPokemon(env,event,selected.slot,selected.id);
      if(result.status==='changed' && result.pokemon)
        await sendChat(env,`🎲 @${display} ${selected.name} został zastąpiony przez ${result.pokemon.name} (#${result.pokemon.id}). • ${rollBalanceText(result.balance)}`);
      else if(result.status==='insufficient')await sendChat(env,`@${display} !pokeroll wymaga 5 000 YURA.`);
      else if(result.status==='trade-pending')await sendChat(env,`@${display} najpierw zakończ aktywną wymianę.`);
      else if(result.status==='unavailable')await sendChat(env,`@${display} nie udało się wylosować wolnego Pokémona. Bez opłaty.`);
      return;
    }
    // Legacy primary position remains owned by pokemon_profiles and retains its existing audit.
    let result;
    try { result=await rerollPokemonForChat(env,event); }
    catch (ex) { console.warn("Pokemon reroll rejected",String((ex as Error)?.name||"error"));
      await sendChat(env,`@${display} Pokémon zajęty lub losowanie niedostępne. Spróbuj ponownie; punkty nie zostały pobrane.`);
      return;
    }
    if(result.status==='changed' && result.pokemon) {
      await sendChat(env,`🎲 @${display} wylosowano ${result.pokemon.name} (#${result.pokemon.id})! • ${rollBalanceText(result.balance)}`);
    } else if(result.status==='unassigned') {
      await sendChat(env,`@${display} najpierw użyj !pokemon — pierwszy Pokémon jest za darmo.`);
    } else if(result.status==='insufficient') {
      await sendChat(env,`@${display} !pokeroll kosztuje 5 000 YURA. Masz: ${result.balance.toLocaleString('pl-PL')} YURA.`);
    } else if(result.status==='trade-pending') {
      await sendChat(env,`@${display} masz otwartą wymianę. Użyj !pokecancel lub poczekaj na zakończenie.`);
    } else if(result.status==='unavailable') {
      await sendChat(env,`@${display} chwilowo nie udało się wylosować Pokémona. Nie pobrano punktów.`);
    }
    return;
  }
  if (key === "watchtime") {
    const target = parts[1] ? norm(parts[1]) : login;
    const row = await getAccount(env, target);
    await sendChat(env, `@${display} watchtime ${target}: ${formatWatch(row?.watch_seconds ?? 0)}.`);
    return;
  }
  if (key === "top") {
    // Filter BEFORE LIMIT 5 so high-balance bots never consume a ranking slot.
    // Cloud owns !top while available; changing Desktop alone cannot fix this reply.
    const rows = await env.DB.prepare(`SELECT display_name,login,points FROM accounts
      WHERE points>0 AND login IN (SELECT login FROM viewer_chat_qualification WHERE messages>=5) AND (twitch_user_id IS NULL OR (twitch_user_id<>?1 AND twitch_user_id<>?2))
      ${PUBLIC_LEADERBOARD_BOT_SQL}
      ORDER BY points DESC, display_name COLLATE NOCASE LIMIT 5`)
      .bind(String(env.TWITCH_BROADCASTER_ID || ""), String(env.TWITCH_BOT_USER_ID || "")).all<any>();
    const top = (rows.results ?? []).filter((x:any) =>
      !knownBotLogin(String(x.login ?? "")) && !knownBotLogin(String(x.display_name ?? "")));
    const summary = top.map((x:any,i:number)=>`#${i+1} ${x.display_name||x.login} ${Number(x.points).toLocaleString("pl-PL")}`).join(" • ");
    await sendChat(env, `🏆 ${summary || "ranking jest pusty"}`);
    return;
  }
  if (key === "add" || key === "remove") {
    const target = norm(parts[1] ?? "");
    const amount = Math.trunc(Number(parts[2] ?? 0));
    const primary = cfg.aliases.split(",").map(x=>x.trim()).find(Boolean) || `!${key}`;
    const usage = key === "add"
      ? `${primary} @nick <liczba> lub ${primary} all <liczba>`
      : `${primary} @nick <liczba>`;
    if (!target || !Number.isFinite(amount) || amount <= 0) {
      await sendChat(env, `@${display} użyj: ${usage}.`);
      return;
    }
    if (key === "add" && target === "all") {
      const viewers = await qualifiedChatters(env,await getCurrentChatters(env));
      let awarded = 0;
      for (const viewer of viewers) {
        const viewerLogin = norm(viewer?.user_login ?? "");
        if (!viewerLogin) continue;
        await addPoints(env, String(viewer?.user_id ?? ""), viewerLogin, String(viewer?.user_name ?? viewerLogin), amount, `add all present by ${login}`, "chat-admin");
        awarded++;
      }
      await sendChat(env, `@${display} dodano ${amount.toLocaleString("pl-PL")} YURA wszystkim obecnym: ${awarded.toLocaleString("pl-PL")} osobom.`);
      return;
    }
    if (key === "remove" && target === "all") {
      await sendChat(env, `@${display} REMOVE nie obsługuje all. Użyj: ${usage}.`);
      return;
    }
    const delta = key === "remove" ? -amount : amount;
    const balance = await addPoints(env, "", target, target, delta, `${key} by ${login}`, "chat-admin");
    await sendChat(env, key === "remove"
      ? `@${display} usunięto ${amount.toLocaleString("pl-PL")} YURA z @${target}. Saldo: ${balance.toLocaleString("pl-PL")}.`
      : `@${display} dodano ${amount.toLocaleString("pl-PL")} YURA dla @${target}. Saldo: ${balance.toLocaleString("pl-PL")}.`);
    return;
  }
  if (key === "gamble") {
    const row = await getAccount(env, login);
    const current = row?.points ?? 0;
    const wagerArg = String(parts[1] ?? "").trim().toLowerCase();
    let stake = 0;
    if (wagerArg === "all" || wagerArg === "max") {
      stake = current;
    } else if (wagerArg.endsWith("%")) {
      const percent = Number(wagerArg.slice(0, -1).replace(",", "."));
      if (Number.isFinite(percent) && percent > 0 && percent <= 100 && current > 0)
        stake = Math.max(1, Math.floor(current * percent / 100));
      else
        stake = Number.NaN;
    } else {
      stake = Math.trunc(Number(wagerArg || 0));
    }
    if (!Number.isFinite(stake) || stake <= 0 || stake > current) {
      const primary = cfg.aliases.split(",").map(x=>x.trim()).find(Boolean) || "!gamble";
      await sendChat(env, `@${display} użyj: ${primary} <kwota|procent%|all>. Masz ${Number(current).toLocaleString("pl-PL")} YURA.`);
      return;
    }
    const winPercent = Math.max(0, Math.min(100, Number(cfg.winPercent ?? 50)));
    const critWinPercent = Math.max(0, Math.min(100 - winPercent, Number(cfg.critWinPercent ?? 1)));
    const rollPercent = (crypto.getRandomValues(new Uint32Array(1))[0] / 0x100000000) * 100;
    const critWin = rollPercent < critWinPercent;
    const win = !critWin && rollPercent < critWinPercent + winPercent;

    // The operator controls total CRIT WIN chance. Once CRIT triggers, payout tier is fixed:
    // 90% -> 2x, 9% -> 3x, 1% -> 5x.
    let critMultiplier = 0;
    if (critWin) {
      const critTierRoll = (crypto.getRandomValues(new Uint32Array(1))[0] / 0x100000000) * 100;
      critMultiplier = critTierRoll < 90 ? 2 : critTierRoll < 99 ? 3 : 5;
    }

    const delta = critWin ? stake * critMultiplier : win ? stake : -stake;
    const balance = await addPoints(env, event.chatter_user_id, login, display, delta, critWin ? `gamble crit win x${critMultiplier}` : "gamble", "chat");
    await logCloudEvent(env, "GAMBLE", login, display, critWin ? `crit x${critMultiplier}` : (win ? "win" : "loss"), delta);
    // Dedicated all-in stats. Other gamble stakes do not count as gamble ALL.
    // Never expose amounts, access tokens or message contents to public stats.
    if (wagerArg === "all" && event.message_id) {
      try {
        await env.DB.prepare(`INSERT OR IGNORE INTO stats_gamble_all
          (event_id,twitch_user_id,login,outcome,created_at_utc) VALUES(?1,?2,?3,?4,?5)`)
          .bind(String(event.message_id),String(event.chatter_user_id),login,critWin||win?'win':'loss',nowIso()).run();
      } catch (statsError) { console.warn('YURA gamble all stats failed',String(statsError)); }
    }
    // Separate prize roll, only for literal !gamble all (max is excluded).
    if (wagerArg === "all") {
      try { await maybeGrantPermanentVip(env,event,stake,critWin||win); }
      catch (err:any) { console.warn("VIP bonus error",String(err?.message??err)); }
    }
    await sendChat(env, critWin
      ? `@${display} 💥 CRIT WIN x${critMultiplier} +${delta.toLocaleString("pl-PL")} YURA • saldo ${balance.toLocaleString("pl-PL")}.`
      : win
        ? `@${display} 🎲 WYGRANA +${stake.toLocaleString("pl-PL")} YURA • saldo ${balance.toLocaleString("pl-PL")}.`
        : `@${display} 🎲 przegrana -${stake.toLocaleString("pl-PL")} YURA • saldo ${balance.toLocaleString("pl-PL")}.`);
    return;
  }
  if (key === "uptime") {
    // Get Streams also accepts a normal user token. The bot token is already
    // proven valid by chat sending, making this path independent of app-token creation.
    const res = await twitchApi(env, `https://api.twitch.tv/helix/streams?user_id=${encodeURIComponent(env.TWITCH_BROADCASTER_ID)}`, {}, "bot");
    const body:any = res.ok ? await res.json() : null;
    const stream = Array.isArray(body?.data) && body.data.length ? body.data[0] : null;
    if (!stream?.started_at) await sendChat(env, `@${display} stream jest teraz offline.`);
    else {
      const sec = Math.max(0, Math.floor((Date.now()-Date.parse(stream.started_at))/1000));
      await sendChat(env, `@${display} uptime: ${Math.floor(sec/3600)}h ${String(Math.floor((sec%3600)/60)).padStart(2,"0")}m.`);
    }
    return;
  }
  if (key === "accountage" || key === "followage") {
    const target = parts[1] ? norm(parts[1]) : login;
    const user:any = await twitchUserByLogin(env,target);
    if (!user) { await sendChat(env, `@${display} nie znaleziono użytkownika ${target}.`); return; }
    if (key === "accountage") {
      await sendChat(env, `@${display} konto ${user.display_name || target} ma ${formatAge(String(user.created_at ?? ""))}.`);
      return;
    }
    const res = await twitchApi(env, `https://api.twitch.tv/helix/channels/followers?broadcaster_id=${encodeURIComponent(env.TWITCH_BROADCASTER_ID)}&user_id=${encodeURIComponent(String(user.id))}&first=1`, {}, "broadcaster");
    const body:any = res.ok ? await res.json() : null;
    const followed = Array.isArray(body?.data) && body.data.length ? body.data[0]?.followed_at : null;
    await sendChat(env, followed
      ? `@${display} ${user.display_name || target} obserwuje kanał od ${formatAge(String(followed))}.`
      : `@${display} ${user.display_name || target} nie obserwuje kanału.`);
  }
}

function tibiaTotalExpForLevel(level:number): number {
  const l = Math.max(1, Math.trunc(level));
  if (l <= 1) return 0;
  return Math.max(0, Math.trunc((50 * (l*l*l - 6*l*l + 17*l - 12)) / 3));
}

function tibiaLevelForExp(exp:number): number {
  const value = Math.max(0, Math.trunc(exp || 0));
  let lo = 1;
  let hi = 2;
  while (hi < 1000000 && tibiaTotalExpForLevel(hi) <= value) {
    lo = hi;
    hi = Math.min(1000000, hi * 2);
    if (hi === lo) break;
  }
  while (lo + 1 < hi) {
    const mid = lo + Math.floor((hi - lo) / 2);
    if (tibiaTotalExpForLevel(mid) <= value) lo = mid;
    else hi = mid;
  }
  return lo;
}

type ExpSettings = { per_message:number; first_message_bonus:number; per_level:number };

async function expSettings(env: Env): Promise<ExpSettings> {
  const fallback: ExpSettings = {
    per_message: Math.max(0, Math.trunc(num(env.EXP_PER_MESSAGE, 10))),
    first_message_bonus: Math.max(0, Math.trunc(num(env.EXP_FIRST_MESSAGE_BONUS, 300))),
    per_level: Math.max(1, Math.trunc(num(env.EXP_PER_LEVEL, 1000)))
  };
  const row = await env.DB.prepare("SELECT value FROM meta WHERE key='exp_settings_json' LIMIT 1").first<{value:string}>();
  if (!row?.value) return fallback;
  try {
    const parsed:any = JSON.parse(row.value);
    return {
      per_message: Math.max(0, Math.min(100000, Math.trunc(Number(parsed?.per_message ?? fallback.per_message) || 0))),
      first_message_bonus: Math.max(0, Math.min(1000000, Math.trunc(Number(parsed?.first_message_bonus ?? fallback.first_message_bonus) || 0))),
      per_level: Math.max(1, Math.min(10000000, Math.trunc(Number(parsed?.per_level ?? fallback.per_level) || fallback.per_level)))
    };
  } catch { return fallback; }
}

async function apiExpSettings(env: Env) {
  const base = await expSettings(env);
  let raw:any = {};
  try {
    const value = await getMetaValue(env,"exp_settings_json");
    raw = value ? JSON.parse(value) : {};
  } catch {}
  return json({
    ok:true,
    ...base,
    message_cooldown_seconds: 60,
    watchtime_per_10m: Math.max(0, Math.trunc(Number(raw?.watchtime_per_10m ?? 0) || 0)),
    sub_t1: Math.max(0, Math.trunc(Number(raw?.sub_t1 ?? 1000) || 0)),
    sub_t2: Math.max(0, Math.trunc(Number(raw?.sub_t2 ?? 2000) || 0)),
    sub_t3: Math.max(0, Math.trunc(Number(raw?.sub_t3 ?? 5000) || 0)),
    gift_sub: Math.max(0, Math.trunc(Number(raw?.gift_sub ?? 750) || 0)),
    per_bit: Math.max(0, Math.trunc(Number(raw?.per_bit ?? 1) || 0)),
    donation_per_pln: Math.max(0, Math.trunc(Number(raw?.donation_per_pln ?? 20) || 0)),
    curve:"tibia"
  });
}

// Read-only rates for public ranking explanation. No OAuth tokens or private settings.
type PointsRates = {
  base_per_10m:number; tier1_per_10m:number; tier2_per_10m:number; tier3_per_10m:number;
  vip_bonus_per_10m:number; mod_bonus_per_10m:number; chat_message:number;
};
async function loadPointsRates(env:Env):Promise<PointsRates> {
  const bounded=(n:number)=>Math.max(0,Math.min(100000,Math.trunc(n)));
  const base=bounded(num(env.POINTS_BASE_PER_10M,100));
  // Before this feature the Worker paid the base rate to every viewer.
  // Preserve that effective behavior until the broadcaster explicitly saves new rates.
  const fallback:PointsRates={base_per_10m:base,tier1_per_10m:base,tier2_per_10m:base,tier3_per_10m:base,
    vip_bonus_per_10m:0,mod_bonus_per_10m:0,chat_message:bounded(num(env.POINTS_CHAT_MESSAGE,10))};
  const raw=await getMetaValue(env,"points_rates_json");
  if (!raw) return fallback;
  try {
    const saved=JSON.parse(raw);
    for(const key of Object.keys(fallback) as (keyof PointsRates)[]){
      if(typeof saved?.[key]==="number" && Number.isInteger(saved[key]) && saved[key]>=0 && saved[key]<=100000)
        fallback[key]=saved[key];
    }
  } catch {}
  return fallback;
}
async function handlePointsRates(req:Request,env:Env){
  if(!await requireBroadcasterToken(req,env))return json({ok:false,error:"unauthorized"},401);
  if(req.method==="GET")return json({ok:true,...await loadPointsRates(env)});
  let body:any;try{body=await req.json();}catch{return json({ok:false,error:"invalid json"},400);}
  const rates=await loadPointsRates(env);
  for(const key of Object.keys(rates) as (keyof PointsRates)[]){
    const value=body?.[key];
    if(typeof value!=="number" || !Number.isInteger(value) || value<0 || value>100000)
      return json({ok:false,error:"invalid rate: "+key},400);
    rates[key]=value;
  }
  await setMeta(env,"points_rates_json",JSON.stringify(rates));
  return json({ok:true,...rates});
}

async function apiPublicRewardRules(env:Env):Promise<Response>{
  const exp=await apiExpSettings(env);
  if(!exp.ok)return json({ok:false,error:"exp_settings_unavailable"},503);
  const settings:any=await exp.json();
  const rates=await loadPointsRates(env);
  return json({
    ok:true,
    source:"YURA Cloud",
    points:{
      per_chat_message:rates.chat_message,
      per_10m_presence:rates.base_per_10m
    },
    exp:{
      per_chat_message:settings.per_message,
      first_message_bonus:settings.first_message_bonus,
      per_10m_watchtime:settings.watchtime_per_10m,
      level_curve:"tibia"
    },
    notes:{
      exp_only_live:true,
      first_exp_bonus_per_stream:true,
      points_persist_between_months:true,
      gains_monthly:true,
      raffle_rewards_variable:true
    }
  });
}

function normalizeLoginList(value:any): string[] {
  const src = Array.isArray(value) ? value : String(value ?? "").split(/[,;\s]+/);
  return [...new Set(src.map((x:any)=>norm(String(x ?? "").replace(/^@/,""))).filter(Boolean))];
}
async function loadPointsBlacklist(env: Env): Promise<Set<string>> {
  const raw = await getMetaValue(env,"points_blacklist_json");
  try { return new Set(normalizeLoginList(raw ? JSON.parse(raw) : [])); } catch { return new Set(); }
}
async function loadExpBlacklist(env: Env): Promise<Set<string>> {
  const raw = await getMetaValue(env,"exp_settings_json");
  try {
    const parsed:any = raw ? JSON.parse(raw) : {};
    const list = normalizeLoginList(parsed?.blacklist ?? []);
    ["yuranetwork","yuranetworkttv","streamelements","nightbot","sery_bot","serybot","streamlabs","moobot","fossabot","creatisbot","botrix"].forEach(x=>list.push(x));
    return new Set(list);
  } catch { return new Set(["yuranetwork","streamelements","nightbot","sery_bot","serybot"]); }
}
async function handlePointsReset(_req: Request, _env: Env) {
  // Since v3.3.100 YURA Points never reset between months.
  // The endpoint is deliberately a read-only compatibility rejection.
  return json({ok:false,error:'permanent_points',
    message:'YURA Points are permanent. Only monthly GAINS EXP rotates.'},410);
}

async function handlePointsBlacklist(req: Request, env: Env) {
  if (!await requireBroadcasterToken(req,env)) return json({error:"unauthorized"},401);
  let body:any; try { body=await req.json(); } catch { return json({error:"invalid json"},400); }
  const blacklist=normalizeLoginList(body?.blacklist ?? []);
  await setMeta(env,"points_blacklist_json",JSON.stringify(blacklist));
  return json({ok:true,blacklist});
}

async function handleExpSettings(req: Request, env: Env) {
  if (!await requireBroadcasterToken(req,env)) return json({error:"unauthorized"},401);
  let body:any;
  try { body = await req.json(); } catch { return json({error:"invalid json"},400); }
  const settings:any = {
    per_message: Math.max(0, Math.min(100000, Math.trunc(Number(body?.per_message ?? 10) || 0))),
    first_message_bonus: Math.max(0, Math.min(1000000, Math.trunc(Number(body?.first_message_bonus ?? 300) || 0))),
    watchtime_per_10m: Math.max(0, Math.min(1000000, Math.trunc(Number(body?.watchtime_per_10m ?? 0) || 0))),
    sub_t1: Math.max(0, Math.min(10000000, Math.trunc(Number(body?.sub_t1 ?? 1000) || 0))),
    sub_t2: Math.max(0, Math.min(10000000, Math.trunc(Number(body?.sub_t2 ?? 2000) || 0))),
    sub_t3: Math.max(0, Math.min(10000000, Math.trunc(Number(body?.sub_t3 ?? 5000) || 0))),
    gift_sub: Math.max(0, Math.min(10000000, Math.trunc(Number(body?.gift_sub ?? 750) || 0))),
    per_bit: Math.max(0, Math.min(100000, Math.trunc(Number(body?.per_bit ?? 1) || 0))),
    donation_per_pln: Math.max(0, Math.min(1000000, Math.trunc(Number(body?.donation_per_pln ?? 20) || 0))),
    blacklist: normalizeLoginList(body?.blacklist ?? []),
    per_level: 1000
  };
  await setMeta(env, "exp_settings_json", JSON.stringify(settings));
  return json({ok:true, ...settings, message_cooldown_seconds:60, curve:"tibia"});
}

async function awardExpForChat(env: Env, event: TwitchChatEvent, login: string) {
  if ((await loadExpBlacklist(env)).has(norm(login))) return;
  const runtime = await env.DB.prepare(`SELECT key,value FROM meta WHERE key IN ('stream_live','stream_started_at_utc','exp_settings_json')`).all<{key:string,value:string}>();
  const meta = new Map<string,string>((runtime.results ?? []).map(x => [String(x.key), String(x.value ?? "")] as [string,string]));
  // EventSub / minute cron may lag when the first message arrives after go-live.
  // Confirm the stream directly only in that stale case, then persist its start key.
  if (meta.get('stream_live') !== '1' || !String(meta.get('stream_started_at_utc') ?? '').trim()) {
    try {
      const live = await getLiveStreamState(env);
      if (!live.live) return;
      const startedAt = live.startedAt || nowIso();
      await env.DB.batch([
        env.DB.prepare("INSERT INTO meta(key,value) VALUES('stream_live','1') ON CONFLICT(key) DO UPDATE SET value='1'"),
        env.DB.prepare("INSERT INTO meta(key,value) VALUES('stream_started_at_utc',?1) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
          .bind(startedAt),
        accrualStreamStart(env,startedAt)
      ]);
      meta.set('stream_live','1');
      meta.set('stream_started_at_utc',startedAt);
    } catch (error) {
      console.warn('EXP live-state check failed', String(error));
      return;
    }
  }
  const streamKey = String(meta.get('stream_started_at_utc') ?? '').trim();
  if (!streamKey) return;

  const messageId = String(event.message_id ?? '').trim();

  let settings: ExpSettings = {
    per_message: Math.max(0, Math.trunc(num(env.EXP_PER_MESSAGE, 10))),
    first_message_bonus: Math.max(0, Math.trunc(num(env.EXP_FIRST_MESSAGE_BONUS, 300))),
    per_level: Math.max(1, Math.trunc(num(env.EXP_PER_LEVEL, 1000)))
  };
  const settingsRaw = meta.get('exp_settings_json');
  if (settingsRaw) {
    try {
      const parsed:any = JSON.parse(settingsRaw);
      settings = {
        per_message: Math.max(0, Math.min(100000, Math.trunc(Number(parsed?.per_message ?? settings.per_message) || 0))),
        first_message_bonus: Math.max(0, Math.min(1000000, Math.trunc(Number(parsed?.first_message_bonus ?? settings.first_message_bonus) || 0))),
        per_level: Math.max(1, Math.min(10000000, Math.trunc(Number(parsed?.per_level ?? settings.per_level) || settings.per_level)))
      };
    } catch {}
  }

  // Only accepted chat awards advance this rolling cooldown, never watchtime,
  // rejected messages or ordinary YURA Points. The first chat of a new stream
  // is independently eligible for the existing first-message bonus.
  if (!messageId) return;
  const now = nowIso();
  const nowMs = Date.parse(now);
  let monthPrepared = false;
  for (let attempt = 0; attempt < 4; attempt++) {
    const current = await env.DB.prepare(`SELECT exp,exp_stream,exp_stream_key,last_exp_message_id,last_exp_chat_awarded_at_utc,last_exp_chat_stream_key FROM accounts WHERE login=?1 LIMIT 1`)
      .bind(login).first<any>();
    if (!current || String(current.last_exp_message_id ?? '') === messageId) return;
    const previousAward = String(current.last_exp_chat_awarded_at_utc ?? '');
    const previousStream = String(current.last_exp_chat_stream_key ?? '');
    const previousMs = Date.parse(previousAward);
    const first = previousStream !== streamKey;
    // Out-of-order work cannot move the durable cooldown backwards.
    if (Number.isFinite(previousMs) && (nowMs < previousMs || (!first && nowMs - previousMs < 60000))) return;
    const totalBefore = Math.max(0,Number(current.exp ?? 0) || 0);
    const streamKeyBefore = String(current.exp_stream_key ?? '');
    const storedStreamExp = Math.max(0,Number(current.exp_stream ?? 0) || 0);
    const streamBefore = streamKeyBefore === streamKey ? storedStreamExp : 0;
    const award = settings.per_message + (first ? settings.first_message_bonus : 0);
    if (award <= 0) return;
    if (!monthPrepared) {
      await ensureMonthlyLevelProgress(env);
      monthPrepared = true;
    }
    await env.DB.prepare(`INSERT OR IGNORE INTO vip_monthly_levels(month_key,login,base_exp,created_at_utc)
      VALUES(?1,?2,?3,?4)`).bind(monthKeyWarsaw(new Date(now)),login,totalBefore,now).run();
    const totalAfter = totalBefore + award;
    const streamAfter = streamBefore + award;
    const levelUp = tibiaLevelForExp(totalAfter) > tibiaLevelForExp(totalBefore);
    // Compare-and-swap all EXP state: two simultaneous messages cannot both
    // award XP, and a concurrent watchtime commit cannot be overwritten.
    const updated = await env.DB.prepare(`UPDATE accounts SET exp=?1,exp_stream=?2,exp_stream_key=?3,
      last_level_up_utc=CASE WHEN ?4=1 THEN ?5 ELSE last_level_up_utc END,
      last_exp_message_id=?6,last_write_utc=?5,last_exp_chat_awarded_at_utc=?5,last_exp_chat_stream_key=?3
      WHERE login=?7 AND last_exp_chat_awarded_at_utc=?8 AND last_exp_chat_stream_key=?9
        AND exp=?10 AND exp_stream=?11 AND exp_stream_key=?12 AND last_exp_message_id=?13
        AND (?8='' OR julianday(?8) IS NULL OR
          (julianday(?5)>=julianday(?8) AND
           (?9<>?3 OR ROUND((julianday(?5)-julianday(?8))*86400000)>=60000)))
        AND EXISTS(SELECT 1 FROM meta WHERE key='stream_live' AND value='1')
        AND EXISTS(SELECT 1 FROM meta WHERE key='stream_started_at_utc' AND value=?3)`)
      .bind(totalAfter,streamAfter,streamKey,levelUp ? 1 : 0,now,messageId,login,previousAward,previousStream,
        totalBefore,storedStreamExp,streamKeyBefore,String(current.last_exp_message_id ?? '')).run();
    if (Number(updated.meta.changes)>0) return;
  }
  console.warn('EXP chat award skipped after repeated concurrent state change');
}

/* Lifetime public counts: the Twitch EventSub message ID is the dedupe key.
   This is independent of the optional verbose cloud_events history. */
async function recordViewerCommand(env:Env,event:TwitchChatEvent,cmd:string,raw?:any) {
  const login=norm(event.chatter_user_login),id=String(event.message_id||'').trim();
  if(!id||!login||knownBotLogin(login)||event.chatter_user_id===env.TWITCH_BOT_USER_ID||!/^![a-z0-9_]{1,60}$/i.test(cmd))return;
  if(raw===undefined)raw=await readCommandConfig(env);
  const settings=await loadCommandSettings(env,raw);
  const known=Object.values(settings).some(cfg=>cfg.enabled&&cfg.aliases.split(',').map(x=>x.trim().toLowerCase()).includes(cmd))
    || ['!join','!pokecancel','!pokedecline','!pokeslot','!dcverify'].includes(cmd);
  const custom=!known&&(await loadCustomCommands(env,raw)).some(x=>x.enabled&&x.aliases.split(',').map(v=>v.trim().toLowerCase()).includes(cmd));
  let external:string[]=[];
  if(!known&&!custom)try{const parsed=JSON.parse(await getMetaValue(env,'stats_command_aliases_json')||'[]');if(Array.isArray(parsed))external=parsed;}catch{}
  if(!known&&!custom&&!external.includes(cmd))return;
  await env.DB.prepare("INSERT OR IGNORE INTO stats_viewer_commands(message_id,login,recorded_at_utc) VALUES(?1,?2,?3)").bind(id,login,nowIso()).run();
}
async function recordViewerSubMonths(env:Env,login:string,userId:string,raw:unknown) {
  const value=Number(raw);
  if(!login||knownBotLogin(login)||!Number.isInteger(value)||value<1||value>1200)return;
  // Twitch badge info / resub cumulative_months, not badge artwork ID or guessed start date.
  await env.DB.prepare(`INSERT INTO stats_viewer_sub_months(login,twitch_user_id,months,observed_at_utc) VALUES(?1,?2,?3,?4)
    ON CONFLICT(login) DO UPDATE SET months=MAX(months,excluded.months),twitch_user_id=excluded.twitch_user_id,observed_at_utc=excluded.observed_at_utc
    WHERE excluded.months>=months`).bind(norm(login),userId,value,nowIso()).run();
}
async function recordViewerTimeout(env:Env,event:any,id:string) {
  if(!id||event?.is_permanent!==false||!event?.ends_at)return;
  const login=norm(String(event?.user_login||''));
  if(!login||knownBotLogin(login))return;
  await env.DB.prepare("INSERT OR IGNORE INTO stats_viewer_timeouts(message_id,login,recorded_at_utc) VALUES(?1,?2,?3)").bind(id,login,nowIso()).run();
  await setMeta(env,"stats_timeout_status","enabled");
}
async function countStatisticsChat(env: Env, event: TwitchChatEvent, login: string): Promise<boolean> {
  if (knownBotLogin(login) || event.chatter_user_id===env.TWITCH_BOT_USER_ID) return false;
  const id=String(event.message_id||'').trim();
  if (!id || !String(event.message?.text??"").trim()) return false;
  const inserted=await env.DB.prepare(`INSERT OR IGNORE INTO stats_chat_messages
    (message_id,twitch_user_id,login,display_name,sent_at_utc)
    VALUES(?1,?2,?3,?4,?5)`)
    .bind(id,String(event.chatter_user_id||''),login,String(event.chatter_user_name||login).slice(0,120),nowIso()).run();
  if(Number(inserted.meta.changes)>0){
    const info=event.badges?.find(x=>x.set_id==='subscriber'||x.set_id==='founder')?.info;
    if(info)try{await recordViewerSubMonths(env,login,String(event.chatter_user_id||''),info);}catch(e){console.warn("Subscriber statistics unavailable",safeRuntimeError(e));}
  }
  return Number(inserted.meta.changes)>0;
}

// Five distinct recorded messages over the lifetime of the viewer, not per stream.
async function viewerQualification(env:Env,loginRaw:string,userId=""):Promise<{qualified_at:string}|null>{
  const login=norm(loginRaw);
  if(!login||knownBotLogin(login)||userId===env.TWITCH_BOT_USER_ID||
    userId===env.TWITCH_BROADCASTER_ID)return null;
  return await env.DB.prepare("SELECT qualified_at FROM viewer_chat_qualification WHERE login=?1 AND messages>=5")
    .bind(login).first<{qualified_at:string}>();
}
// Bound parameters stay below the D1 100-parameter limit. An indexed lookup
// preserves the five-message threshold and qualification timestamp exactly.
async function qualificationBatch(env:Env, identities:{login:string;userId:string}[]):Promise<Map<string,{qualified_at:string}>>{
  const result=new Map<string,{qualified_at:string}>();
  const logins=[...new Set(identities.filter(x=>x.login&&!knownBotLogin(x.login)&&
    x.userId!==env.TWITCH_BOT_USER_ID&&x.userId!==env.TWITCH_BROADCASTER_ID).map(x=>norm(x.login)))];
  for(let offset=0;offset<logins.length;offset+=90){
    const chunk=logins.slice(offset,offset+90);
    const rows=await env.DB.prepare("SELECT login,qualified_at FROM viewer_chat_qualification WHERE messages>=5 AND login IN ("+chunk.map(()=>"?").join(",")+")")
      .bind(...chunk).all<{login:string;qualified_at:string}>();
    for(const row of rows.results??[])result.set(norm(row.login),{qualified_at:row.qualified_at});
  }
  return result;
}
function qualificationFromBatch(env:Env, batch:Map<string,{qualified_at:string}>,login:string,userId:string){
  return !login||knownBotLogin(login)||userId===env.TWITCH_BOT_USER_ID||userId===env.TWITCH_BROADCASTER_ID
    ? null : batch.get(login)??null;
}
async function qualifiedChatters(env:Env,viewers:any[]):Promise<any[]>{
  const batch=await qualificationBatch(env,viewers.map(v=>({login:norm(String(v?.user_login??"")),userId:String(v?.user_id??"")})));
  return viewers.filter(v=>qualificationFromBatch(env,batch,norm(String(v?.user_login??"")),String(v?.user_id??"")));
}

// History reuses existing transactions; no polling or per-viewer writes.
function accrualStreamStart(env: Env, startedAt: string) {
  return env.DB.prepare("INSERT OR IGNORE INTO accrual_streams(started_at_utc) SELECT strftime('%Y-%m-%dT%H:%M:%fZ',?1) WHERE strftime('%Y-%m-%dT%H:%M:%fZ',?1) IS NOT NULL").bind(startedAt);
}

function accrualStreamEnd(env: Env, endedAt: string) {
  return env.DB.prepare(`INSERT INTO accrual_streams(started_at_utc,ended_at_utc)
    SELECT strftime('%Y-%m-%dT%H:%M:%fZ',value),?1 FROM meta
    WHERE key='stream_started_at_utc' AND value<>'' AND strftime('%Y-%m-%dT%H:%M:%fZ',value) IS NOT NULL
    ON CONFLICT(started_at_utc) DO UPDATE SET ended_at_utc=COALESCE(accrual_streams.ended_at_utc,excluded.ended_at_utc)`).bind(endedAt);
}

async function apiAccrualHistory(req: Request, env: Env) {
  if (!await requireBroadcasterToken(req,env)) return json({error:"unauthorized"},401);
  const meta = await env.DB.prepare("SELECT key,value FROM meta WHERE key IN ('stream_live','stream_started_at_utc')").all<{key:string,value:string}>();
  const values = new Map((meta.results??[]).map(r=>[r.key,r.value] as [string,string]));
  const raw = values.get("stream_started_at_utc") || "";
  const liveKey = values.get("stream_live")==="1" && Number.isFinite(Date.parse(raw)) ? new Date(raw).toISOString() : "";
  const key = new URL(req.url).searchParams.get("stream") || "";
  if (!key) {
    const rows = await env.DB.prepare("SELECT started_at_utc,ended_at_utc FROM accrual_streams ORDER BY started_at_utc DESC LIMIT 60").all<any>();
    const sessions = (rows.results??[]).map(r=>({started_at_utc:String(r.started_at_utc),ended_at_utc:r.ended_at_utc??null,live:String(r.started_at_utc)===liveKey}));
    if (liveKey && !sessions.some(r=>r.started_at_utc===liveKey))
      sessions.unshift({started_at_utc:liveKey,ended_at_utc:null,live:true});
    return json({ok:true,sessions});
  }
  if (!Number.isFinite(Date.parse(key)) || new Date(key).toISOString()!==key) return json({error:"invalid stream"},400);
  const row = await env.DB.prepare("SELECT ended_at_utc FROM accrual_streams WHERE started_at_utc=?1").bind(key).first<{ended_at_utc:string|null}>();
  const live = key===liveKey;
  if (!live && !row?.ended_at_utc) return json({error:"Stream end unavailable; no estimated totals are shown."},404);
  const until = live ? nowIso() : row!.ended_at_utc!;
  const totals = await env.DB.prepare(`SELECT LOWER(login) AS login,
    MAX(display_name) AS display_name,
    SUM(CASE WHEN reason='presence accrual' THEN delta ELSE 0 END) AS watch_points,
    SUM(CASE WHEN reason='chat message' THEN delta ELSE 0 END) AS chat_points,
    SUM(delta) AS total_points
    FROM transactions
    WHERE created_at_utc>=?1 AND created_at_utc<=?2 AND delta>0 AND login<>''
      AND ((reason='presence accrual' AND source='cloud-cron') OR (reason='chat message' AND source='eventsub'))
    GROUP BY LOWER(login) ORDER BY total_points DESC,login`).bind(key,until).all<any>();
  return json({ok:true,live,rows:totals.results??[]});
}

async function handleChatMessage(env: Env, event: TwitchChatEvent) {
  const login = norm(event.chatter_user_login);
  if (!login || event.chatter_user_id === env.TWITCH_BOT_USER_ID) return;
  const text = String(event.message?.text ?? "").trim();
  if (/^!dcverify(?:\s|$)/i.test(text)) {
    try { await recordViewerCommand(env,event,'!dcverify'); } catch {}
    try {
      const result = await verifyOnboardingChat(env,login,event.chatter_user_id,text);
      if (result) await sendChat(env,result,event.message_id);
    } catch { await sendChat(env,"Nie udało się potwierdzić Discorda. Spróbuj ponownie.",event.message_id); }
    return;
  }
  // Commands must not be lost if an unrelated first-message side effect (account,
  // EXP initialization, chat history or timer bookkeeping) fails after stream start.
  // Under normal conditions the original message/points flow is unchanged.
  try {
    if (!knownBotLogin(login)) {
      // No raw chat history. Keep only the deduplicated message counter below.
      if (text.startsWith("!")) {
        const token = text.split(/\s+/)[0].toLowerCase();
        await logCloudEvent(env, "COMMAND", login, event.chatter_user_name || login, token);
      }
    }
    if (!knownBotLogin(login) && await cloudFlag(env, "cloud_timers_enabled", true))
      await env.DB.prepare("UPDATE cloud_timers SET chat_count=chat_count+1 WHERE enabled=1").run();
    // The fifth distinct message itself unlocks automatic earnings.
    const newMessage=await countStatisticsChat(env,event,login);
    const isAccrualBroadcaster = event.chatter_user_id === env.TWITCH_BROADCASTER_ID;
    if(newMessage && (isAccrualBroadcaster || await viewerQualification(env,login,event.chatter_user_id))){
      await ensureAccount(env, event.chatter_user_id, login, event.chatter_user_name);
      if (!isAccrualBroadcaster) await awardExpForChat(env, event, login);
      const pointsBlacklist = await loadPointsBlacklist(env);
      const chatPoints = (await loadPointsRates(env)).chat_message;
      if ((isAccrualBroadcaster || !pointsBlacklist.has(login)) && chatPoints > 0)
        await addPoints(env, event.chatter_user_id, login, event.chatter_user_name, chatPoints, "chat message", "eventsub");
    }
  } catch (e) {
    console.warn("YURA chat side effect failed (command handler will still run)", String(e));
  }
  try {
    await handleCommand(env, event);
  } catch (e) {
    console.error("YURA cloud command failed", text.split(/\s+/)[0], String(e));
    throw e;
  }
}

async function getLiveStreamState(env: Env): Promise<{ live:boolean; startedAt:string; login:string; displayName:string }> {
  // A user token is valid for Get Streams; using the bot OAuth token here keeps
  // presence/watchtime sampling alive even if app-token creation is unavailable.
  const res = await twitchApi(env, `https://api.twitch.tv/helix/streams?user_id=${encodeURIComponent(env.TWITCH_BROADCASTER_ID)}`, {}, "bot");
  if (!res.ok) throw new Error(`Get Streams ${res.status}: ${await res.text()}`);
  const data:any = await res.json();
  const stream = Array.isArray(data.data) && data.data.length ? data.data[0] : null;
  return {
    live: !!stream,
    startedAt: stream?.started_at ? String(stream.started_at) : "",
    login: norm(String(stream?.user_login ?? "")),
    displayName: String(stream?.user_name ?? stream?.user_login ?? "")
  };
}

function emptyPendingPresence(lastSampleUtc = ""): PendingPresenceState {
  return { last_sample_utc: lastSampleUtc, present_count: 0, users: {} };
}

async function loadPendingPresence(env: Env): Promise<PendingPresenceState> {
  const raw = await getMetaValue(env, "presence_pending_json");
  try {
    const parsed:any = raw ? JSON.parse(raw) : null;
    if (parsed && typeof parsed === "object") {
      const users = parsed.users && typeof parsed.users === "object" ? parsed.users : {};
      return {
        last_sample_utc: String(parsed.last_sample_utc ?? ""),
        present_count: Math.max(0, Number(parsed.present_count ?? 0) || 0),
        users
      };
    }
  } catch {}
  // First run after upgrading: reuse the previous per-minute sample as the baseline.
  return emptyPendingPresence(await getMetaValue(env, "last_presence_sample_utc"));
}

function addOfflineTail(pending: PendingPresenceState, now: Date) {
  const previousMs = pending.last_sample_utc ? Date.parse(pending.last_sample_utc) : 0;
  let elapsed = previousMs > 0 ? Math.floor((now.getTime() - previousMs) / 1000) : 0;
  if (elapsed <= 0 || elapsed > PRESENCE_SAMPLE_MAX_GAP_SECONDS) return;

  // Only viewers seen in the latest minute receive the final partial minute.
  for (const user of Object.values(pending.users)) {
    if (user.last_seen_utc === pending.last_sample_utc)
      user.seconds = Math.max(0, Math.trunc(Number(user.seconds) || 0)) + elapsed;
  }
}

async function flushPendingPresence(env: Env, pending: PendingPresenceState, flushAt: string) {
  const analyticsWatch:{login:string,seconds:number}[]=[];
  let totalAward = 0;
  let totalWatch = 0;
  const rates = await loadPointsRates(env);
  // Only request subscription/role information when it affects configured rewards.
  const needsTiers=[rates.tier1_per_10m,rates.tier2_per_10m,rates.tier3_per_10m].some(x=>x!==rates.base_per_10m);
  const tierById=new Map<string,string>();
  const tierByLogin=new Map<string,string>();
  if(needsTiers && Object.keys(pending.users).length){
    try {
      const snapshot=await listCloudSubscribers(env);
      for(const row of snapshot.rows){
        if(row.user_id)tierById.set(row.user_id,row.tier);
        if(row.login)tierByLogin.set(norm(row.login),row.tier);
      }
    } catch(e){console.warn("Points subscription lookup unavailable; using base rate",String(e));}
  }
  const roles=(rates.vip_bonus_per_10m>0 || rates.mod_bonus_per_10m>0) && Object.keys(pending.users).length
    ? await loadChannelRoles(env) : null;
  const pointsBlacklist = await loadPointsBlacklist(env);
  const expBlacklist = await loadExpBlacklist(env);
  let expWatchtimeRate = 0;
  try {
    const settingsRaw = await getMetaValue(env,'exp_settings_json');
    const settings = settingsRaw ? JSON.parse(settingsRaw) : {};
    expWatchtimeRate = Math.max(0,Math.min(1000000,Math.trunc(Number(settings?.watchtime_per_10m ?? 0) || 0)));
  } catch {}
  const shouldAwardWatchtimeExp = expWatchtimeRate > 0;
  // Baselines must be captured before any watchtime XP changes this month's totals.
  if (shouldAwardWatchtimeExp) await ensureMonthlyLevelProgress(env);
  const streamKey = await getMetaValue(env,'stream_started_at_utc');
  const monthKey = monthKeyWarsaw();

  const qualificationRows=await qualificationBatch(env,Object.entries(pending.users).map(([login,user])=>({login:norm(login),userId:user.user_id})));
  for (const [loginRaw, user] of Object.entries(pending.users)) {
    const login = norm(loginRaw);
    let seconds = Math.max(0, Math.trunc(Number(user.seconds) || 0));
    if (!login || seconds <= 0) continue;
    const isAccrualBroadcaster = user.user_id === env.TWITCH_BROADCASTER_ID;
    const qualification=qualificationFromBatch(env,qualificationRows,login,user.user_id);
    if(!isAccrualBroadcaster && !qualification)continue;
    const since=Date.parse(qualification?.qualified_at ?? "");
    if(Number.isFinite(since)){
      const until=Date.parse(user.last_seen_utc||flushAt);
      seconds=Math.min(seconds,Math.max(0,Math.floor((until-since)/1000)));
    }
    if(seconds<=0)continue;

    const state = await env.DB.prepare("SELECT presence_remainder,watch_seconds,exp,exp_stream,exp_stream_key FROM accounts WHERE login=?1")
      .bind(login).first<any>();
    const remainder = Number(state?.presence_remainder ?? 0);
    const tier=tierById.get(user.user_id)||tierByLogin.get(login);
    let rate=tier==="3000"?rates.tier3_per_10m:tier==="2000"?rates.tier2_per_10m:tier==="1000"?rates.tier1_per_10m:rates.base_per_10m;
    if(roles?.vips.has("id:"+user.user_id)||roles?.vips.has("login:"+login))rate+=rates.vip_bonus_per_10m;
    if(roles?.moderators.has("id:"+user.user_id)||roles?.moderators.has("login:"+login))rate+=rates.mod_bonus_per_10m;
    // The channel owner receives the configured Tier 3 rate, without additional role bonuses.
    const effectiveRate = isAccrualBroadcaster ? rates.tier3_per_10m : pointsBlacklist.has(login) ? 0 : rate;
    const scaled = remainder + seconds * effectiveRate;
    const award = Math.floor(scaled / 600);
    const nextRemainder = scaled % 600;
    const seenAt = user.last_seen_utc || flushAt;
    const watchBefore = Math.max(0,Math.trunc(Number(state?.watch_seconds ?? 0) || 0));
    const excludeExp = expBlacklist.has(login) || knownBotLogin(login) ||
      String(user.user_id || '') === String(env.TWITCH_BROADCASTER_ID || '') ||
      String(user.user_id || '') === String(env.TWITCH_BOT_USER_ID || '');
    // No per-user migration is needed: the difference of cumulative floors pays
    // only for this new window (never backfills old watchtime from prior months).
    const expToAdd = shouldAwardWatchtimeExp && !excludeExp
      ? Math.max(0,Math.floor((watchBefore + seconds) * expWatchtimeRate / 600) -
          Math.floor(watchBefore * expWatchtimeRate / 600)) : 0;
    const oldExp = Math.max(0,Number(state?.exp ?? 0) || 0);
    const nextExp = oldExp + expToAdd;
    const levelUp = expToAdd > 0 && tibiaLevelForExp(nextExp) > tibiaLevelForExp(oldExp);
    totalAward += Math.max(0, award);
    totalWatch += seconds;

    if (!state) {
      await env.DB.batch([
        env.DB.prepare(`INSERT INTO accounts(login,twitch_user_id,display_name,points,watch_seconds,last_seen_utc,presence_remainder,created_at_utc,last_write_utc,exp,exp_stream,exp_stream_key,last_level_up_utc)
          VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?8,?9,?9,?10,?11)`)
          .bind(login, user.user_id || "", user.display_name || login, award, seconds, seenAt, nextRemainder, flushAt, expToAdd, streamKey || '', levelUp ? flushAt : ''),
        ...(expToAdd > 0 ? [env.DB.prepare(`INSERT OR IGNORE INTO vip_monthly_levels(month_key,login,base_exp,created_at_utc) VALUES(?1,?2,0,?3)`)
          .bind(monthKey,login,flushAt)] : []),
        ...(award !== 0 ? [env.DB.prepare(`INSERT INTO transactions(twitch_user_id,login,display_name,delta,balance_after,reason,source,created_at_utc)
          SELECT twitch_user_id,login,display_name,?1,points,'presence accrual','cloud-cron',?2 FROM accounts WHERE login=?3`)
          .bind(award, flushAt, login)] : [])
      ]);
    } else {
      await env.DB.batch([
        ...(expToAdd > 0 ? [env.DB.prepare(`INSERT OR IGNORE INTO vip_monthly_levels(month_key,login,base_exp,created_at_utc)
          VALUES(?1,?2,?3,?4)`).bind(monthKey,login,oldExp,flushAt)] : []),
        env.DB.prepare(`UPDATE accounts SET
            twitch_user_id=CASE WHEN ?1<>'' THEN ?1 ELSE twitch_user_id END,
            display_name=?2,
            watch_seconds=watch_seconds+?3,
            points=points+?4,
            last_seen_utc=?5,
            presence_remainder=?6,
            last_write_utc=?7,
            exp=exp+?9,
            exp_stream=CASE WHEN ?9<=0 THEN exp_stream WHEN ?10<>'' AND exp_stream_key<>?10 THEN ?9 ELSE exp_stream+?9 END,
            exp_stream_key=CASE WHEN ?9>0 AND ?10<>'' THEN ?10 ELSE exp_stream_key END,
            last_level_up_utc=CASE WHEN ?11=1 THEN ?7 ELSE last_level_up_utc END
          WHERE login=?8`)
          .bind(user.user_id || "", user.display_name || login, seconds, award, seenAt, nextRemainder, flushAt, login, expToAdd, streamKey || '', levelUp ? 1 : 0),
        ...(award !== 0 ? [env.DB.prepare(`INSERT INTO transactions(twitch_user_id,login,display_name,delta,balance_after,reason,source,created_at_utc)
          SELECT twitch_user_id,login,display_name,?1,points,'presence accrual','cloud-cron',?2 FROM accounts WHERE login=?3`)
          .bind(award, flushAt, login)] : [])
      ]);
    }
    if(!isAccrualBroadcaster && !knownBotLogin(login)) analyticsWatch.push({login,seconds});
  }

  if(analyticsWatch.length){
    try{
      await env.DB.prepare(`INSERT INTO viewer_analytics_daily_watch(day,login,seconds)
        SELECT ?1,json_extract(value,'$.login'),json_extract(value,'$.seconds') FROM json_each(?2) WHERE TRUE
        ON CONFLICT(day,login) DO UPDATE SET seconds=seconds+excluded.seconds`).bind(flushAt.slice(0,10),JSON.stringify(analyticsWatch)).run();
    }catch(e){console.warn("Viewer analytics watch history unavailable",safeRuntimeError(e));}
  }
  pending.users = {};
  await env.DB.batch([
    env.DB.prepare("INSERT INTO meta(key,value) VALUES('presence_pending_json',?1) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
      .bind(JSON.stringify(pending)),
    env.DB.prepare("INSERT INTO meta(key,value) VALUES('last_presence_sample_utc',?1) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
      .bind(pending.last_sample_utc || flushAt),
    env.DB.prepare("INSERT INTO meta(key,value) VALUES('presence_count',?1) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
      .bind(String(pending.present_count)),
    env.DB.prepare("INSERT INTO meta(key,value) VALUES('last_points_awarded',?1) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
      .bind(String(totalAward)),
    env.DB.prepare("INSERT INTO meta(key,value) VALUES('last_watch_added_seconds',?1) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
      .bind(String(totalWatch))
  ]);
}

async function flushPresenceOnStreamEnd(env: Env) {
  const pending = await loadPendingPresence(env);
  if (!Object.keys(pending.users).length) return;
  const now = new Date();
  addOfflineTail(pending, now);
  pending.last_sample_utc = now.toISOString();
  pending.present_count = 0;
  await flushPendingPresence(env, pending, now.toISOString());
}

async function samplePresence(env: Env, flushAccounts: boolean) {
  const now = new Date();
  const nowText = now.toISOString();
  const pending = await loadPendingPresence(env);
  const previousMs = pending.last_sample_utc ? Date.parse(pending.last_sample_utc) : 0;
  let elapsed = previousMs > 0 ? Math.floor((now.getTime() - previousMs) / 1000) : 0;
  if (elapsed < 0 || elapsed > PRESENCE_SAMPLE_MAX_GAP_SECONDS) elapsed = 0;

  const streamState = await getLiveStreamState(env);
  if (!streamState.live) {
    const wasLive = (await getMetaValue(env, "stream_live")) === "1";
    if (wasLive || Object.keys(pending.users).length) {
      addOfflineTail(pending, now);
      pending.last_sample_utc = nowText;
      pending.present_count = 0;
      await flushPendingPresence(env, pending, nowText);
    }
    if (wasLive) {
      await env.DB.batch([
        accrualStreamEnd(env,nowIso()),
        env.DB.prepare("INSERT INTO meta(key,value) VALUES('stream_live','0') ON CONFLICT(key) DO UPDATE SET value='0'"),
        env.DB.prepare("INSERT INTO meta(key,value) VALUES('stream_started_at_utc','') ON CONFLICT(key) DO UPDATE SET value=''"),
        env.DB.prepare("INSERT INTO meta(key,value) VALUES('presence_count','0') ON CONFLICT(key) DO UPDATE SET value='0'")
      ]);
    }
    return;
  }

  if ((await getMetaValue(env, "stream_live")) !== "1") await setMeta(env, "stream_live", "1");
  if (streamState.startedAt && (await getMetaValue(env, "stream_started_at_utc")) !== streamState.startedAt) {
    await env.DB.batch([
      env.DB.prepare("INSERT INTO meta(key,value) VALUES('stream_started_at_utc',?1) ON CONFLICT(key) DO UPDATE SET value=excluded.value").bind(streamState.startedAt),
      accrualStreamStart(env,streamState.startedAt)
    ]);
  }

  const url = `https://api.twitch.tv/helix/chat/chatters?broadcaster_id=${encodeURIComponent(env.TWITCH_BROADCASTER_ID)}&moderator_id=${encodeURIComponent(env.TWITCH_BOT_USER_ID)}&first=1000`;
  const res = await twitchApi(env, url, {}, "bot");
  if (!res.ok) throw new Error(`Get Chatters ${res.status}: ${await res.text()}`);
  const data:any = await res.json();
  const viewers:any[] = Array.isArray(data.data) ? data.data : [];
  // The broadcaster is present whenever Twitch confirms their stream is LIVE.
  // Reuse Get Streams data; no extra Twitch API call.
  if (streamState.login && env.TWITCH_BROADCASTER_ID &&
      !viewers.some(v=>String(v.user_id)===env.TWITCH_BROADCASTER_ID))
    viewers.push({user_id:env.TWITCH_BROADCASTER_ID,user_login:streamState.login,user_name:streamState.displayName||streamState.login});
  // Record actual chat-presence samples independently of accrual qualification.
  // Never extrapolate past or missed samples. First/last sample and gaps mark coverage.
  if(streamState.startedAt && !data?.pagination?.cursor) {
    try {
      const key=new Date(streamState.startedAt).toISOString();
      const names=[...new Set(viewers.filter(v=>String(v.user_id)!==env.TWITCH_BROADCASTER_ID && String(v.user_id)!==env.TWITCH_BOT_USER_ID)
        .map(v=>norm(String(v.user_login||''))).filter(x=>x&&!knownBotLogin(x)))];
      await env.DB.batch([
        env.DB.prepare(`INSERT INTO viewer_analytics_streams(started_at_utc,first_sample_utc,last_sample_utc,max_gap_seconds)
          VALUES(?1,?2,?2,0) ON CONFLICT(started_at_utc) DO UPDATE SET
          max_gap_seconds=MAX(max_gap_seconds,CAST((julianday(excluded.last_sample_utc)-julianday(last_sample_utc))*86400 AS INTEGER)),
          last_sample_utc=MAX(last_sample_utc,excluded.last_sample_utc)`).bind(key,nowText),
        env.DB.prepare(`INSERT INTO viewer_analytics_attendance(started_at_utc,login,last_seen_utc)
          SELECT ?1,value,?2 FROM json_each(?3) WHERE TRUE
          ON CONFLICT(started_at_utc,login) DO UPDATE SET last_seen_utc=excluded.last_seen_utc`).bind(key,nowText,JSON.stringify(names))
      ]);
    }catch(e){console.warn("Viewer analytics sampling unavailable",safeRuntimeError(e));}
  }
  let presentCount = 0;
  const qualificationRows=await qualificationBatch(env,viewers.map(v=>({login:norm(v.user_login??""),userId:String(v.user_id??"")})));

  for (const v of viewers) {
    const login = norm(v.user_login ?? "");
    if (!login || v.user_id === env.TWITCH_BOT_USER_ID) continue;
    const isAccrualBroadcaster = String(v.user_id??"") === env.TWITCH_BROADCASTER_ID;
    const qualification=qualificationFromBatch(env,qualificationRows,login,String(v.user_id??""));
    if(!isAccrualBroadcaster && !qualification){delete pending.users[login];continue;}
    presentCount++;
    const current = pending.users[login] ?? {
      user_id: String(v.user_id ?? ""),
      display_name: String(v.user_name ?? login),
      seconds: 0,
      last_seen_utc: nowText
    };
    current.user_id = String(v.user_id ?? current.user_id ?? "");
    current.display_name = String(v.user_name ?? current.display_name ?? login);
    const qualifiedAt=Date.parse(qualification?.qualified_at ?? "");
    const streamStart=Date.parse(streamState.startedAt);
    const windowElapsed=Number.isFinite(streamStart) ? Math.min(elapsed,Math.max(0,Math.floor((now.getTime()-streamStart)/1000))) : elapsed;
    const allowedElapsed=Number.isFinite(qualifiedAt)
      ? Math.min(windowElapsed,Math.max(0,Math.floor((now.getTime()-qualifiedAt)/1000))) : windowElapsed;
    if (allowedElapsed > 0) current.seconds = Math.max(0, Math.trunc(Number(current.seconds) || 0)) + allowedElapsed;
    current.last_seen_utc = nowText;
    pending.users[login] = current;
  }

  pending.last_sample_utc = nowText;
  pending.present_count = presentCount;

  if (flushAccounts) {
    await flushPendingPresence(env, pending, nowText);
  } else {
    // One compact D1 row per minute keeps minute-level presence accuracy while
    // account/watchtime/transaction writes are batched every 10 minutes.
    await setMeta(env, "presence_pending_json", JSON.stringify(pending));
  }
}


type DiscordMemberSnapshot = {
  user_id: string;
  username: string;
  display_name: string;
  is_bot: number;
};

type DiscordMemberCheckResult = {
  ok: boolean;
  baseline_created: boolean;
  current_count: number;
  previous_count: number;
  joined: DiscordMemberSnapshot[];
  left: DiscordMemberSnapshot[];
  checked_at_utc: string;
};

async function getMetaValue(env: Env, key: string) {
  const row = await env.DB.prepare("SELECT value FROM meta WHERE key=?1").bind(key).first<{value:string}>();
  return String(row?.value ?? "");
}

async function discordRequest(env: Env, path: string, init: RequestInit = {}) {
  const token = String(env.DISCORD_BOT_TOKEN ?? "").trim();
  if (!token) throw new Error("DISCORD_BOT_TOKEN is missing in Worker secrets.");
  const headers = new Headers(init.headers || {});
  headers.set("Authorization", `Bot ${token}`);
  headers.set("User-Agent", "YURA-Cloud/3.2.8");
  headers.set("Accept", "application/json");
  if (init.body) headers.set("Content-Type", "application/json");
  return fetch(`https://discord.com/api/v10/${path.replace(/^\/+/, "")}`, { ...init, headers });
}

async function getDiscordGuildMembers(env: Env, guildId: string): Promise<DiscordMemberSnapshot[]> {
  const result: DiscordMemberSnapshot[] = [];
  let after = "";
  for (let page = 0; page < 100; page++) {
    const query = new URLSearchParams({ limit: "1000" });
    if (after) query.set("after", after);
    const res = await discordRequest(env, `guilds/${encodeURIComponent(guildId)}/members?${query.toString()}`);
    if (!res.ok) throw new Error(`Discord members ${res.status}: ${(await res.text()).slice(0,500)}`);
    const rows:any = await res.json();
    if (!Array.isArray(rows)) break;
    for (const member of rows) {
      const user = member?.user ?? {};
      const id = String(user?.id ?? "").trim();
      if (!id) continue;
      result.push({
        user_id: id,
        username: String(user?.username ?? "").trim(),
        display_name: String(member?.nick ?? user?.global_name ?? user?.username ?? id).trim(),
        is_bot: user?.bot === true ? 1 : 0
      });
      after = id;
    }
    if (rows.length < 1000) break;
  }
  return result;
}

async function sendDiscordLeaveMessage(env: Env, channelId: string, text: string) {
  const res = await discordRequest(env, `channels/${encodeURIComponent(channelId)}/messages`, {
    method: "POST",
    body: JSON.stringify({ content: text.slice(0,2000), allowed_mentions: { parse: [] } })
  });
  if (!res.ok) throw new Error(`Discord send ${res.status}: ${(await res.text()).slice(0,500)}`);
}

async function checkDiscordMembers(env: Env, options?: { manual?: boolean; notifyLeaves?: boolean }): Promise<DiscordMemberCheckResult> {
  const manual = options?.manual === true;
  const notifyLeaves = options?.notifyLeaves === true;
  const enabled = (await getMetaValue(env, "discord_leave_enabled")) === "1";
  const guildId = (await getMetaValue(env, "discord_leave_guild_id")).trim();
  const channelId = (await getMetaValue(env, "discord_leave_channel_id")).trim();
  const template = (await getMetaValue(env, "discord_leave_message")).trim() || "{user} ewakuował się z servera.";
  const checkedAt = nowIso();

  if (!manual && !enabled) {
    await setMeta(env, "discord_leave_status", "disabled");
    return { ok:true, baseline_created:false, current_count:0, previous_count:0, joined:[], left:[], checked_at_utc:checkedAt };
  }
  if (!env.DISCORD_BOT_TOKEN || !guildId || (notifyLeaves && !channelId)) {
    await env.DB.batch([
      env.DB.prepare("INSERT INTO meta(key,value) VALUES('discord_leave_status','waiting-config') ON CONFLICT(key) DO UPDATE SET value='waiting-config'"),
      env.DB.prepare("INSERT INTO meta(key,value) VALUES('discord_leave_last_check_utc',?1) ON CONFLICT(key) DO UPDATE SET value=excluded.value").bind(checkedAt)
    ]);
    throw new Error(!guildId ? "Discord guild is not configured." : !env.DISCORD_BOT_TOKEN ? "DISCORD_BOT_TOKEN is missing in Worker secrets." : "Discord report channel is not configured.");
  }

  try {
    const members = await getDiscordGuildMembers(env, guildId);
    const current = new Map(members.map(x => [x.user_id, x]));
    const oldRows = await env.DB.prepare("SELECT user_id,username,display_name,is_bot FROM discord_member_snapshot").all<DiscordMemberSnapshot>();
    const old = oldRows.results ?? [];
    const oldMap = new Map(old.map(x => [x.user_id, x]));
    const ready = (await getMetaValue(env, "discord_leave_snapshot_ready")) === "1";
    const left = ready ? old.filter(previous => !current.has(previous.user_id) && Number(previous.is_bot) !== 1) : [];
    const joined = ready ? members.filter(member => !oldMap.has(member.user_id) && Number(member.is_bot) !== 1) : [];

    // Never turn a malformed/partial Discord response into a wall of false leave messages.
    if (ready && old.length >= 5 && left.length > Math.max(5, Math.ceil(old.length * 0.5)))
      throw new Error(`Discord snapshot safety stop: ${left.length}/${old.length} members disappeared in one poll.`);

    if (ready && notifyLeaves) {
      for (const previous of left) {
        const who = (previous.display_name || previous.username || previous.user_id).trim();
        const message = template.replace(/\{user\}/gi, who).trim();
        if (message) {
          await sendDiscordLeaveMessage(env, channelId, message);
          await setMeta(env, "discord_leave_last_user", who);
          await logCloudEvent(env, "DISCORD_LEAVE", previous.username || who, who, message);
        }
      }
    }

    const statements = [
      env.DB.prepare("DELETE FROM discord_member_snapshot"),
      ...members.map(m => env.DB.prepare(
        "INSERT INTO discord_member_snapshot(user_id,username,display_name,is_bot,last_seen_utc) VALUES(?1,?2,?3,?4,?5)"
      ).bind(m.user_id, m.username, m.display_name, m.is_bot, checkedAt)),
      env.DB.prepare("INSERT INTO meta(key,value) VALUES('discord_leave_snapshot_ready','1') ON CONFLICT(key) DO UPDATE SET value='1'"),
      env.DB.prepare("INSERT INTO meta(key,value) VALUES('discord_leave_status','ready') ON CONFLICT(key) DO UPDATE SET value='ready'"),
      env.DB.prepare("INSERT INTO meta(key,value) VALUES('discord_leave_last_check_utc',?1) ON CONFLICT(key) DO UPDATE SET value=excluded.value").bind(checkedAt),
      env.DB.prepare("INSERT INTO meta(key,value) VALUES('discord_leave_last_error','') ON CONFLICT(key) DO UPDATE SET value=''"),
      env.DB.prepare("INSERT INTO meta(key,value) VALUES('discord_member_last_joined',?1) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
        .bind(joined.map(x => x.display_name || x.username || x.user_id).join(", ").slice(0,1000)),
      env.DB.prepare("INSERT INTO meta(key,value) VALUES('discord_member_last_left',?1) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
        .bind(left.map(x => x.display_name || x.username || x.user_id).join(", ").slice(0,1000))
    ];
    await env.DB.batch(statements);

    return {
      ok: true,
      baseline_created: !ready,
      current_count: members.filter(x => Number(x.is_bot) !== 1).length,
      previous_count: ready ? old.filter(x => Number(x.is_bot) !== 1).length : 0,
      joined,
      left,
      checked_at_utc: checkedAt
    };
  } catch (e:any) {
    await env.DB.batch([
      env.DB.prepare("INSERT INTO meta(key,value) VALUES('discord_leave_status','error') ON CONFLICT(key) DO UPDATE SET value='error'"),
      env.DB.prepare("INSERT INTO meta(key,value) VALUES('discord_leave_last_check_utc',?1) ON CONFLICT(key) DO UPDATE SET value=excluded.value").bind(checkedAt),
      env.DB.prepare("INSERT INTO meta(key,value) VALUES('discord_leave_last_error',?1) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
        .bind(String(e?.message ?? e).slice(0,1000))
    ]);
    throw e;
  }
}

async function pollDiscordMemberLeaves(env: Env) {
  try {
    await checkDiscordMembers(env, { manual:false, notifyLeaves:true });
  } catch {
    // Error state is persisted by checkDiscordMembers; scheduled cron should keep running.
  }
}

async function handleDiscordMemberCheck(req: Request, env: Env) {
  if (!await requireBroadcasterToken(req, env)) return json({error:"unauthorized"},401);
  try {
    return json(await checkDiscordMembers(env, { manual:true, notifyLeaves:false }));
  } catch (e:any) {
    return json({ ok:false, error:String(e?.message ?? e), checked_at_utc:nowIso() }, 502);
  }
}


type CloudFollowerSnapshot = {
  user_id: string;
  login: string;
  display_name: string;
  followed_at: string;
};

type CloudSubscriberSnapshot = {
  user_id: string;
  login: string;
  display_name: string;
  tier: string;
};

async function listCloudFollowers(env: Env): Promise<{ total: number; rows: CloudFollowerSnapshot[] }> {
  const rows: CloudFollowerSnapshot[] = [];
  let cursor = "";
  let total = 0;

  for (let page = 0; page < 200; page++) {
    const qs = new URLSearchParams({
      broadcaster_id: env.TWITCH_BROADCASTER_ID,
      first: "100"
    });
    if (cursor) qs.set("after", cursor);
    const res = await twitchApi(env, `https://api.twitch.tv/helix/channels/followers?${qs.toString()}`, {}, "broadcaster");
    const text = await res.text();
    if (!res.ok) throw new Error(`Twitch followers ${res.status}: ${text.slice(0,500)}`);
    const body:any = text ? JSON.parse(text) : {};
    if (page === 0) total = Math.max(0, Number(body?.total ?? 0) || 0);
    const data = Array.isArray(body?.data) ? body.data : [];
    // Twitch can return only the public follower total without the private
    // user list when moderator:read:followers is missing. Never overwrite a
    // valid snapshot or generate fake unfollows from this partial response.
    if(page === 0 && total > 0 && data.length === 0)
      throw new Error("Twitch followers user list unavailable: moderator:read:followers scope missing or denied.");
    for (const x of data) {
      const id = String(x?.user_id ?? "").trim();
      const login = String(x?.user_login ?? "").trim();
      if (!id && !login) continue;
      rows.push({
        user_id: id,
        login,
        display_name: String(x?.user_name ?? login ?? id).trim(),
        followed_at: String(x?.followed_at ?? "").trim()
      });
    }
    cursor = String(body?.pagination?.cursor ?? "").trim();
    if (!cursor) break;
  }

  const dedup = new Map<string, CloudFollowerSnapshot>();
  for (const row of rows) dedup.set(row.user_id || row.login.toLowerCase(), row);
  return { total: total > 0 ? total : dedup.size, rows: [...dedup.values()] };
}

async function listCloudSubscribers(env: Env): Promise<{ total: number; rows: CloudSubscriberSnapshot[] }> {
  const rows: CloudSubscriberSnapshot[] = [];
  let cursor = "";
  let total = 0;

  for (let page = 0; page < 200; page++) {
    const qs = new URLSearchParams({
      broadcaster_id: env.TWITCH_BROADCASTER_ID,
      first: "100"
    });
    if (cursor) qs.set("after", cursor);
    const res = await twitchApi(env, `https://api.twitch.tv/helix/subscriptions?${qs.toString()}`, {}, "broadcaster");
    const text = await res.text();
    if (!res.ok) throw new Error(`Twitch subscriptions ${res.status}: ${text.slice(0,500)}`);
    const body:any = text ? JSON.parse(text) : {};
    if (page === 0) total = Math.max(0, Number(body?.total ?? 0) || 0);
    const data = Array.isArray(body?.data) ? body.data : [];
    for (const x of data) {
      const id = String(x?.user_id ?? "").trim();
      const login = String(x?.user_login ?? "").trim();
      if (!id && !login) continue;
      rows.push({
        user_id: id,
        login,
        display_name: String(x?.user_name ?? login ?? id).trim(),
        tier: String(x?.tier ?? "").trim()
      });
    }
    cursor = String(body?.pagination?.cursor ?? "").trim();
    if (!cursor) break;
  }

  const tierRank = (tier:string) => tier === "3000" ? 3 : tier === "2000" ? 2 : tier === "1000" ? 1 : 0;
  const dedup = new Map<string, CloudSubscriberSnapshot>();
  for (const row of rows) {
    // Broadcaster can appear in the subscriptions response in edge cases; YURA never counts
    // the streamer as an active subscriber in Stream Control / Stream Deck / cloud reports.
    if (row.user_id && row.user_id === env.TWITCH_BROADCASTER_ID) continue;
    const key = row.user_id || row.login.toLowerCase();
    const previous = dedup.get(key);
    if (!previous || tierRank(row.tier) > tierRank(previous.tier)) dedup.set(key, row);
  }
  return { total: dedup.size, rows: [...dedup.values()] };
}

function cloudSnapshotMap<T extends {user_id:string;login:string}>(rows: T[]) {
  return new Map(rows.map(x => [x.user_id || x.login.toLowerCase(), x]));
}

function cloudNames(rows: Array<{display_name:string;login:string}>, max = 20) {
  const names = rows.slice(0,max).map(x => x.display_name || x.login).filter(Boolean);
  const more = Math.max(0, rows.length - names.length);
  return names.join(", ") + (more > 0 ? ` +${more}` : "");
}

function tierLabel(tier: string) {
  return tier === "3000" ? "T3" : tier === "2000" ? "T2" : tier === "1000" ? "T1/Prime" : (tier || "?");
}

function communityTwitchReportError(error:unknown,requiredScope:string):string {
  const detail=String((error as any)?.message ?? error ?? "").toLowerCase();
  if (/401|invalid access token|invalid oauth token|token refresh|unauthorized/.test(detail))
    return "Autoryzacja Twitch jest nieważna — YURA Desktop → Settings → Connections → Twitch → CHECK AUTH / REAUTHORIZE.";
  if (/403|forbidden|scope|permission|not authorized/.test(detail))
    return "Brak uprawnienia "+requiredScope+" — YURA Desktop → Settings → Connections → Twitch → UPGRADE BROADCASTER AUTH.";
  if (/429|rate.limit|too many requests/.test(detail))
    return "Limit Twitch API — ponów odczyt później.";
  if (/safety stop/.test(detail))
    return "Podejrzana zmiana danych — poprzedni zapis został zachowany.";
  return "Błąd odczytu Twitch — sprawdź autoryzację w YURA Desktop.";
}

async function pollCloudCommunityChanges(env: Env) {
  const enabled = (await getMetaValue(env, "community_daily_enabled")) === "1";
  const followersEnabled = (await getMetaValue(env, "community_watch_followers_enabled")) !== "0";
  const subscribersEnabled = (await getMetaValue(env, "community_watch_subscribers_enabled")) !== "0";
  const channelId = (await getMetaValue(env, "community_watch_channel_id")).trim();
  const guildId = (await getMetaValue(env, "community_watch_guild_id")).trim();
  const lastRaw = await getMetaValue(env, "community_daily_last_report_utc");
  const last = lastRaw ? Date.parse(lastRaw) : 0;

  if (!enabled) {
    await setMeta(env, "community_watch_status", "disabled");
    return;
  }
  if (!channelId || !guildId || !env.DISCORD_BOT_TOKEN) {
    await setMeta(env, "community_watch_status", "waiting-config");
    return;
  }
  if (last && Date.now() - last < 24 * 3600_000)
    return;

  const checkedAt = nowIso();
  await setMeta(env, "community_watch_last_check_utc", checkedAt);

  const lines:string[] = ["📊 **Y.U.R.A. — raport dzienny**"];
  const errors:string[] = [];

  if (followersEnabled) {
    try {
      const current = await listCloudFollowers(env);
      const ready = (await getMetaValue(env, "community_followers_ready")) === "1";
      let previous: CloudFollowerSnapshot[] = [];
      try { previous = JSON.parse(await getMetaValue(env, "community_followers_snapshot_json") || "[]"); } catch { previous = []; }

      const prevMap = cloudSnapshotMap(previous);
      const curMap = cloudSnapshotMap(current.rows);
      const added = ready ? current.rows.filter(x => !prevMap.has(x.user_id || x.login.toLowerCase())) : [];
      const removed = ready ? previous.filter(x => !curMap.has(x.user_id || x.login.toLowerCase())) : [];

      if (ready && previous.length >= 10 && removed.length > Math.max(10, Math.ceil(previous.length * 0.5)))
        throw new Error(`Follower safety stop: ${removed.length}/${previous.length} disappeared in one check.`);

      for (const x of added) await logCloudEvent(env, "FOLLOW", x.login, x.display_name, "follow", 1);
      for (const x of removed) await logCloudEvent(env, "FOLLOW", x.login, x.display_name, "unfollow", -1);

      lines.push(`👁 **Followers:** \`${current.total}\`${ready ? ` • +${added.length} / -${removed.length}` : " • snapshot startowy"}`);
      if (added.length) lines.push(`↳ nowe: ${cloudNames(added, 15)}`);
      if (removed.length) lines.push(`↳ unfollow: ${cloudNames(removed, 15)}`);

      await env.DB.batch([
        env.DB.prepare("INSERT INTO meta(key,value) VALUES('community_followers_snapshot_json',?1) ON CONFLICT(key) DO UPDATE SET value=excluded.value").bind(JSON.stringify(current.rows)),
        env.DB.prepare("INSERT INTO meta(key,value) VALUES('community_followers_ready','1') ON CONFLICT(key) DO UPDATE SET value='1'"),
        env.DB.prepare("INSERT INTO meta(key,value) VALUES('community_followers_total',?1) ON CONFLICT(key) DO UPDATE SET value=excluded.value").bind(String(current.total))
      ]);
    } catch (e:any) {
      errors.push("followers: " + String(e?.message ?? e));
      lines.push("👁 **Followers:** `BŁĄD` • "+communityTwitchReportError(e,"moderator:read:followers"));
    }
  }

  if (subscribersEnabled) {
    try {
      const current = await listCloudSubscribers(env);
      const ready = (await getMetaValue(env, "community_subscribers_ready")) === "1";
      let previous: CloudSubscriberSnapshot[] = [];
      try { previous = JSON.parse(await getMetaValue(env, "community_subscribers_snapshot_json") || "[]"); } catch { previous = []; }
      previous = previous.filter(x => String(x?.user_id ?? "").trim() !== String(env.TWITCH_BROADCASTER_ID ?? "").trim());

      const prevMap = cloudSnapshotMap(previous);
      const curMap = cloudSnapshotMap(current.rows);
      const added = ready ? current.rows.filter(x => !prevMap.has(x.user_id || x.login.toLowerCase())) : [];
      const removed = ready ? previous.filter(x => !curMap.has(x.user_id || x.login.toLowerCase())) : [];
      const changed = ready ? current.rows
        .map(x => ({ current:x, previous:prevMap.get(x.user_id || x.login.toLowerCase()) }))
        .filter(x => x.previous && x.previous.tier !== x.current.tier) as Array<{current:CloudSubscriberSnapshot;previous:CloudSubscriberSnapshot}> : [];

      if (ready && previous.length >= 3 && current.rows.length === 0)
        throw new Error(`Subscriber safety stop: Twitch returned 0 while the previous snapshot had ${previous.length}.`);
      if (ready && previous.length >= 5 && removed.length > Math.max(5, Math.ceil(previous.length * 0.6)))
        throw new Error(`Subscriber safety stop: ${removed.length}/${previous.length} disappeared in one check.`);

      const t1 = current.rows.filter(x => x.tier === "1000").length;
      const t2 = current.rows.filter(x => x.tier === "2000").length;
      const t3 = current.rows.filter(x => x.tier === "3000").length;

      for (const x of added) await logCloudEvent(env, "SUBS", x.login, x.display_name, `sub ${tierLabel(x.tier)}`, 1);
      for (const x of removed) await logCloudEvent(env, "SUBS", x.login, x.display_name, `unsub ${tierLabel(x.tier)}`, -1);
      for (const x of changed) await logCloudEvent(env, "SUBS", x.current.login, x.current.display_name, `${tierLabel(x.previous.tier)} -> ${tierLabel(x.current.tier)}`, 0);

      lines.push(`⭐ **Suby:** \`${current.total}\` • T1/Prime \`${t1}\` • T2 \`${t2}\` • T3 \`${t3}\``);
      if (ready) {
        lines.push(`↳ zmiany: +${added.length} / -${removed.length}${changed.length ? ` / tier ${changed.length}` : ""}`);
        if (added.length) lines.push(`↳ nowe: ${cloudNames(added, 15)}`);
        if (removed.length) lines.push(`↳ zakończone: ${cloudNames(removed, 15)}`);
        if (changed.length) {
          const names = changed.slice(0,10).map(x => `${x.current.display_name || x.current.login} ${tierLabel(x.previous.tier)}→${tierLabel(x.current.tier)}`);
          lines.push(`↳ tier: ${names.join(", ")}${changed.length > names.length ? ` +${changed.length-names.length}` : ""}`);
        }
      } else {
        lines.push("↳ snapshot startowy");
      }

      await env.DB.batch([
        env.DB.prepare("INSERT INTO meta(key,value) VALUES('community_subscribers_snapshot_json',?1) ON CONFLICT(key) DO UPDATE SET value=excluded.value").bind(JSON.stringify(current.rows)),
        env.DB.prepare("INSERT INTO meta(key,value) VALUES('community_subscribers_ready','1') ON CONFLICT(key) DO UPDATE SET value='1'"),
        env.DB.prepare("INSERT INTO meta(key,value) VALUES('community_subscribers_total',?1) ON CONFLICT(key) DO UPDATE SET value=excluded.value").bind(String(current.total))
      ]);
    } catch (e:any) {
      errors.push("subscribers: " + String(e?.message ?? e));
      lines.push("⭐ **Suby:** `BŁĄD` • "+communityTwitchReportError(e,"channel:read:subscriptions"));
    }
  }

  try {
    const members = (await getDiscordGuildMembers(env, guildId)).filter(x => Number(x.is_bot) !== 1);
    const ready = (await getMetaValue(env, "community_discord_ready")) === "1";
    let previous: DiscordMemberSnapshot[] = [];
    try { previous = JSON.parse(await getMetaValue(env, "community_discord_snapshot_json") || "[]"); } catch { previous = []; }

    const oldMap = new Map(previous.map(x => [x.user_id, x]));
    const currentMap = new Map(members.map(x => [x.user_id, x]));
    const joined = ready ? members.filter(x => !oldMap.has(x.user_id)) : [];
    const left = ready ? previous.filter(x => !currentMap.has(x.user_id) && Number(x.is_bot) !== 1) : [];

    if (ready && previous.length >= 5 && left.length > Math.max(5, Math.ceil(previous.length * 0.5)))
      throw new Error(`Discord snapshot safety stop: ${left.length}/${previous.length} members disappeared in one check.`);

    lines.push(`👥 **Discord:** \`${members.length}\` osób${ready ? ` • +${joined.length} / -${left.length}` : " • snapshot startowy"}`);
    if (joined.length) lines.push(`↳ dołączyli: ${cloudNames(joined.map(x => ({display_name:x.display_name,login:x.username})), 15)}`);
    if (left.length) lines.push(`↳ odeszli: ${cloudNames(left.map(x => ({display_name:x.display_name,login:x.username})), 15)}`);

    await env.DB.batch([
      env.DB.prepare("INSERT INTO meta(key,value) VALUES('community_discord_snapshot_json',?1) ON CONFLICT(key) DO UPDATE SET value=excluded.value").bind(JSON.stringify(members)),
      env.DB.prepare("INSERT INTO meta(key,value) VALUES('community_discord_ready','1') ON CONFLICT(key) DO UPDATE SET value='1'"),
      env.DB.prepare("INSERT INTO meta(key,value) VALUES('community_discord_total',?1) ON CONFLICT(key) DO UPDATE SET value=excluded.value").bind(String(members.length))
    ]);
  } catch (e:any) {
    errors.push("discord: " + String(e?.message ?? e));
    lines.push("👥 **Discord:** `BŁĄD`");
  }

  lines.push("");
  lines.push("🕒 Kolejny raport: za ~24h");

  await sendDiscordLeaveMessage(env, channelId, lines.join("\n"));

  await env.DB.batch([
    env.DB.prepare("INSERT INTO meta(key,value) VALUES('community_daily_last_report_utc',?1) ON CONFLICT(key) DO UPDATE SET value=excluded.value").bind(checkedAt),
    env.DB.prepare("INSERT INTO meta(key,value) VALUES('community_watch_status',?1) ON CONFLICT(key) DO UPDATE SET value=excluded.value").bind(errors.length ? "partial" : "ready"),
    env.DB.prepare("INSERT INTO meta(key,value) VALUES('community_watch_last_error',?1) ON CONFLICT(key) DO UPDATE SET value=excluded.value").bind(errors.join(" | ").slice(0,1000)),
    env.DB.prepare("INSERT INTO meta(key,value) VALUES('community_watch_last_change_messages','1') ON CONFLICT(key) DO UPDATE SET value='1'")
  ]);
}

// Older Desktop versions must never overwrite the Cloud-owned grant.
async function handleBroadcasterOauthSync(req: Request, env: Env) {
  if (!await requireBroadcasterToken(req,env)) return json({error:"unauthorized"},401);
  return json({ok:true,stored:false,ignored:true,reason:"separate Cloud authorization required"});
}

async function handleDedicatedCloudOauth(req: Request, env: Env) {
  if (!await requireBroadcasterToken(req,env)) return json({error:"unauthorized"},401);
  if (req.method === "GET") {
    const dedicated = (await getMetaValue(env,"oauth_broadcaster_owner")) === "cloud";
    const row=await env.DB.prepare("SELECT refresh_token,expires_at_utc,updated_at_utc FROM oauth_tokens WHERE kind='broadcaster'").first<any>();
    const rejected=!!row?.refresh_token && (await getMetaValue(env,"oauth_refresh_rejected_broadcaster"))===await oauthGrantFingerprint(String(row.refresh_token));
    return json({ok:true,dedicated,rejected,expires_at_utc:String(row?.expires_at_utc??""),updated_at_utc:String(row?.updated_at_utc??"")});
  }
  let body:any;
  try { body = await req.json(); } catch { return json({error:"invalid json"},400); }
  const access = String(body?.access_token ?? "").trim();
  const refresh = String(body?.refresh_token ?? "").trim();
  const clientId = String(body?.client_id ?? "").trim();
  const localAccess = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i,"").trim();
  if (!access || !refresh || access === localAccess || clientId !== DESKTOP_PUBLIC_OAUTH_CLIENT_ID)
    return json({error:"a separate Cloud grant is required"},400);
  const validation = await fetch("https://id.twitch.tv/oauth2/validate",{headers:{Authorization:`OAuth ${access}`},signal:AbortSignal.timeout(15000)});
  if (!validation.ok) return json({error:"Cloud grant could not be validated"},400);
  const grant:any = await validation.json();
  const required = ["moderator:read:followers","channel:read:subscriptions","channel:manage:vips","moderation:read"];
  if (String(grant.user_id) !== String(env.TWITCH_BROADCASTER_ID) || grant.client_id !== clientId ||
      !Array.isArray(grant.scopes) || required.some(scope => !grant.scopes.includes(scope)) ||
      Number(grant.expires_in) <= 60)
    return json({error:"wrong broadcaster, client or missing Cloud scopes"},400);
  return withOAuthLease(env,"broadcaster",async () => {
    const expiresAt = new Date(Date.now()+Number(grant.expires_in)*1000).toISOString();
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO oauth_tokens(kind,access_token,refresh_token,expires_at_utc,updated_at_utc) VALUES('broadcaster',?1,?2,?3,?4)
        ON CONFLICT(kind) DO UPDATE SET access_token=excluded.access_token,refresh_token=excluded.refresh_token,expires_at_utc=excluded.expires_at_utc,updated_at_utc=excluded.updated_at_utc`)
        .bind(access,refresh,expiresAt,nowIso()),
      env.DB.prepare("INSERT INTO meta(key,value) VALUES('oauth_broadcaster_client_id',?1) ON CONFLICT(key) DO UPDATE SET value=excluded.value").bind(clientId),
      env.DB.prepare("INSERT INTO meta(key,value) VALUES('oauth_broadcaster_owner','cloud') ON CONFLICT(key) DO UPDATE SET value=excluded.value")
    ]);
    return json({ok:true,stored:true,dedicated:true});
  });
}

async function handleCommunityWatchSettings(req: Request, env: Env) {
  if (!await requireBroadcasterToken(req,env)) return json({error:"unauthorized"},401);
  let body:any;
  try { body = await req.json(); } catch { return json({error:"invalid json"},400); }

  const channelId = String(body?.channelId ?? "").trim().slice(0,40);
  const guildId = String(body?.guildId ?? "").trim().slice(0,40);
  const enabled = body?.enabled !== false;
  const followersEnabled = body?.followersEnabled !== false;
  const subscribersEnabled = body?.subscribersEnabled !== false;

  await env.DB.batch([
    env.DB.prepare("INSERT INTO meta(key,value) VALUES('community_watch_channel_id',?1) ON CONFLICT(key) DO UPDATE SET value=excluded.value").bind(channelId),
    env.DB.prepare("INSERT INTO meta(key,value) VALUES('community_watch_guild_id',?1) ON CONFLICT(key) DO UPDATE SET value=excluded.value").bind(guildId),
    env.DB.prepare("INSERT INTO meta(key,value) VALUES('community_daily_enabled',?1) ON CONFLICT(key) DO UPDATE SET value=excluded.value").bind(enabled ? "1" : "0"),
    env.DB.prepare("INSERT INTO meta(key,value) VALUES('community_watch_followers_enabled',?1) ON CONFLICT(key) DO UPDATE SET value=excluded.value").bind(followersEnabled ? "1" : "0"),
    env.DB.prepare("INSERT INTO meta(key,value) VALUES('community_watch_subscribers_enabled',?1) ON CONFLICT(key) DO UPDATE SET value=excluded.value").bind(subscribersEnabled ? "1" : "0"),
    env.DB.prepare("INSERT INTO meta(key,value) VALUES('community_watch_interval_hours','24') ON CONFLICT(key) DO UPDATE SET value='24'")
  ]);

  return json({ok:true, enabled, channel_id:channelId, guild_id:guildId, followers_enabled:followersEnabled, subscribers_enabled:subscribersEnabled, interval_hours:24, updated_at_utc:nowIso()});
}

async function handleDiscordMemberLeaveSettings(req: Request, env: Env) {
  if (!await requireBroadcasterToken(req,env)) return json({error:"unauthorized"},401);
  let body:any;
  try { body = await req.json(); } catch { return json({error:"invalid json"},400); }

  const guildId = String(body?.guildId ?? "").trim().slice(0,40);
  const channelId = String(body?.channelId ?? "").trim().slice(0,40);
  const message = (String(body?.message ?? "").trim() || "{user} ewakuował się z servera.").slice(0,500);
  const enabled = body?.enabled !== false;
  const previousGuild = await getMetaValue(env, "discord_leave_guild_id");
  const previousEnabled = (await getMetaValue(env, "discord_leave_enabled")) === "1";

  await env.DB.batch([
    env.DB.prepare("INSERT INTO meta(key,value) VALUES('discord_leave_enabled',?1) ON CONFLICT(key) DO UPDATE SET value=excluded.value").bind(enabled ? "1" : "0"),
    env.DB.prepare("INSERT INTO meta(key,value) VALUES('discord_leave_guild_id',?1) ON CONFLICT(key) DO UPDATE SET value=excluded.value").bind(guildId),
    env.DB.prepare("INSERT INTO meta(key,value) VALUES('discord_leave_channel_id',?1) ON CONFLICT(key) DO UPDATE SET value=excluded.value").bind(channelId),
    env.DB.prepare("INSERT INTO meta(key,value) VALUES('discord_leave_message',?1) ON CONFLICT(key) DO UPDATE SET value=excluded.value").bind(message)
  ]);

  if ((previousGuild && previousGuild !== guildId) || (!previousEnabled && enabled)) {
    await env.DB.batch([
      env.DB.prepare("DELETE FROM discord_member_snapshot"),
      env.DB.prepare("INSERT INTO meta(key,value) VALUES('discord_leave_snapshot_ready','0') ON CONFLICT(key) DO UPDATE SET value='0'")
    ]);
  }

  return json({ok:true, enabled, guild_id:guildId, channel_id:channelId, updated_at_utc:nowIso()});
}

type Snapshot={body:string;at:number;live:boolean;month:string};
const snapshotInFlight=new Map<string,Promise<Response>>();
async function readSharedSnapshot(env:Env,key:string,load:()=>Promise<Response>):Promise<Response>{
  const running=snapshotInFlight.get(key);
  if(running)return (await running).clone();
  const task=(async()=>{
    const now=Date.now(),month=monthKeyWarsaw();
    const metaKey="read_snapshot_v1_"+key,leaseKey=metaKey+"_lease";
    let prior:Snapshot|null=null;
    try{const raw=await getMetaValue(env,metaKey);if(raw)prior=JSON.parse(raw);}catch{}
    if(prior && (key==="ranking"||key==="public_stats")) {
      try {const v=JSON.parse(prior.body);if(key==="ranking"?(v?.schemaVersion!==5||!Array.isArray(v?.gainsVip?.history)||v?.viewerTopMonths!==true):v?.schemaVersion!==2)prior=null;}catch{prior=null;}
    }
    const response=(x:Snapshot)=>new Response(x.body,{headers:{"content-type":"application/json; charset=utf-8","access-control-allow-origin":"*","cache-control":"no-store"}});
    const live=(await getMetaValue(env,"stream_live"))==="1";
    // Heavy history reports are intentionally slower than balances/leaderboards.
    // The incremental message counter remains separately cached.
    const heavy=["public_stats","viewer_analytics_v2","points_stats_v2"].includes(key);
    const ttl=(heavy?(live?30:120):key==="chat_summary_v2"?(live?15:60):(live?5:60))*60000;
    if(prior&&prior.month===month&&prior.live===live&&now-prior.at<ttl)return response(prior);
    const claim=await env.DB.prepare(`INSERT INTO meta(key,value) VALUES(?1,?2)
      ON CONFLICT(key) DO UPDATE SET value=excluded.value WHERE CAST(meta.value AS INTEGER)<=?3`)
      .bind(leaseKey,String(now+60000),now).run();
    if(!claim.meta.changes){
      if(prior&&prior.month===month)return response(prior);
      return json({ok:false,error:"snapshot_refresh_in_progress"},503);
    }
    try{
      // Another isolate might have completed its refresh immediately before our claim.
      const raw=await getMetaValue(env,metaKey);
      if(raw){
        const latest:Snapshot=JSON.parse(raw);
        if(latest.month===month&&latest.live===live&&now-latest.at<ttl&&(key!=="ranking"||(JSON.parse(latest.body)?.schemaVersion===5&&Array.isArray(JSON.parse(latest.body)?.gainsVip?.history)&&JSON.parse(latest.body)?.viewerTopMonths===true))&&(key!=="public_stats"||JSON.parse(latest.body)?.schemaVersion===2))return response(latest);
      }
      const result=await load();
      if(!result.ok)return result;
      const snapshot:Snapshot={body:await result.text(),at:Date.now(),live,month};
      // D1 rows are bounded; keep oversized results functional without persisting them.
      if(new TextEncoder().encode(snapshot.body).length<1200000)
        await setMeta(env,metaKey,JSON.stringify(snapshot));
      return response(snapshot);
    }finally{
      await env.DB.prepare("DELETE FROM meta WHERE key=?1 AND value=?2").bind(leaseKey,String(now+60000)).run();
    }
  })();
  snapshotInFlight.set(key,task);
  try{return (await task).clone();}finally{snapshotInFlight.delete(key);}
}

async function apiAccounts(env: Env) {
  const rows = await env.DB.prepare(`SELECT a.twitch_user_id,a.login,a.display_name,a.points,(a.watch_seconds+a.watch_seed_seconds) watch_seconds,a.exp,a.exp_stream,a.exp_stream_key,a.last_level_up_utc,a.last_write_utc,COALESCE(q.messages,0) chat_qualification_count FROM accounts a LEFT JOIN viewer_chat_qualification q ON q.login=a.login ORDER BY a.points DESC,a.display_name COLLATE NOCASE`).all<any>();
  const archived=await env.DB.prepare(`SELECT b.login FROM viewer_accounts_archive_v1 b
    WHERE NOT EXISTS(SELECT 1 FROM accounts a WHERE a.login=b.login)
    AND NOT EXISTS(SELECT 1 FROM viewer_chat_qualification q WHERE q.login=b.login AND q.messages>=5)`).all<{login:string}>();
  return json({ entries: rows.results, archived_logins:(archived.results??[]).map(x=>x.login),
    qualification_schema:1, source: "yura-cloud", generated_at_utc: nowIso() });
}


// A single SQL predicate is shared by Cloud !top and website leaderboard queries.
// This list is compiled from constants, never user-supplied SQL.
const PUBLIC_LEADERBOARD_BOT_SQL = `
    AND LOWER(TRIM(COALESCE(login,''))) NOT IN (${RANKING_BOT_LOGINS.map(x => `'${x}'`).join(",")})
    AND LOWER(TRIM(COALESCE(display_name,''))) NOT IN (${RANKING_BOT_LOGINS.map(x => `'${x}'`).join(",")})
    AND LOWER(TRIM(COALESCE(login,''))) NOT LIKE '%botrix%'
    AND LOWER(TRIM(COALESCE(display_name,''))) NOT LIKE '%botrix%'`;

async function apiLeaderboardRevision(env: Env) {
  // The website checks this small token every five minutes. Bot/service accounts are excluded
  // here as well, so their point writes do not trigger a public leaderboard refresh.
  const row = await env.DB.prepare(`SELECT last_write_utc FROM accounts
    WHERE login IN (SELECT login FROM viewer_chat_qualification WHERE messages>=5) AND (twitch_user_id IS NULL OR (twitch_user_id<>?1 AND twitch_user_id<>?2)) ${PUBLIC_LEADERBOARD_BOT_SQL}
    ORDER BY last_write_utc DESC LIMIT 1`).bind(String(env.TWITCH_BROADCASTER_ID || ""), String(env.TWITCH_BOT_USER_ID || "")).first<any>();
  return json({ ok:true, revision:String(row?.last_write_utc ?? ""), generated_at_utc:nowIso() });
}

async function apiLeaderboard(env: Env) {
  const rows = await env.DB.prepare(`SELECT twitch_user_id,login,display_name,points,last_write_utc
    FROM accounts
    WHERE login IN (SELECT login FROM viewer_chat_qualification WHERE messages>=5) AND (twitch_user_id IS NULL OR (twitch_user_id<>?1 AND twitch_user_id<>?2)) AND points>0 ${PUBLIC_LEADERBOARD_BOT_SQL}
    ORDER BY points DESC,display_name COLLATE NOCASE`).bind(String(env.TWITCH_BROADCASTER_ID || ""), String(env.TWITCH_BOT_USER_ID || "")).all<any>();
  const sourceRows = (rows.results ?? []).filter((x:any) =>
    !knownBotLogin(String(x.login ?? "")) && !knownBotLogin(String(x.display_name ?? "")));
  const revision = sourceRows.reduce((latest:string, x:any) => {
    const stamp = String(x.last_write_utc ?? "");
    return stamp > latest ? stamp : latest;
  }, "");
  const entries = sourceRows.map((x:any) => ({
    login: String(x.login ?? ""),
    name: String(x.display_name || x.login || ""),
    points: Math.max(0, Number(x.points ?? 0) || 0)
  }));
  return json({ schemaVersion:3, source:"YURA Cloud", revision, updatedAt:revision || nowIso(), entries });
}


async function publicLevelRows(env: Env) {
  const blacklist = await loadExpBlacklist(env);
  const rows = await env.DB.prepare(`SELECT twitch_user_id,login,display_name,exp,last_write_utc
    FROM accounts
    WHERE login IN (SELECT login FROM viewer_chat_qualification WHERE messages>=5) AND twitch_user_id<>?1 AND exp>0
    ORDER BY exp DESC,display_name COLLATE NOCASE`).bind(String(env.TWITCH_BROADCASTER_ID || "")).all<any>();
  return (rows.results ?? []).filter((x:any) => {
    const login = norm(String(x?.login ?? ""));
    return login && !knownBotLogin(login) &&
      !knownBotLogin(String(x?.display_name ?? "")) &&
      String(x?.twitch_user_id ?? "") !== String(env.TWITCH_BOT_USER_ID || "") &&
      !blacklist.has(login);
  });
}

async function apiLevelsRevision(env: Env) {
  const rows = await publicLevelRows(env);
  const revision = rows.reduce((latest:string, x:any) => {
    const stamp = String(x?.last_write_utc ?? "");
    return stamp > latest ? stamp : latest;
  }, "");
  return json({ok:true,revision,generated_at_utc:nowIso()});
}

async function apiLevels(env: Env) {
  const rows = await publicLevelRows(env);
  const revision = rows.reduce((latest:string, x:any) => {
    const stamp = String(x?.last_write_utc ?? "");
    return stamp > latest ? stamp : latest;
  }, "");
  const entries = rows.map((x:any) => {
    const exp = Math.max(0, Number(x?.exp ?? 0) || 0);
    const level = tibiaLevelForExp(exp);
    const start = tibiaTotalExpForLevel(level);
    const next = tibiaTotalExpForLevel(level + 1);
    return {
      login:String(x?.login ?? ""),
      name:String(x?.display_name || x?.login || ""),
      exp,
      level,
      progress:Math.max(0,exp-start),
      target:Math.max(1,next-start),
      to_next:Math.max(0,next-exp)
    };
  });
  return json({schemaVersion:1,source:"YURA Cloud",curve:"tibia",revision,updatedAt:revision || "",generated_at_utc:nowIso(),entries});
}

// YURA v3.3.93 — long-lived rare permanent VIP jackpot, independent from points payouts.
// All percentages are expressed in percent (not fractions). 500k+ is capped.
const VIP_ALL_ODDS: ReadonlyArray<[number,number]> = [
  [1000,0.001], [5000,0.003], [10000,0.005], [25000,0.01],
  [50000,0.02], [100000,0.04], [250000,0.07], [500000,0.10]
];
function vipAllWinChancePercent(stake:number, won:boolean):number {
  if (!Number.isFinite(stake) || stake<1000) return 0;
  const upper=VIP_ALL_ODDS.findIndex(([limit])=>stake<=limit);
  let chance:number;
  if (upper<0) chance=VIP_ALL_ODDS[VIP_ALL_ODDS.length-1][1];
  else if (upper===0) chance=VIP_ALL_ODDS[0][1];
  else {
    const [start,low]=VIP_ALL_ODDS[upper-1];
    const [end,high]=VIP_ALL_ODDS[upper];
    chance=low+(high-low)*(stake-start)/(end-start);
  }
  return won ? chance : chance/10;
}
function monthKeyWarsaw(when=new Date()):string {
  const parts=new Intl.DateTimeFormat('en-GB',{timeZone:'Europe/Warsaw',year:'numeric',month:'2-digit'}).formatToParts(when);
  const y=parts.find(x=>x.type==='year')?.value??'0000';
  const m=parts.find(x=>x.type==='month')?.value??'01';
  return `${y}-${m}`;
}
// Must be called before the first EXP write of a month; the minute cron also calls it.
// Initially deployed mid-month, snapshots start at migration time. Never fabricate prior gains.
async function ensureMonthlyLevelProgress(env:Env):Promise<void> {
  const month=monthKeyWarsaw();
  const old=await getMetaValue(env,'levels_active_month_key');
  // Month snapshots are immutable once initialized; avoid a full accounts scan
  // on every chat message, scheduled tick and public leaderboard request.
  if (old === month) return;
  if (old && old!==month) {
    // Freeze completed month before a new baseline is created. Safe on repeated cron ticks.
    await env.DB.prepare(`UPDATE vip_monthly_levels SET end_exp=COALESCE(end_exp,
      (SELECT exp FROM accounts WHERE accounts.login=vip_monthly_levels.login))
      WHERE month_key=?1 AND end_exp IS NULL`).bind(old).run();
  }
  await env.DB.prepare(`INSERT OR IGNORE INTO vip_monthly_levels(month_key,login,base_exp,created_at_utc)
    SELECT ?1,a.login,MAX(0,a.exp),?2 FROM accounts a JOIN viewer_chat_qualification q ON q.login=a.login AND q.messages>=5`).bind(month,nowIso()).run();
  if (old!==month) await setMeta(env,'levels_active_month_key',month);
}
async function maybeGrantPermanentVip(env:Env,event:TwitchChatEvent,stake:number,won:boolean):Promise<void> {
  if (stake<1000 || !event.chatter_user_id || knownBotLogin(norm(event.chatter_user_login))) return;
  const badges=new Set((event.badges??[]).map(x=>x.set_id));
  if (badges.has('vip') || badges.has('moderator') || badges.has('broadcaster')) return;
  const login=norm(event.chatter_user_login);
  if (await env.DB.prepare('SELECT 1 FROM vip_permanent_awards WHERE login=?1 OR twitch_user_id=?2 LIMIT 1').bind(login,event.chatter_user_id).first()) return;
  const percent=vipAllWinChancePercent(stake,won);
  const roll=crypto.getRandomValues(new Uint32Array(1))[0]/0x100000000*100;
  if (roll>=percent) return;
  const inserted=await env.DB.prepare(`INSERT OR IGNORE INTO vip_permanent_awards
    (login,twitch_user_id,display_name,stake,won,chance_percent,roll_percent,status,created_at_utc)
    VALUES(?1,?2,?3,?4,?5,?6,?7,'pending',?8)`)
    .bind(login,event.chatter_user_id,event.chatter_user_name||login,stake,won?1:0,percent,roll,nowIso()).run();
  if (!inserted.meta.changes) return;
  // Durable claim precedes remote grant, so retries cannot hand out duplicate wins.
  await tryGrantPendingPermanentVip(env,login);
}
async function tryGrantPendingPermanentVip(env:Env,login:string):Promise<void> {
  const row=await env.DB.prepare(`SELECT twitch_user_id,display_name,status FROM vip_permanent_awards WHERE login=?1`)
    .bind(login).first<any>();
  if (!row || row.status==='granted' || !row.twitch_user_id) return;
  try {
    const url=`https://api.twitch.tv/helix/channels/vips?broadcaster_id=${encodeURIComponent(env.TWITCH_BROADCASTER_ID)}`+
      `&user_id=${encodeURIComponent(String(row.twitch_user_id))}`;
    const res=await twitchApi(env,url,{method:'POST'},'broadcaster');
    if (res.status!==204) throw new Error(`Twitch VIP HTTP ${res.status}: ${(await res.text()).slice(0,180)}`);
    const completed=await env.DB.prepare(`UPDATE vip_permanent_awards SET status='granted',granted_at_utc=?1
       WHERE login=?2 AND status<>'granted'`).bind(nowIso(),login).run();
    if (completed.meta.changes) await sendChat(env,`👑 @${row.display_name||login} zdobywa PERMANENT VIP w !gamble all!`);
  } catch(e:any) {
    console.warn('PERMANENT VIP pending',login,String(e?.message??e));
    // The claim stays durable and can be retried after OAuth permissions are restored.
  }
}
// The single managed GAINS VIP slot survives month boundaries. Only this
// explicitly owned slot may be revoked; existing manual/permanent VIPs never are.
type GainsVipState = {login:string;twitch_user_id:string;display_name:string;record_month:string;record_exp:number;owned:number;cleanup_login:string;cleanup_uid:string;updated_at_utc:string};
async function readGainsVip(env:Env) {
  return env.DB.prepare("SELECT * FROM gains_record_vip WHERE id=1").first<GainsVipState>();
}
function hasRole(set:Set<string>,login:string,uid:string) {
  return set.has('login:'+norm(login)) || set.has('id:'+uid);
}
async function gainsVipCandidates(env:Env,month:string) {
  // Select each viewer's best documented monthly delta. No synthetic baseline.
  const result=await env.DB.prepare(`WITH scores AS (
    SELECT m.login,a.twitch_user_id,COALESCE(NULLIF(a.display_name,''),m.login) display_name,
      m.month_key,MAX(0,COALESCE(m.end_exp,a.exp)-m.base_exp) gain_exp,
      ROW_NUMBER() OVER (PARTITION BY m.login ORDER BY MAX(0,COALESCE(m.end_exp,a.exp)-m.base_exp) DESC,m.month_key ASC) rn
    FROM vip_monthly_levels m JOIN accounts a ON a.login=m.login
    JOIN viewer_chat_qualification q ON q.login=m.login AND q.messages>=5
    LEFT JOIN vip_permanent_awards p ON p.login=m.login OR p.twitch_user_id=a.twitch_user_id
    LEFT JOIN monthly_vip_exclusions x ON x.login=m.login
    WHERE (m.end_exp IS NOT NULL OR m.month_key=?1)
      AND a.twitch_user_id<>'' AND a.twitch_user_id NOT IN (?2,?3)
      AND p.login IS NULL AND x.login IS NULL
  ) SELECT login,twitch_user_id,display_name,month_key,gain_exp FROM scores WHERE rn=1 AND gain_exp>0
    ORDER BY gain_exp DESC,month_key ASC,login ASC`)
    .bind(month,String(env.TWITCH_BROADCASTER_ID||''),String(env.TWITCH_BOT_USER_ID||'')).all<any>();
  return (result.results||[]).filter(r=>!knownBotLogin(r.login));
}
async function storeGainsVipRecord(env:Env,login:string,name:string,month:string,exp:number){
  await env.DB.prepare(`INSERT INTO gains_record_vip_history(login,display_name,record_month,record_exp,updated_at_utc)
    VALUES(?1,?2,?3,?4,?5) ON CONFLICT(login,record_month) DO UPDATE SET record_exp=MAX(record_exp,excluded.record_exp),display_name=excluded.display_name,updated_at_utc=excluded.updated_at_utc`)
    .bind(login,name,month,exp,nowIso()).run();
}
async function cleanupGainsVip(env:Env,state:GainsVipState,roles:Awaited<ReturnType<typeof loadChannelRoles>>) {
  if(!state.cleanup_uid || state.cleanup_uid===state.twitch_user_id) return;
  const permanent=await env.DB.prepare('SELECT 1 FROM vip_permanent_awards WHERE login=?1 OR twitch_user_id=?2').bind(state.cleanup_login,state.cleanup_uid).first();
  const isVip=hasRole(roles.vips,state.cleanup_login,state.cleanup_uid);
  if(!permanent && isVip && !hasRole(roles.moderators,state.cleanup_login,state.cleanup_uid)) {
    const url=`https://api.twitch.tv/helix/channels/vips?broadcaster_id=${encodeURIComponent(env.TWITCH_BROADCASTER_ID)}&user_id=${encodeURIComponent(state.cleanup_uid)}`;
    const res=await twitchApi(env,url,{method:'DELETE'},'broadcaster');
    if(res.status!==204) throw new Error('GAINS VIP cleanup HTTP '+res.status);
    cachedChannelRoleSets=null;
  }
  await env.DB.prepare("UPDATE gains_record_vip SET cleanup_login='',cleanup_uid='' WHERE id=1 AND cleanup_uid=?1").bind(state.cleanup_uid).run();
}
async function syncGainsRecordVip(env:Env):Promise<void> {
  const now=Date.now();
  const lease=await env.DB.prepare(`INSERT INTO meta(key,value) VALUES('gains_record_vip_lease',?1)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value WHERE CAST(meta.value AS INTEGER)<=?2`)
    .bind(String(now+120000),now).run();
  if(!lease.meta.changes)return;
  try {
    let state=await readGainsVip(env);
    cachedChannelRoleSets=null;
    const roles=await loadChannelRoles(env);
    if(roles.vipStatus!=='fresh'||roles.modStatus!=='fresh')return;
    // A previous worker may have died after Twitch accepted the grant but
    // before D1 confirmed it. Never take ownership of an ambiguous VIP.
    const orphan=await env.DB.prepare("SELECT id,login,twitch_user_id FROM gains_record_vip_transfers WHERE status='pending' ORDER BY id DESC LIMIT 1").first<any>();
    if(orphan) {
      if(hasRole(roles.vips,orphan.login,orphan.twitch_user_id)) {
        await env.DB.prepare("UPDATE gains_record_vip_transfers SET status='unconfirmed' WHERE id=?1").bind(orphan.id).run();
        console.warn("GAINS VIP transfer requires owner review",orphan.login);
      } else {
        await env.DB.prepare("UPDATE gains_record_vip_transfers SET status='failed' WHERE id=?1").bind(orphan.id).run();
      }
    }
    if(state?.cleanup_uid) {
      await cleanupGainsVip(env,state,roles);
      state=await readGainsVip(env);
      // Do not start a second transfer on a stale role list.
      return;
    }
    const candidates=await gainsVipCandidates(env,monthKeyWarsaw());
    const holder=candidates.find(r=>r.login===state?.login);
    // Keep a durable high-water mark including the active month, never reset it.
    if(state && holder && Number(holder.gain_exp)>state.record_exp) {
      await env.DB.prepare("UPDATE gains_record_vip SET record_exp=?1,record_month=?2,updated_at_utc=?3 WHERE id=1 AND login=?4")
        .bind(holder.gain_exp,holder.month_key,nowIso(),state.login).run();
      state={...state,record_exp:Number(holder.gain_exp),record_month:String(holder.month_key)};
      await storeGainsVipRecord(env,state.login,state.display_name,state.record_month,state.record_exp);
      await env.DB.prepare("DELETE FROM meta WHERE key='read_snapshot_v1_ranking'").run();
    }
    const candidate=candidates.find(r=>r.login!==state?.login &&
      Number(r.gain_exp)>(state?.record_exp??0) &&
      !hasRole(roles.moderators,r.login,r.twitch_user_id) && !hasRole(roles.vips,r.login,r.twitch_user_id));
    if(!candidate)return;
    const url=`https://api.twitch.tv/helix/channels/vips?broadcaster_id=${encodeURIComponent(env.TWITCH_BROADCASTER_ID)}&user_id=${encodeURIComponent(candidate.twitch_user_id)}`;
    // Grant first: lack of a free Twitch slot or permissions leaves the old
    // VIP intact. A 422 is never considered a successful grant.
    const attempt=await env.DB.prepare(`INSERT INTO gains_record_vip_transfers(login,twitch_user_id,record_month,record_exp,created_at_utc,status)
      VALUES(?1,?2,?3,?4,?5,'pending') RETURNING id`).bind(candidate.login,candidate.twitch_user_id,candidate.month_key,candidate.gain_exp,nowIso()).first<{id:number}>();
    if(!attempt)throw new Error('GAINS VIP transfer audit unavailable');
    const res=await twitchApi(env,url,{method:'POST'},'broadcaster');
    if(res.status!==204) {
      await env.DB.prepare("UPDATE gains_record_vip_transfers SET status='failed' WHERE id=?1").bind(attempt.id).run();
      throw new Error('GAINS VIP grant HTTP '+res.status);
    }
    await env.DB.batch([env.DB.prepare(`INSERT INTO gains_record_vip(id,login,twitch_user_id,display_name,record_month,record_exp,owned,cleanup_login,cleanup_uid,updated_at_utc)
      VALUES(1,?1,?2,?3,?4,?5,1,?6,?7,?8)
      ON CONFLICT(id) DO UPDATE SET login=excluded.login,twitch_user_id=excluded.twitch_user_id,display_name=excluded.display_name,
      record_month=excluded.record_month,record_exp=excluded.record_exp,owned=1,cleanup_login=excluded.cleanup_login,
      cleanup_uid=excluded.cleanup_uid,updated_at_utc=excluded.updated_at_utc`)
      .bind(candidate.login,candidate.twitch_user_id,candidate.display_name,candidate.month_key,candidate.gain_exp,
        state?.owned?state.login:'',state?.owned?state.twitch_user_id:'',nowIso()),
      env.DB.prepare("UPDATE gains_record_vip_transfers SET status='granted' WHERE id=?1").bind(attempt.id)]);
    cachedChannelRoleSets=null;
    await env.DB.prepare("DELETE FROM meta WHERE key='read_snapshot_v1_ranking'").run();
    const updated=await readGainsVip(env);
    if(updated)await storeGainsVipRecord(env,updated.login,updated.display_name,updated.record_month,updated.record_exp);
    if(updated?.cleanup_uid) {
      const fresh=await loadChannelRoles(env);
      if(fresh.vipStatus==='fresh'&&fresh.modStatus==='fresh')await cleanupGainsVip(env,updated,fresh);
    }
  } catch(err:any) { console.warn('GAINS VIP sync pending',String(err?.message||err)); }
  finally {await env.DB.prepare("DELETE FROM meta WHERE key='gains_record_vip_lease' AND value=?1").bind(String(now+120000)).run();}
}
// Shared, incremental, count-only summary. Raw message IDs remain in D1 for
// deduplication / EXP audit; the viewers and public stats never read text or
// re-scan the whole message table on each request. The rowid watermark is valid
// for the append-only table; verify its anchor and rebuild daily to handle
// maintenance/deletions/rowid changes. A D1 lease serializes refreshes.
type ChatSummaryRow={login:string;messages:number;name:string;uid:string;first_chat:string|null};
type ChatSummary={schemaVersion:1;cursor:number;cursorId:string;rebuiltAt:number;raw:ChatSummaryRow[];rows:ChatSummaryRow[]};
const CHAT_SUMMARY_KEY="chat_summary_v2";
async function getChatSummary(env:Env):Promise<ChatSummary|null>{
  const response=await readSharedSnapshot(env,CHAT_SUMMARY_KEY,async()=>{
    type Edge={id:number;message_id:string};
    const edge=await env.DB.prepare("SELECT rowid AS id,message_id FROM stats_chat_messages ORDER BY rowid DESC LIMIT 1").first<Edge>();
    const high=Number(edge?.id||0),now=Date.now();
    let previous:ChatSummary|null=null;
    const saved=await getMetaValue(env,"read_snapshot_v1_"+CHAT_SUMMARY_KEY);
    let prior:ChatSummary|null=null;
    try {
      const envelope=JSON.parse(saved||"null");
      prior=envelope?JSON.parse(envelope.body):null;
    }catch{/* malformed checkpoint: rebuild */}
    if(prior?.schemaVersion===1&&Array.isArray(prior.raw)&&Number.isSafeInteger(prior.cursor)&&
        prior.cursor>=0&&prior.cursor<=high&&now-prior.rebuiltAt<86400000&&now>=prior.rebuiltAt) {
      // A D1 failure must propagate, not trigger an unnecessary full rebuild.
      const anchor=prior.cursor===0?null:await env.DB.prepare("SELECT message_id FROM stats_chat_messages WHERE rowid=?1")
        .bind(prior.cursor).first<{message_id:string}>();
      if(prior.cursor===0||anchor?.message_id===prior.cursorId)previous=prior;
    }
    const cursor=previous?.cursor||0;
    const merged=new Map<string,ChatSummaryRow>();
    for(const row of previous?.raw||[])merged.set(norm(row.login),{...row});
    if(high>cursor){
      const delta=await env.DB.prepare(`SELECT LOWER(login) login,COUNT(*) messages,MAX(display_name) name,
        MAX(twitch_user_id) uid,MIN(sent_at_utc) first_chat
        FROM stats_chat_messages WHERE rowid>?1 AND rowid<=?2 GROUP BY LOWER(login)`).bind(cursor,high).all<ChatSummaryRow>();
      for(const row of delta.results||[]){
        const login=norm(row.login);if(!login)continue;
        const old=merged.get(login);
        merged.set(login,{login,messages:Number(old?.messages||0)+Number(row.messages||0),
          name:[old?.name||"",row.name||""].sort().pop()||"",
          uid:[old?.uid||"",row.uid||""].sort().pop()||"",
          first_chat:[old?.first_chat,row.first_chat].filter((v):v is string=>!!v).sort()[0]||null});
      }
    }
    const raw=[...merged.values()];
    // Baselines were imported before per-message logging. Add them exactly once,
    // separately from the incremental counters (never advance the chat cursor).
    const base=await env.DB.prepare("SELECT login,messages FROM stats_chat_baseline").all<{login:string;messages:number}>();
    const totals=new Map(raw.map(row=>[row.login,{...row}]));
    for(const row of base.results||[]){
      const login=norm(row.login);if(!login)continue;
      const item=totals.get(login)||{login,messages:0,name:"",uid:"",first_chat:null};
      item.messages+=Number(row.messages||0);totals.set(login,item);
    }
    const data:ChatSummary={schemaVersion:1,cursor:high,cursorId:edge?.message_id||"",rebuiltAt:previous?.rebuiltAt||now,raw,rows:[...totals.values()]};
    return json(data);
  });
  if(!response.ok)return null;
  const data=await response.json() as ChatSummary;
  return data?.schemaVersion===1&&Array.isArray(data.rows)?data:null;
}
async function apiPointHistoryStats(req:Request,env:Env) {
  if(!await requireBroadcasterToken(req,env))return json({ok:false,error:'unauthorized'},401);
  return readSharedSnapshot(env,"points_stats_v2",()=>buildPointHistoryStats(env));
}
async function buildPointHistoryStats(env:Env) {
  // Spending and gamble losses are separate. Admin adjustments, refunds and
  // point accrual never count as a purchase. Jackpot entries are not purchases.
  const rows=await env.DB.prepare(`SELECT login,
    SUM(CASE WHEN delta<0 AND source IN ('pokemon','pokemon-slot','pokemon-trade','reward','redemption','redeem','purchase') THEN -delta ELSE 0 END) spent,
    SUM(CASE WHEN reason GLOB 'gamble*' AND delta>0 THEN 1 ELSE 0 END) wins,
    SUM(CASE WHEN reason GLOB 'gamble*' AND delta<0 THEN 1 ELSE 0 END) losses,
    SUM(CASE WHEN reason GLOB 'gamble*' AND delta<0 THEN -delta ELSE 0 END) gamble_lost
    FROM transactions
    WHERE source IN ('pokemon','pokemon-slot','pokemon-trade','reward','redemption','redeem','purchase') OR reason GLOB 'gamble*'
    GROUP BY login`).all<any>();
  return json({ok:true,rows:rows.results||[]});
}
/* Public stats are opt-in via participation threshold, not authentication.
   Count-only data: no messages text, OAuth or private follower IDs. */
// Operator-only analytics. No per-click reads: one snapshot contains the table and
// compact watchtime/timeout observations. No raw chat history or time-range joins.
async function apiViewerAnalytics(req:Request,env:Env):Promise<Response>{
  if(!await requireBroadcasterToken(req,env)) return json({error:"unauthorized"},401);
  return readSharedSnapshot(env,"viewer_analytics_v2",()=>buildViewerAnalytics(env));
}
async function buildViewerAnalytics(env:Env):Promise<Response>{
  const summary=await getChatSummary(env);
  if(!summary)return json({ok:false,error:"chat_summary_refresh_in_progress"},503);
  const started=await getMetaValue(env,"viewer_analytics_started_at");
  const chatStarted=await getMetaValue(env,"stats_started_at_utc");
  const extraStarted=await getMetaValue(env,"stats_extra_started_at_utc");
  const timeoutReady=(await getMetaValue(env,"stats_timeout_status"))==="enabled";
  const followerSnapshot=await getMetaValue(env,"community_followers_snapshot_json");
  const subsSnapshot=await getMetaValue(env,"community_subscribers_snapshot_json");
  const followers=new Map<string,string>();
  const subs=new Set<string>();
  try{for(const r of JSON.parse(followerSnapshot||"[]")){if(r.followed_at){followers.set("login:"+norm(String(r.login||"")),String(r.followed_at));if(r.user_id)followers.set("id:"+r.user_id,String(r.followed_at));}}}catch{}
  try{for(const r of JSON.parse(subsSnapshot||"[]")){subs.add("login:"+norm(String(r.login||"")));if(r.user_id)subs.add("id:"+r.user_id);}}catch{}
  const cutoff=new Date(Date.now()-90*86400000).toISOString().slice(0,10);
  const [accounts,streams,visits,daily]=await Promise.all([
    env.DB.prepare(`WITH counts AS (
      SELECT json_extract(value,'$.login') login,json_extract(value,'$.messages') messages,
        json_extract(value,'$.name') name,json_extract(value,'$.uid') uid
      FROM json_each(?1)
    ), identities AS (
      SELECT login FROM accounts UNION SELECT login FROM counts UNION SELECT login FROM stats_viewer_sub_months
      UNION SELECT login FROM stats_viewer_timeouts
    )
    SELECT i.login,COALESCE(NULLIF(a.display_name,''),NULLIF(c.name,''),i.login) AS name,
      COALESCE(NULLIF(a.twitch_user_id,''),NULLIF(c.uid,''),'') AS uid,
      a.exp,a.watch_seconds+a.watch_seed_seconds AS watch_seconds,COALESCE(c.messages,0) messages,
      sub.months AS sub_months,(SELECT COUNT(*) FROM stats_viewer_timeouts t WHERE t.login=i.login) timeouts
    FROM identities i LEFT JOIN accounts a ON a.login=i.login LEFT JOIN counts c ON c.login=i.login COLLATE NOCASE
    LEFT JOIN stats_viewer_sub_months sub ON sub.login=i.login
    WHERE i.login<>'' ORDER BY i.login`).bind(JSON.stringify(summary.rows)).all<any>(),
    env.DB.prepare(`SELECT a.started_at_utc start,a.ended_at_utc end,
      CASE WHEN s.started_at_utc IS NOT NULL AND
        (julianday(s.first_sample_utc)-julianday(a.started_at_utc))*86400<=180 AND
        (julianday(a.ended_at_utc)-julianday(s.last_sample_utc))*86400 BETWEEN -60 AND 180
        AND s.max_gap_seconds<=180 THEN 1 ELSE 0 END covered
      FROM accrual_streams a LEFT JOIN viewer_analytics_streams s ON s.started_at_utc=a.started_at_utc
      WHERE a.ended_at_utc IS NOT NULL AND a.started_at_utc>=?1 ORDER BY a.started_at_utc`).bind(started||nowIso()).all<any>(),
    env.DB.prepare(`SELECT started_at_utc start,login,last_seen_utc seen FROM viewer_analytics_attendance WHERE started_at_utc>=?1`)
      .bind(started||nowIso()).all<any>(),
    env.DB.prepare(`SELECT login,substr(recorded_at_utc,1,10) day,'timeouts' metric,COUNT(*) value
      FROM stats_viewer_timeouts WHERE recorded_at_utc>=?1 GROUP BY login,substr(recorded_at_utc,1,10)
      UNION ALL SELECT login,day,'watchtime',seconds FROM viewer_analytics_daily_watch WHERE day>=?1`).bind(cutoff).all<any>()
  ]);
  const completed=streams.results||[];
  const byLogin=new Map<string,Map<string,string>>();
  for(const v of visits.results||[]){
    const login=norm(String(v.login));let map=byLogin.get(login);if(!map){map=new Map();byLogin.set(login,map);}
    if(!map.has(v.start)||map.get(v.start)!<v.seen)map.set(v.start,v.seen);
  }
  const rows=(accounts.results||[]).filter(r=>!knownBotLogin(String(r.login))&&String(r.uid)!==env.TWITCH_BROADCASTER_ID&&String(r.uid)!==env.TWITCH_BOT_USER_ID).map(r=>{
    const login=norm(String(r.login)),id="id:"+String(r.uid||"");
    const followed=followers.get(id)||followers.get("login:"+login)||null;
    const validFollow=followed&&Number.isFinite(Date.parse(followed))?new Date(followed).toISOString():null;
    const eligible=validFollow?completed.filter(s=>String(s.end)>=validFollow):[];
    const observed=eligible.filter(s=>s.covered===1);
    const present=byLogin.get(login);
    const attended=observed.filter(s=>{const seen=present?.get(s.start);return seen&&seen>=validFollow!;}).length;
    const accurate=!!validFollow&&!!started&&validFollow>=started&&eligible.length>0&&observed.length===eligible.length;
    return {login,name:String(r.name||login),exp:r.exp==null?null:Math.max(0,Number(r.exp)),watchSeconds:r.watch_seconds==null?null:Math.max(0,Number(r.watch_seconds)),
      messages:Number(r.messages),subMonths:r.sub_months==null?null:Number(r.sub_months),activeSub:subsSnapshot?subs.has(id)||subs.has("login:"+login):null,
      followedAt:validFollow,timeouts:timeoutReady||Number(r.timeouts)>0?Number(r.timeouts):null,
      attendance:accurate?100*attended/eligible.length:null,attended,observedStreams:observed.length,
      eligibleStreams:eligible.length};
  });
  const allowed=new Set(rows.map(r=>r.login));
  return json({ok:true,updatedAt:nowIso(),startedAt:started||null,chatStartedAt:chatStarted||null,extraStartedAt:timeoutReady?(extraStarted||null):null,
    recordedStreams:completed.length,coveredStreams:completed.filter(s=>s.covered===1).length,
    rows,daily:(daily.results||[]).filter(r=>allowed.has(norm(String(r.login))))});
}

async function apiYuraPublicStats(env:Env):Promise<Response> {
  const minimum=10;
  const summary=await getChatSummary(env);
  if(!summary)return json({ok:false,error:"chat_summary_refresh_in_progress"},503);
  const rows=await env.DB.prepare(`
    WITH counts AS (
      SELECT json_extract(value,'$.login') login,json_extract(value,'$.messages') messages FROM json_each(?2)
    ), gamble AS (
      SELECT login,
        SUM(CASE WHEN outcome='win' THEN 1 ELSE 0 END) wins,
        SUM(CASE WHEN outcome='loss' THEN 1 ELSE 0 END) losses
      FROM stats_gamble_all GROUP BY login
    )
    SELECT a.login,a.display_name,a.twitch_user_id,c.messages,a.points,
      sub.months AS sub_months,
      COALESCE((SELECT COUNT(*) FROM stats_viewer_commands v WHERE v.login=a.login),0) AS commands,
      COALESCE((SELECT COUNT(*) FROM stats_viewer_timeouts v WHERE v.login=a.login),0) AS timeouts,
      a.watch_seconds+a.watch_seed_seconds AS watch_seconds,
      COALESCE(g.wins,0) AS wins,COALESCE(g.losses,0) AS losses
    FROM accounts a JOIN counts c ON c.login=a.login COLLATE NOCASE
    LEFT JOIN gamble g ON g.login=a.login
    LEFT JOIN stats_viewer_sub_months sub ON sub.login=a.login
    WHERE c.messages>=?1 AND a.login NOT IN (${RANKING_BOT_LOGINS.map(x=>`'${x}'`).join(',')})
    ORDER BY c.messages DESC,a.login COLLATE NOCASE ASC LIMIT 500`)
    .bind(minimum,JSON.stringify(summary.rows)).all<any>();
  let followers=new Map<string,string>();
  let totalFollowers:number|null=null;
  try {
    const raw=await getMetaValue(env,'community_followers_snapshot_json');
    const snapshot=raw?JSON.parse(raw):[];
    if(Array.isArray(snapshot)){
      for(const row of snapshot){
        const date=String(row?.followed_at||'');
        if(!date||Number.isNaN(Date.parse(date)))continue;
        if(row?.user_id)followers.set('id:'+String(row.user_id),date);
        if(row?.login)followers.set('login:'+norm(String(row.login)),date);
      }
    }
    const countRaw=await getMetaValue(env,'community_followers_total');
    if(countRaw!=='' && Number.isFinite(Number(countRaw)))totalFollowers=Number(countRaw);
  }catch{}
  const totals=await env.DB.prepare(`SELECT
    COALESCE(SUM(CASE WHEN outcome='win' THEN 1 ELSE 0 END),0) wins,
    COALESCE(SUM(CASE WHEN outcome='loss' THEN 1 ELSE 0 END),0) losses
    FROM stats_gamble_all`).first<any>();
  const totalMessages=summary.rows.reduce((sum,row)=>sum+Number(row.messages||0),0);
  const firstChat=summary.rows.map(row=>row.first_chat).filter((v):v is string=>!!v).sort()[0]||null;
  const started=await getMetaValue(env,'stats_started_at_utc');
  const stream=await getMetaValue(env,'stream_live');
  const timeoutReady=(await getMetaValue(env,'stats_timeout_status'))==='enabled';
  const extraTrackedSince=await getMetaValue(env,'stats_extra_started_at_utc');
  const viewers=(rows.results||[]).map((r:any)=>({
    login:String(r.login),name:String(r.display_name||r.login),
    messages:Math.max(0,Number(r.messages)||0),
    points:Math.max(0,Number(r.points)||0),
    watchSeconds:Math.max(0,Number(r.watch_seconds)||0),
    followedAt:followers.get('id:'+String(r.twitch_user_id||'')) ||
      followers.get('login:'+norm(String(r.login))) || null,
    gambleAllWins:Math.max(0,Number(r.wins)||0),
    gambleAllLosses:Math.max(0,Number(r.losses)||0),
    subMonths:r.sub_months==null?null:Number(r.sub_months),
    timeouts:timeoutReady||Number(r.timeouts)>0?Number(r.timeouts):null,
    commands:Number(r.commands)||0
  }));
  return json({schemaVersion:2,minMessages:minimum,updatedAt:nowIso(),extraTrackedSince,timeoutStatus:timeoutReady?"enabled":"unavailable",
    trackedSince:started||firstChat||null,
    source:'YURA Cloud EventSub / YURA follower sync',
    channel:{messages:Math.max(0,totalMessages),eligibleViewers:viewers.length,
      followers:totalFollowers,gambleAllWins:Math.max(0,Number(totals?.wins)||0),
      gambleAllLosses:Math.max(0,Number(totals?.losses)||0),
      streamLive:stream==='1'?true:stream==='0'?false:null},viewers});
}

/* Channel roles from broadcaster OAuth already stored in Y.U.R.A.
   No Twitch login or API tokens are exposed to the public website. */
let cachedChannelRoleSets: {expires:number,vips:Set<string>,moderators:Set<string>,vipStatus:string,modStatus:string,syncedAt:string} | null=null;
async function listTwitchRoleLogins(env:Env, path:string):Promise<Set<string>> {
  const result=new Set<string>();
  let after='';
  for(let page=0;page<100;page++){
    const url=new URL('https://api.twitch.tv/helix/'+path);
    url.searchParams.set('broadcaster_id',String(env.TWITCH_BROADCASTER_ID));
    url.searchParams.set('first','100');
    if(after)url.searchParams.set('after',after);
    const res=await twitchApi(env,url.toString(),{},'broadcaster');
    if(!res.ok)throw Error('Role query denied HTTP '+res.status);
    const json:any=await res.json();
    for(const row of (Array.isArray(json?.data)?json.data:[])){
      if(row?.user_login)result.add('login:'+norm(String(row.user_login)));
      if(row?.user_id)result.add('id:'+String(row.user_id));
    }
    after=String(json?.pagination?.cursor||'');
    if(!after)break;
  }
  return result;
}
async function loadChannelRoles(env:Env) {
  if(cachedChannelRoleSets && cachedChannelRoleSets.expires>Date.now()) return cachedChannelRoleSets;
  const [vip,mod]=await Promise.allSettled([
    listTwitchRoleLogins(env,'channels/vips'),
    listTwitchRoleLogins(env,'moderation/moderators')
  ]);
  const loaded={expires:Date.now()+10*60*1000,
    vips:vip.status==='fulfilled'?vip.value:new Set<string>(),
    moderators:mod.status==='fulfilled'?mod.value:new Set<string>(),
    vipStatus:vip.status==='fulfilled'?'fresh':'unavailable',
    modStatus:mod.status==='fulfilled'?'fresh':'unavailable',
    syncedAt:nowIso()};
  cachedChannelRoleSets=loaded;
  return loaded;
}

// Read-only authoritative state for the existing OBS Raffle overlay.
async function apiRaffleOverlayState(env:Env):Promise<Response>{
  const state=await getYuraRaffleState(env);
  const ends=Date.parse(String(state?.endsAtUtc||""));
  const active=!!(state?.active && Number.isFinite(ends));
  let participants=active?(state?.entries?.length||0):0;
  let lastParticipant=active&&participants?String(state?.entries?.[participants-1]?.display||""):"";
  let stake=0;
  let pool=active?Number(state?.prize||0):0;
  if(active&&state?.mode==="jackpot"&&state.jackpotId){
    stake=Number(state.prize||0);
    const count=await env.DB.prepare(`SELECT COUNT(*) AS n FROM jackpot_entries WHERE session_id=?1`)
      .bind(state.jackpotId).first<{n:number}>();
    const last=await env.DB.prepare(`SELECT display_name FROM jackpot_entries WHERE session_id=?1 ORDER BY joined_at_utc DESC, rowid DESC LIMIT 1`)
      .bind(state.jackpotId).first<{display_name:string}>();
    participants=Math.max(0,Number(count?.n||0));
    lastParticipant=String(last?.display_name||"");
    pool=stake*participants;
  }
  const mode=state?.mode==="single"?"SRAFFLE":state?.mode==="multi"?"RAFFLE":
    state?.mode==="auto"?"AUTORAFFLE":state?.mode==="jackpot"?"JACKPOT":"RAFFLE";
  return new Response(JSON.stringify({ok:true,active,mode,drawId:active?(state?.mode==="jackpot"?String(state.jackpotId??""):String(state?.id??state?.endsAtUtc??"")):"",singleWinner:mode==="JACKPOT"||mode==="SRAFFLE",
    participants,lastParticipant,prize:pool,stake,
    winnerCount:state?.winnerCount||0,endsAtUtc:active?state!.endsAtUtc:null,
    durationSeconds:state?.durationSeconds||60}),
    {headers:{"Content-Type":"application/json; charset=utf-8",
      "Cache-Control":"no-store, max-age=0", "Access-Control-Allow-Origin":"*"}});
}
// Public Pokémon collection with join order and immutable reroll/purchase history.
// First-assignment dates for legacy users are explicitly marked as estimates.
async function apiPokemonCollection(env:Env):Promise<Response> {
  const rows=await env.DB.prepare(`SELECT p.twitch_user_id,p.login,
      COALESCE(NULLIF(a.display_name,''),p.login) AS display_name,
      p.pokemon_id,p.pokemon_name,p.updated_at_utc,
      j.pokemon_id AS first_pokemon_id,j.pokemon_name AS first_pokemon_name,
      j.joined_at_utc,j.estimated AS join_estimated
    FROM pokemon_profiles p
    INNER JOIN pokemon_first_assignments j ON j.twitch_user_id=p.twitch_user_id
    LEFT JOIN accounts a ON a.twitch_user_id=p.twitch_user_id
    WHERE p.pokemon_id BETWEEN 1 AND 1025
    ORDER BY j.joined_at_utc ASC,p.twitch_user_id ASC
    LIMIT 1000`).all<any>();
  const valid=(rows.results||[]).filter((r:any)=>
    /^[a-z0-9_]{2,25}$/.test(norm(String(r.login||''))) &&
    !knownBotLogin(String(r.login||'')));
  const histories=new Map<string,any[]>();
  const discovered=new Map<number,string>();
  const remember=(id:number,name:string) => {
    if(!Number.isInteger(id)||id<1||id>POKEMON_MAX_SPECIES_ID)return;
    const title=formatPokemonName(name);
    if(!discovered.has(id)||(!discovered.get(id)&&title))discovered.set(id,title);
  };
  const byId=new Map<string,any>();
  const items=valid.map((r:any,index:number)=>{
    const id=String(r.twitch_user_id||'');
    const estimated=Number(r.join_estimated||0)!==0;
    const entry:any={
      login:norm(String(r.login)),name:String(r.display_name||r.login),
      pokemonId:Number(r.pokemon_id),pokemonName:formatPokemonName(String(r.pokemon_name||'')),
      updatedAt:String(r.updated_at_utc||''),
      joinedAt:String(r.joined_at_utc||''),
      joinOrder:index+1,joinEstimated:estimated,history:[] as any[],
      slotsUnlocked:1,roster:[{slot:1,pokemonId:Number(r.pokemon_id),pokemonName:formatPokemonName(String(r.pokemon_name||''))}]
    };
    byId.set(id,entry);
    remember(entry.pokemonId,entry.pokemonName);
    const history:any[]=[];
    if(!estimated){
      history.push({pokemonId:Number(r.first_pokemon_id),
        pokemonName:formatPokemonName(String(r.first_pokemon_name||'')),at:String(r.joined_at_utc||''),
        type:'first',approximate:false});
      remember(Number(r.first_pokemon_id),String(r.first_pokemon_name||''));
    }
    histories.set(id,history);
    return entry;
  });
  if(items.length){
    const [unlocks,extraRoster]=await Promise.all([
      env.DB.prepare("SELECT twitch_user_id,slot FROM pokemon_slot_unlocks ORDER BY slot").all<any>(),
      env.DB.prepare("SELECT twitch_user_id,slot,pokemon_id,pokemon_name FROM pokemon_extra_roster ORDER BY slot").all<any>()
    ]);
    for(const row of unlocks.results||[]){
      const entry=byId.get(String(row.twitch_user_id||''));
      if(entry)entry.slotsUnlocked=Math.max(Number(entry.slotsUnlocked||1),Number(row.slot));
    }
    for(const row of extraRoster.results||[]){
      const entry=byId.get(String(row.twitch_user_id||''));
      if(!entry)continue;
      const item={slot:Number(row.slot),pokemonId:Number(row.pokemon_id),
        pokemonName:formatPokemonName(String(row.pokemon_name))};
      entry.roster.push(item);
      remember(item.pokemonId,item.pokemonName);
    }
    // No event IDs, charges, OAuth tokens or user IDs enter the public payload.
    const events=await env.DB.prepare(`SELECT twitch_user_id,pokemon_id,pokemon_name,created_at_utc,event_type
      FROM (
        SELECT twitch_user_id,pokemon_id,pokemon_name,created_at_utc,
          'reroll' AS event_type FROM pokemon_rerolls
        UNION ALL
        SELECT twitch_user_id,pokemon_id,pokemon_name,created_at_utc,
          'purchase' AS event_type FROM pokemon_purchases
        UNION ALL
        SELECT twitch_user_id,pokemon_id,pokemon_name,created_at_utc,
          'slot-roll' AS event_type FROM pokemon_slot_rolls
        UNION ALL
        SELECT twitch_user_id,pokemon_id,pokemon_name,created_at_utc,
          'trade' AS event_type FROM pokemon_trade_history
      )
      ORDER BY created_at_utc ASC,event_type ASC
      LIMIT 10000`).all<any>();
    for(const r of events.results||[]){
      const h=histories.get(String(r.twitch_user_id||''));
      const pokemonId=Number(r.pokemon_id);
      if(!h || !Number.isInteger(pokemonId) || pokemonId<1 || pokemonId>1025)continue;
      remember(pokemonId,String(r.pokemon_name||''));
      h.push({pokemonId,pokemonName:formatPokemonName(String(r.pokemon_name||'')),
        at:String(r.created_at_utc||''),type:String(r.event_type||'reroll'),
        approximate:false});
    }
    for(const [id,entry] of byId){
      const history=histories.get(id)||[];
      const last=history[history.length-1];
      if(!last || last.pokemonId!==entry.pokemonId){
        history.push({pokemonId:entry.pokemonId,pokemonName:entry.pokemonName,
          at:entry.updatedAt,type:'snapshot',approximate:true});
      }
      entry.history=history.slice(-60);
    }
  }
  return json({schemaVersion:4,source:'YURA Cloud',updatedAt:nowIso(),
    count:items.length,entries:items,
    discovered:[...discovered].sort((a,b)=>a[0]-b[0]).map(([pokemonId,pokemonName])=>({pokemonId,pokemonName}))});
}

// Resolve up to 20 Twitch profile pictures with a SINGLE authorized Helix call.
// Cache results at Cloudflare's edge, so public visitors do not cause repeated
// Twitch API requests. No access or refresh tokens are sent to browsers.
async function apiPublicAvatarBatch(req:Request,env:Env):Promise<Response> {
  const raw=new URL(req.url).searchParams.get('logins')||'';
  const logins=[...new Set(raw.split(',').map(norm).filter(x=>
    /^[a-z0-9_]{2,25}$/.test(x) && !knownBotLogin(x)))].sort();
  if(!logins.length || logins.length>20 || raw.length>540)
    return json({error:'Supply 1–20 Twitch logins'},400);
  const cacheUrl=new URL(req.url);
  cacheUrl.pathname='/api/avatars';
  cacheUrl.search='?logins='+encodeURIComponent(logins.join(','));
  const cacheKey=new Request(cacheUrl.toString());
  const cache=(caches as CacheStorage & {default:Cache}).default;
  try { const hit=await cache.match(cacheKey); if(hit)return hit; }catch{}
  const url=new URL('https://api.twitch.tv/helix/users');
  for(const login of logins)url.searchParams.append('login',login);
  try {
    const response=await twitchApi(env,url.toString(),{},'broadcaster');
    if(!response.ok)throw new Error('Twitch Helix HTTP '+response.status);
    const payload:any=await response.json();
    if(!Array.isArray(payload?.data))throw new Error('Twitch Helix invalid payload');
    const entries:Record<string,string>={};
    for(const person of payload.data){
      const login=norm(String(person?.login||''));
      const picture=String(person?.profile_image_url||'');
      if(!logins.includes(login))continue;
      try{
        const target=new URL(picture);
        if(target.protocol==='https:' && /(^|\.)(jtvnw\.net|twitchcdn\.net)$/.test(target.hostname.toLowerCase()))
          entries[login]=target.href;
      }catch{}
    }
    const result=new Response(JSON.stringify({source:'Twitch Helix',avatars:entries}),{
      headers:{'content-type':'application/json; charset=utf-8',
        'access-control-allow-origin':'*',
        'cache-control':'public, max-age=21600'}
    });
    try { await cache.put(cacheKey,result.clone()); }catch{}
    return result;
  }catch(err:any){
    console.warn('Profile avatar batch unavailable',String(err?.message||err));
    return json({error:'Twitch avatars temporarily unavailable'},503);
  }
}

async function apiYuraRanking(env:Env):Promise<Response> {
  await ensureMonthlyLevelProgress(env);
  const month=monthKeyWarsaw();
  const roles=await loadChannelRoles(env);
  const activeVip=await readGainsVip(env);
  const monthlyVipLogin=norm(String(activeVip?.login||''));
  const vipRecordStatus=activeVip && roles.vipStatus==='fresh' ? (hasRole(roles.vips,activeVip.login,activeVip.twitch_user_id)?'granted':'missing') : 'unverified';
  const rows=await env.DB.prepare(`SELECT a.login,a.display_name,a.twitch_user_id,a.points,a.exp,
       m.base_exp, v.status permanent_vip,p.avatar_mode,p.pokemon_id,
       EXISTS(SELECT 1 FROM monthly_vip_exclusions ex WHERE ex.login=a.login) excluded
    FROM accounts a JOIN viewer_chat_qualification q ON q.login=a.login AND q.messages>=5 LEFT JOIN vip_monthly_levels m ON m.month_key=?1 AND m.login=a.login
    LEFT JOIN vip_permanent_awards v ON v.login=a.login
    LEFT JOIN pokemon_profiles p ON p.twitch_user_id=a.twitch_user_id AND p.twitch_user_id<>''
    WHERE a.login<>'' AND (a.twitch_user_id IS NULL OR
      (a.twitch_user_id<>?2 AND a.twitch_user_id<>?3))`)
    .bind(month,String(env.TWITCH_BROADCASTER_ID||''),String(env.TWITCH_BOT_USER_ID||'')).all<any>();
  const bestMonths=await env.DB.prepare(`WITH monthly AS (
      SELECT m.login,m.month_key,MAX(0,CASE WHEN m.month_key=?1 THEN a.exp ELSE m.end_exp END-m.base_exp) AS gain
      FROM vip_monthly_levels m JOIN accounts a ON a.login=m.login
      WHERE m.month_key=?1 OR m.end_exp IS NOT NULL
    ), ranked AS (
      SELECT *,ROW_NUMBER() OVER(PARTITION BY login ORDER BY gain DESC,month_key ASC) AS rn FROM monthly
    ) SELECT login,month_key,gain FROM ranked WHERE rn=1`).bind(month).all<{login:string,month_key:string,gain:number}>();
  const bestByLogin=new Map((bestMonths.results||[]).map(x=>[x.login,x]));
  const entries=(rows.results||[]).filter((r:any)=>!knownBotLogin(String(r.login||''))).map((r:any)=>{
    const login=norm(String(r.login||''));
    const uid=String(r.twitch_user_id||'');
    const mod=roles.modStatus==='fresh' &&
      (roles.moderators.has('login:'+login)||roles.moderators.has('id:'+uid));
    const twitchVip=roles.vipStatus==='fresh' &&
      (roles.vips.has('login:'+login)||roles.vips.has('id:'+uid));
    const monthlyHolder=login===monthlyVipLogin;
    const permanent=!!r.permanent_vip || (twitchVip && !monthlyHolder);
    const exp=Math.max(0,Number(r.exp||0));
    const base=Math.max(0,Number(r.base_exp??exp));
    const level=tibiaLevelForExp(exp),baseLevel=tibiaLevelForExp(base);
    return {login:String(r.login),name:String(r.display_name||r.login),
      points:Math.max(0,Number(r.points||0)),level,gains:Math.max(0,level-baseLevel),
      monthlyExp:Math.max(0,exp-base),baseExp:base,
      startingLevel:baseLevel,exp,hasMonthlyBaseline:r.base_exp!=null,
      topMonth:bestByLogin.get(login)?.month_key??null,topMonthExp:bestByLogin.get(login)?.gain??null,
      avatarMode:r.avatar_mode==='pokemon'?'pokemon':'twitch',
      pokemonId:r.avatar_mode==='pokemon'?Number(r.pokemon_id):null,
      isPermanentVip:permanent,
      isTwitchVip:twitchVip,isModerator:mod,isManagedMonthlyVip:monthlyHolder,
      isMonthlyVipExcluded:!!r.excluded || permanent || mod};
  });
  // Historical GAINS record: compare real monthly EXP deltas from checkpoints.
  // Completed months use frozen end_exp; only the active month uses live EXP.
  // History starts when the monthly checkpoints were introduced, never before.
  const historyKey="ranking_closed_gain_v1_"+month;
  let historicalClosed:any=null;
  const cachedHistory=await getMetaValue(env,historyKey);
  if(cachedHistory){historicalClosed=JSON.parse(cachedHistory);}
  else {
  const history=await env.DB.prepare(`SELECT m.login,m.month_key,
      COALESCE(NULLIF(a.display_name,''),m.login) AS display_name,
      MAX(0,COALESCE(m.end_exp,CASE WHEN m.month_key=?1 THEN a.exp ELSE NULL END)-m.base_exp) AS gain_exp
    FROM vip_monthly_levels m JOIN viewer_chat_qualification q ON q.login=m.login AND q.messages>=5 LEFT JOIN accounts a ON a.login=m.login
    WHERE m.end_exp IS NOT NULL AND m.month_key<>?1
      AND (a.twitch_user_id IS NULL OR (a.twitch_user_id<>?2 AND a.twitch_user_id<>?3))
      AND m.login NOT IN (${RANKING_BOT_LOGINS.map(login=>`'${login}'`).join(',')})
      AND m.login NOT LIKE '%botrix%'
    ORDER BY gain_exp DESC,m.month_key ASC,m.login ASC LIMIT 1`)
    .bind(month,String(env.TWITCH_BROADCASTER_ID||''),String(env.TWITCH_BOT_USER_ID||'')).all<any>();
  historicalClosed=(history.results||[]).find((r:any)=>!knownBotLogin(String(r.login||'')) && Number.isFinite(Number(r.gain_exp))) || null;
  await setMeta(env,historyKey,JSON.stringify(historicalClosed));
  }
  const currentBest=entries.map((e,i)=>e).filter(e=>e.monthlyExp>=0)
    .sort((a,b)=>b.monthlyExp-a.monthlyExp||(a.login<b.login?-1:a.login>b.login?1:0))[0];
  const activeBest=currentBest?{login:currentBest.login,display_name:currentBest.name,month_key:month,gain_exp:currentBest.monthlyExp}:null;
  const historicalBest=historicalClosed&&(!activeBest||Number(historicalClosed.gain_exp)>=activeBest.gain_exp)?historicalClosed:activeBest;
  // Count only completed Twitch VIP grants from the gamble feature.
  // Pending/ungranted draws must NOT increase the public counter.
  const vipWinners=await env.DB.prepare(`SELECT COUNT(*) AS total FROM vip_permanent_awards WHERE status='granted'`).first<any>();
  const records={
    bestMonthlyGain:historicalBest ? {
      login:String(historicalBest.login),name:String(historicalBest.display_name||historicalBest.login),
      month:String(historicalBest.month_key),exp:Math.max(0,Number(historicalBest.gain_exp)||0)
    } : null,
    permanentVipWinners:Math.max(0,Number(vipWinners?.total)||0)
  };
  const vipHistory=await env.DB.prepare("SELECT login,display_name,record_month,record_exp FROM gains_record_vip_history ORDER BY record_exp DESC,record_month DESC LIMIT 100").all<any>();
  return json({schemaVersion:5,viewerTopMonths:true,month,updatedAt:nowIso(),source:'YURA Cloud',records,
    twitchRoles:{status:roles.vipStatus==='fresh'&&roles.modStatus==='fresh'?'fresh':'partial',
      vips:{status:roles.vipStatus,syncedAt:roles.vipStatus==='fresh'?roles.syncedAt:null},
      moderators:{status:roles.modStatus,syncedAt:roles.modStatus==='fresh'?roles.syncedAt:null}},
    gainsVip:{current:activeVip ? {login:activeVip.login,name:activeVip.display_name,recordMonth:activeVip.record_month,recordExp:activeVip.record_exp,status:vipRecordStatus}:null,
      history:(vipHistory.results||[]).map(x=>({login:x.login,name:x.display_name,recordMonth:x.record_month,recordExp:Number(x.record_exp)}))},
    monthlyVip:{current:activeVip ? {login:activeVip.login,name:activeVip.display_name,wonMonth:activeVip.record_month,activeMonth:month,recordExp:activeVip.record_exp,status:vipRecordStatus}:null},
    gains:[...entries].sort((a,b)=>b.monthlyExp-a.monthlyExp||b.gains-a.gains||b.exp-a.exp||a.name.localeCompare(b.name)),
    level:[...entries].sort((a,b)=>b.level-a.level||b.exp-a.exp||a.name.localeCompare(b.name)),
    points:[...entries].sort((a,b)=>b.points-a.points||a.name.localeCompare(b.name)),
    vipOdds:VIP_ALL_ODDS.map(([stake,chance])=>({stake,winPercent:chance,lossPercent:chance/10}))});
}

async function apiCloudRuntimeSettings(_env: Env) {
  // Deprecated compatibility endpoint. Minimal Cloud keeps these features local and
  // deliberately performs no D1 read here.
  return json({
    ok: true,
    local_only: true,
    timers_enabled: false,
    deaths_enabled: false,
    stream_events_enabled: false,
    history_enabled: false,
    timers: 0,
    updated_at_utc: null
  });
}

async function handleCloudRuntimeSettings(_req: Request, _env: Env) {
  // Older Desktop builds may still PUT this endpoint. Accept the call but do not write D1.
  return json({
    ok: true,
    local_only: true,
    timers_enabled: false,
    deaths_enabled: false,
    stream_events_enabled: false,
    history_enabled: false,
    timers: 0,
    updated_at_utc: null
  });
}

async function apiDeathState(env: Env) {
  // Tiny state used only by DEDGE/DEDGES when either command is routed through Cloud.
  // Read every counter in one D1 query so an overlay refresh remains very cheap.
  const rows = await env.DB.prepare("SELECT key,value FROM meta WHERE key IN ('death_state_ready','death_active_counter','death_count_1','death_count_2','death_count_3')").all<{key:string,value:string}>();
  const meta = new Map<string,string>((rows.results ?? []).map(x => [String(x.key), String(x.value ?? "")] as [string,string]));
  const ready = meta.get("death_state_ready") === "1";
  const active = Math.max(1,Math.min(3,Number(meta.get("death_active_counter") ?? 1)||1));
  const counts = [1,2,3].map(i => Math.max(0,Number(meta.get(`death_count_${i}`) ?? 0)||0));
  return json({ok:true,ready,active_counter:active,counts,enabled:true,command_state:true});
}

async function handleDeathState(req: Request, env: Env) {
  if (!await requireBroadcasterToken(req,env)) return json({error:"unauthorized"},401);
  let body:any;
  try { body = await req.json(); } catch { return json({error:"invalid json"},400); }
  const counts = Array.isArray(body?.counts) ? body.counts.slice(0,3).map((x:any)=>Math.max(0,Math.min(999999,Math.trunc(Number(x)||0)))) : [0,0,0];
  while (counts.length<3) counts.push(0);
  const active = Math.max(1,Math.min(3,Math.trunc(Number(body?.activeCounter ?? 1)||1)));
  await env.DB.batch([
    env.DB.prepare("INSERT INTO meta(key,value) VALUES('death_state_ready','1') ON CONFLICT(key) DO UPDATE SET value='1'"),
    env.DB.prepare("INSERT INTO meta(key,value) VALUES('death_active_counter',?1) ON CONFLICT(key) DO UPDATE SET value=excluded.value").bind(String(active)),
    env.DB.prepare("INSERT INTO meta(key,value) VALUES('death_count_1',?1) ON CONFLICT(key) DO UPDATE SET value=excluded.value").bind(String(counts[0])),
    env.DB.prepare("INSERT INTO meta(key,value) VALUES('death_count_2',?1) ON CONFLICT(key) DO UPDATE SET value=excluded.value").bind(String(counts[1])),
    env.DB.prepare("INSERT INTO meta(key,value) VALUES('death_count_3',?1) ON CONFLICT(key) DO UPDATE SET value=excluded.value").bind(String(counts[2]))
  ]);
  return json({ok:true,ready:true,active_counter:active,counts});
}

async function pollCloudTimers(env: Env) {
  if (!await cloudFlag(env,"cloud_timers_enabled",true)) {
    await setMeta(env,"cloud_timers_status","disabled");
    return;
  }
  try {
    const live = (await getMetaValue(env,"stream_live")) === "1";
    const rows = await env.DB.prepare("SELECT id,enabled,name,message,repeat_minutes,only_when_live,min_chat_messages,chat_count,last_sent_utc,updated_at_utc FROM cloud_timers WHERE enabled=1").all<any>();
    const now = Date.now();
    for (const row of rows.results ?? []) {
      const repeatMs = Math.max(1,Number(row.repeat_minutes)||30) * 60000;
      const baseRaw = String(row.last_sent_utc || row.updated_at_utc || "");
      const base = baseRaw ? Date.parse(baseRaw) : now;
      if (Number(row.only_when_live)===1 && !live) {
        await env.DB.prepare("UPDATE cloud_timers SET last_sent_utc=?1,chat_count=0 WHERE id=?2").bind(nowIso(),String(row.id)).run();
        continue;
      }
      if (Number.isFinite(base) && now - base < repeatMs) continue;
      const chatCount = Math.max(0,Number(row.chat_count)||0);
      if (chatCount < Math.max(0,Number(row.min_chat_messages)||0)) continue;
      const message = String(row.message||"").trim();
      if (!message) continue;
      await sendChat(env,message);
      await env.DB.prepare("UPDATE cloud_timers SET last_sent_utc=?1,chat_count=0 WHERE id=?2").bind(nowIso(),String(row.id)).run();
      await logCloudEvent(env,"TIMER","","",String(row.name||row.id));
    }
    await env.DB.batch([
      env.DB.prepare("INSERT INTO meta(key,value) VALUES('cloud_timers_status','ready') ON CONFLICT(key) DO UPDATE SET value='ready'"),
      env.DB.prepare("INSERT INTO meta(key,value) VALUES('cloud_timers_last_run_utc',?1) ON CONFLICT(key) DO UPDATE SET value=excluded.value").bind(nowIso()),
      env.DB.prepare("INSERT INTO meta(key,value) VALUES('cloud_timers_last_error','') ON CONFLICT(key) DO UPDATE SET value='' ")
    ]);
  } catch(e:any) {
    await env.DB.batch([
      env.DB.prepare("INSERT INTO meta(key,value) VALUES('cloud_timers_status','error') ON CONFLICT(key) DO UPDATE SET value='error'"),
      env.DB.prepare("INSERT INTO meta(key,value) VALUES('cloud_timers_last_run_utc',?1) ON CONFLICT(key) DO UPDATE SET value=excluded.value").bind(nowIso()),
      env.DB.prepare("INSERT INTO meta(key,value) VALUES('cloud_timers_last_error',?1) ON CONFLICT(key) DO UPDATE SET value=excluded.value").bind(String(e?.message??e).slice(0,1000))
    ]);
  }
}

async function resolveCloudStreamMetadata(env: Env, broadcasterId: string, login: string) {
  const id = String(broadcasterId || env.TWITCH_BROADCASTER_ID || "").trim();
  const userLogin = String(login || "").trim();

  const readMetadata = async (url: string) => {
    let token = await getAppAccessToken(env);
    const make = (tok: string) => fetch(url, { headers: {
      "Client-Id": env.TWITCH_CLIENT_ID,
      "Authorization": `Bearer ${tok}`
    }});
    let res = await make(token);
    if (res.status === 401) {
      token = await getAppAccessToken(env, true);
      res = await make(token);
    }
    if (!res.ok) return { game: "", title: "" };
    const body:any = await res.json();
    const first = Array.isArray(body?.data) && body.data.length ? body.data[0] : null;
    return {
      game: first?.game_name ? String(first.game_name).trim() : "",
      title: first?.title ? String(first.title).trim() : ""
    };
  };

  // stream.online may arrive before /channels or /streams expose the fresh metadata.
  // Retry briefly inside waitUntil so Discord gets both category and title.
  let best = { game: "", title: "" };
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      if (id) {
        const channel = await readMetadata(`https://api.twitch.tv/helix/channels?broadcaster_id=${encodeURIComponent(id)}`);
        if (channel.game) best.game = channel.game;
        if (channel.title) best.title = channel.title;
        if (best.game && best.title) return best;
      }
      const streamQuery = id
        ? `user_id=${encodeURIComponent(id)}`
        : userLogin ? `user_login=${encodeURIComponent(userLogin)}` : "";
      if (streamQuery) {
        const live = await readMetadata(`https://api.twitch.tv/helix/streams?${streamQuery}`);
        if (!best.game && live.game) best.game = live.game;
        if (!best.title && live.title) best.title = live.title;
        if (best.game && best.title) return best;
      }
    } catch {}
    if (attempt < 3) await new Promise(resolve => setTimeout(resolve, 1000 + attempt * 750));
  }
  return best;
}

async function handleCloudStreamOnline(env: Env, event:any) {
  const startedAt = String(event?.started_at ?? nowIso());
  await env.DB.batch([
    accrualStreamStart(env,startedAt),
    env.DB.prepare("INSERT INTO meta(key,value) VALUES('stream_live','1') ON CONFLICT(key) DO UPDATE SET value='1'"),
    env.DB.prepare("INSERT INTO meta(key,value) VALUES('stream_started_at_utc',?1) ON CONFLICT(key) DO UPDATE SET value=excluded.value").bind(startedAt),
    env.DB.prepare("INSERT INTO meta(key,value) VALUES('cloud_stream_last_event_utc',?1) ON CONFLICT(key) DO UPDATE SET value=excluded.value").bind(nowIso())
  ]);
  if (!await cloudFlag(env,"cloud_stream_events_enabled",true)) return;
  const login = String(event?.broadcaster_user_login ?? "").trim();
  const display = String(event?.broadcaster_user_name ?? login).trim();
  await logCloudEvent(env,"STREAM_ONLINE",login,display,"stream online");
  if ((await getMetaValue(env,"discord_stream_start_enabled")) !== "1") return;
  const channelId = (await getMetaValue(env,"discord_stream_channel_id")).trim();
  if (!channelId || !env.DISCORD_BOT_TOKEN) return;
  const metadata = await resolveCloudStreamMetadata(env, String(event?.broadcaster_user_id ?? ""), login);
  const game = metadata.game || "brak kategorii";
  const title = metadata.title || "";
  const url = login ? `https://www.twitch.tv/${login}` : "https://www.twitch.tv/";
  const template = (await getMetaValue(env,"discord_stream_start_message")).trim() || "🔴 **{display} JEST LIVE!**\n🎮 Wbijaj na stream: {url}";
  const hasTitlePlaceholder = /\{title\}|%title%/i.test(template);
  let message = template
    .replace(/\{display\}/gi,display||login)
    .replace(/\{login\}/gi,login)
    .replace(/\{url\}/gi,url)
    .replace(/\{game\}/gi,game)
    .replace(/%game%/gi,game)
    .replace(/\{title\}/gi,title)
    .replace(/%title%/gi,title);
  if (!hasTitlePlaceholder && title) message = message.trimEnd() + `\n📝 **${title}**`;
  await sendDiscordLeaveMessage(env,channelId,message);
}

async function handleCloudStreamOffline(env: Env, event:any) {
  // Flush the final partial presence window immediately on Twitch stream.offline.
  await flushPresenceOnStreamEnd(env);
  await env.DB.batch([
    accrualStreamEnd(env,nowIso()),
    env.DB.prepare("INSERT INTO meta(key,value) VALUES('stream_live','0') ON CONFLICT(key) DO UPDATE SET value='0'"),
    env.DB.prepare("INSERT INTO meta(key,value) VALUES('stream_started_at_utc','') ON CONFLICT(key) DO UPDATE SET value=''"),
    env.DB.prepare("INSERT INTO meta(key,value) VALUES('presence_count','0') ON CONFLICT(key) DO UPDATE SET value='0'"),
    env.DB.prepare("INSERT INTO meta(key,value) VALUES('cloud_stream_last_event_utc',?1) ON CONFLICT(key) DO UPDATE SET value=excluded.value").bind(nowIso())
  ]);
  if (await cloudFlag(env,"cloud_stream_events_enabled",true))
    await logCloudEvent(env,"STREAM_OFFLINE",String(event?.broadcaster_user_login??""),String(event?.broadcaster_user_name??""),"stream offline");
}

async function apiCloudDashboard(req: Request, env: Env) {
  const url = new URL(req.url);
  const fromRaw = String(url.searchParams.get("from") || "").trim();
  const toRaw = String(url.searchParams.get("to") || nowIso());
  const metric = String(url.searchParams.get("metric") || "CHAT").toUpperCase();
  const buckets = Math.max(2,Math.min(24,Math.trunc(Number(url.searchParams.get("buckets")||7)||7)));
  const toMs = Date.parse(toRaw);
  if (!Number.isFinite(toMs)) return json({error:"invalid range"},400);

  const type = metric === "FOLLOW" ? "FOLLOW" : metric === "SUBS" ? "SUBS" : "CHAT";
  let fromMs = Date.parse(fromRaw);
  if (!fromRaw || !Number.isFinite(fromMs)) {
    const earliest = type === "CHAT"
      ? await env.DB.prepare("SELECT MIN(created_at_utc) AS t FROM cloud_events WHERE event_type='CHAT'").first<any>()
      : await env.DB.prepare("SELECT MIN(created_at_utc) AS t FROM cloud_events WHERE event_type=?1 AND amount>0").bind(type).first<any>();
    fromMs = earliest?.t ? Date.parse(String(earliest.t)) : toMs - 86400000;
  }
  if (!Number.isFinite(fromMs) || fromMs >= toMs) fromMs = toMs - 3600000;

  const rangeFrom = new Date(fromMs).toISOString();
  const rangeTo = new Date(toMs).toISOString();
  if (type !== "CHAT") {
    const rows = await env.DB.prepare("SELECT created_at_utc FROM cloud_events WHERE event_type=?1 AND amount>0 AND created_at_utc>=?2 AND created_at_utc<?3 ORDER BY created_at_utc").bind(type,rangeFrom,rangeTo).all<any>();
    const counts = Array(buckets).fill(0);
    for (const r of rows.results ?? []) {
      const t=Date.parse(String(r.created_at_utc));
      const i=Math.max(0,Math.min(buckets-1,Math.floor((t-fromMs)/(toMs-fromMs)*buckets)));
      counts[i]++;
    }
    return json({ok:true,metric:type,total:(rows.results??[]).length,trend:counts,from_utc:rangeFrom,to_utc:rangeTo});
  }

  const count = await env.DB.prepare("SELECT COUNT(*) AS messages,COUNT(DISTINCT user_login) AS chatters FROM cloud_events WHERE event_type='CHAT' AND created_at_utc>=?1 AND created_at_utc<?2").bind(rangeFrom,rangeTo).first<any>();
  const commandCount = await env.DB.prepare("SELECT COUNT(*) AS c FROM cloud_events WHERE event_type='COMMAND' AND created_at_utc>=?1 AND created_at_utc<?2").bind(rangeFrom,rangeTo).first<any>();
  const topCommands = await env.DB.prepare("SELECT detail AS label,COUNT(*) AS c FROM cloud_events WHERE event_type='COMMAND' AND created_at_utc>=?1 AND created_at_utc<?2 GROUP BY detail ORDER BY c DESC,label LIMIT 5").bind(rangeFrom,rangeTo).all<any>();
  const topChatters = await env.DB.prepare("SELECT COALESCE(NULLIF(display_name,''),user_login) AS label,COUNT(*) AS c FROM cloud_events WHERE event_type='CHAT' AND created_at_utc>=?1 AND created_at_utc<?2 GROUP BY user_login,display_name ORDER BY c DESC,label LIMIT 5").bind(rangeFrom,rangeTo).all<any>();
  const chatRows = await env.DB.prepare("SELECT created_at_utc FROM cloud_events WHERE event_type='CHAT' AND created_at_utc>=?1 AND created_at_utc<?2 ORDER BY created_at_utc").bind(rangeFrom,rangeTo).all<any>();
  const trend = Array(buckets).fill(0);
  for (const r of chatRows.results ?? []) {
    const t=Date.parse(String(r.created_at_utc));
    const i=Math.max(0,Math.min(buckets-1,Math.floor((t-fromMs)/(toMs-fromMs)*buckets)));
    trend[i]++;
  }
  return json({ok:true,metric:"CHAT",messages:Math.max(0,Number(count?.messages)||0),commands:Math.max(0,Number(commandCount?.c)||0),unique_chatters:Math.max(0,Number(count?.chatters)||0),top_commands:(topCommands.results??[]).map((x:any)=>({label:String(x.label||""),value:String(x.c||0)})),top_chatters:(topChatters.results??[]).map((x:any)=>({label:String(x.label||""),value:String(x.c||0)})),trend,from_utc:rangeFrom,to_utc:rangeTo});
}

async function requireBroadcasterToken(req: Request, env: Env) {
  const header = req.headers.get("authorization") ?? "";
  const token = header.replace(/^Bearer\s+/i, "").trim();
  if (!token) return false;
  try {
    const res = await fetch("https://id.twitch.tv/oauth2/validate", { headers:{"Authorization":`OAuth ${token}`} });
    if (!res.ok) return false;
    const body:any = await res.json();
    return String(body?.user_id ?? "") === String(env.TWITCH_BROADCASTER_ID);
  } catch { return false; }
}

async function handleCommandSettings(req: Request, env: Env) {
  if (!await requireBroadcasterToken(req,env)) return json({error:"unauthorized"},401);
  let body:any;
  try { body = await req.json(); } catch { return json({error:"invalid json"},400); }
  const defaults = defaultCommandSettings(env);
  const previous = await loadCommandSettings(env); // Preserve Jackpot duration when older Desktop builds omit it.
  const clean:any = { masterEnabled: typeof body?.masterEnabled === "boolean" ? body.masterEnabled : true };
  clean.customCommands = Array.isArray(body?.customCommands)
    ? body.customCommands.slice(0,100).map((src:any,index:number) => ({
        id: String(src?.id ?? `custom-${index}`).slice(0,80),
        enabled: typeof src?.enabled === "boolean" ? src.enabled : true,
        aliases: normalizeAliases(src?.aliases, ""),
        message: String(src?.message ?? "").slice(0,500),
      ...(src?.zakoleRange != null ? {zakoleRange:normalizeZakoleRange(src.zakoleRange)} : {}),
        userCooldown: Math.max(0,Math.min(3600,Math.trunc(Number(src?.userCooldown ?? 0)||0))),
        globalCooldown: Math.max(0,Math.min(3600,Math.trunc(Number(src?.globalCooldown ?? 0)||0))),
        permission: normalizePermission(src?.permission, "EVERYONE"),
        alwaysOnline: typeof src?.alwaysOnline === "boolean" ? src.alwaysOnline : true,
        streamOn: typeof src?.streamOn === "boolean" ? src.streamOn : true,
        onlyWhenLive: typeof src?.onlyWhenLive === "boolean" ? src.onlyWhenLive : false
      })).filter((x:any) => x.aliases && x.message)
    : [];
  for (const key of Object.keys(defaults)) {
    const base = defaults[key];
    const src = body?.[key] ?? {};
    clean[key] = {
      enabled: typeof src.enabled === "boolean" ? src.enabled : base.enabled,
      alwaysOnline: typeof src.alwaysOnline === "boolean" ? src.alwaysOnline : base.alwaysOnline,
      streamOn: typeof src.streamOn === "boolean" ? src.streamOn : base.streamOn,
      aliases: normalizeAliases(src.aliases,base.aliases),
      permission: normalizePermission(src.permission,base.permission),
      userCooldown: Math.max(0,Math.min(3600,Math.trunc(Number(src.userCooldown ?? base.userCooldown)||0))),
      globalCooldown: Math.max(0,Math.min(3600,Math.trunc(Number(src.globalCooldown ?? base.globalCooldown)||0)))
    };
    if (key === "gamble") {
      clean[key].winPercent = Math.max(0,Math.min(100,Number(src.winPercent ?? base.winPercent ?? 50)||0));
      clean[key].critWinPercent = Math.max(0,Math.min(100-clean[key].winPercent,Number(src.critWinPercent ?? base.critWinPercent ?? 1)||0));
    }
    if (key === "raffle" || key === "sraffle" || key === "jackpot") {
      clean[key].defaultDurationSeconds = Math.max(5,Math.min(3600,Math.trunc(Number(src.defaultDurationSeconds ?? (key === "jackpot" ? previous.jackpot?.defaultDurationSeconds : base.defaultDurationSeconds) ?? 60)||60)));
      clean[key].joinConfirmation = typeof src.joinConfirmation === "boolean" ? src.joinConfirmation : (base.joinConfirmation ?? true);
      clean[key].warning20Seconds = typeof src.warning20Seconds === "boolean" ? src.warning20Seconds : (base.warning20Seconds ?? true);
    }
  }
  await setMeta(env,"command_settings_json",JSON.stringify(clean));
  if(Array.isArray(body?.statsCommandAliases)){
    const aliases=[...new Set<string>(body.statsCommandAliases.map((x:unknown)=>String(x).trim().toLowerCase()).filter((x:string)=>/^![a-z0-9_]{1,60}$/.test(x)))].slice(0,1000);
    await setMeta(env,"stats_command_aliases_json",JSON.stringify(aliases));
  }
  return json({ok:true,updated_at_utc:nowIso()});
}

function requireAdmin(req: Request, env: Env) {
  const header = req.headers.get("authorization") ?? "";
  return Boolean(env.ADMIN_KEY) && header === `Bearer ${env.ADMIN_KEY}`;
}

async function handleAdminImport(req: Request, env: Env) {
  if (!requireAdmin(req, env)) return json({error:"unauthorized"},401);
  const body:any = await req.json();
  const rows:any[] = Array.isArray(body?.entries) ? body.entries : [];
  const statements = rows.slice(0,5000).map(r => {
    const login = norm(String(r.login ?? ""));
    const now = nowIso();
    return env.DB.prepare(`INSERT INTO accounts(login,twitch_user_id,display_name,points,watch_seconds,watch_seed_seconds,created_at_utc,last_write_utc)
      VALUES(?1,?2,?3,?4,0,?5,?6,?6)
      ON CONFLICT(login) DO UPDATE SET twitch_user_id=CASE WHEN excluded.twitch_user_id<>'' THEN excluded.twitch_user_id ELSE accounts.twitch_user_id END,
      display_name=excluded.display_name,points=excluded.points,watch_seed_seconds=MAX(accounts.watch_seed_seconds,excluded.watch_seed_seconds),last_write_utc=excluded.last_write_utc`)
      .bind(login,String(r.twitch_user_id??""),String(r.display_name??login),Math.max(0,Math.trunc(Number(r.points??0))),Math.max(0,Math.trunc(Number(r.watch_seconds??0))),now);
  });
  if (statements.length) await env.DB.batch(statements);
  return json({ ok:true, imported:statements.length });
}


async function handleAdminOauth(req: Request, env: Env) {
  if (!requireAdmin(req, env)) return json({error:"unauthorized"},401);
  const body:any = await req.json();
  // Legacy Desktop export must not reintroduce a shared broadcaster refresh.
  // An operator must use the dedicated grant endpoint, which validates ownership.
  if(body?.broadcaster) return json({error:"Legacy broadcaster seeding disabled; use separate CLOUD AUTH"},409);
  const now = nowIso();
  const stmts = [];
  for (const kind of ["bot"] as const) {
    const x = body?.[kind];
    if (!x) continue;
    const access = String(x.access_token ?? "");
    const refresh = String(x.refresh_token ?? "");
    if (!refresh) continue;
    const expiresAt = x.expires_at_utc ? String(x.expires_at_utc) : "";
    stmts.push(env.DB.prepare(`INSERT INTO oauth_tokens(kind,access_token,refresh_token,expires_at_utc,updated_at_utc) VALUES(?1,?2,?3,?4,?5)
      ON CONFLICT(kind) DO UPDATE SET access_token=excluded.access_token,refresh_token=excluded.refresh_token,expires_at_utc=excluded.expires_at_utc,updated_at_utc=excluded.updated_at_utc`)
      .bind(kind,access,refresh,expiresAt,now));
  }
  if (stmts.length) await env.DB.batch(stmts);
  return json({ok:true,stored:stmts.length});
}

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(req.url);
    const scope=usageScope(env,usageRoute(url.pathname),1);
    env=scope.env;
    const nativeCtx=ctx;
    const pending:Promise<unknown>[]=[];
    ctx=new Proxy(nativeCtx,{get(target,key){
      if(key==="waitUntil")return (promise:Promise<unknown>)=>{pending.push(promise);target.waitUntil(promise);};
      const value=Reflect.get(target,key,target);
      return typeof value==="function"?value.bind(target):value;
    }});
    try {
    return await (async ():Promise<Response> => {
    if (req.method === "OPTIONS") return new Response(null,{status:204,headers:{"access-control-allow-origin":"*","access-control-allow-headers":"authorization,content-type"}});
    if (url.pathname === "/discord/interactions" && req.method === "POST") return discordOnboardingInteraction(req,env,ctx);
    if (url.pathname === "/api/admin/discord-self-roles" && ["GET","PUT","POST"].includes(req.method)) {
      if (!requireAdmin(req,env) && !await requireBroadcasterToken(req,env))
        return json({error:"unauthorized"},401);
      return selfRolePanelAdmin(req,env);
    }
    if (url.pathname === "/api/admin/discord-onboarding") {
      if (!requireAdmin(req,env) && !await requireBroadcasterToken(req,env)) return json({error:"unauthorized"},401);
      return discordOnboardingAdmin(req,env,()=>loadDiscordTwitchVips(env));
    }
    if (url.pathname === "/api/admin/discord-auto-roles" && ["GET","PUT","POST"].includes(req.method)) {
      if (!requireAdmin(req,env) && !await requireBroadcasterToken(req,env)) return json({error:"unauthorized"},401);
      try {
        if(req.method==="GET")return json(await getDiscordAutoRoles(env));
        if(req.method==="PUT")return json(await saveDiscordAutoRoles(env,await req.json()));
        const result=await syncDiscordAutoRoles(env);
        if(result.status==="error")return json({ok:false,...result,error:result.errors.join(" | ")},502);
        return json({ok:true,...result});
      }catch(e:any){return json({ok:false,error:String(e?.message??e).slice(0,300)},502);}
    }
    if (url.pathname === "/api/admin/fc-linkshell" && (req.method==="GET"||req.method==="POST")) {
      if (!requireAdmin(req,env) && !await requireBroadcasterToken(req,env)) return json({error:"unauthorized"},401);
      if(req.method==="GET")return json({ok:true,last_sync:await getDiscordAutoRoles(env)});
      try{return json({ok:true,...await syncDiscordAutoRoles(env)});}
      catch(e:any){return json({ok:false,error:String(e?.message??e).slice(0,300),last_sync:await fcLinkshellStatus(env)},502);}
    }
    if (url.pathname === "/api/admin/ffxiv-news") {
      if (!requireAdmin(req,env) && !await requireBroadcasterToken(req,env)) return json({error:"unauthorized"},401);
      return ffxivNewsAdmin(req,env);
    }
    if (url.pathname === "/health") {
      try {
        // Probe one existing indexed meta row. SELECT 1 reads zero physical rows
        // and can succeed while the account's row read quota blocks real queries.
        const probe=await env.DB.prepare("SELECT value FROM meta WHERE key='viewer_analytics_started_at'").first<{value:string}>();
        if(!probe?.value)throw new Error("D1 viewer analytics schema not initialized");
        return json({ ok:true, service:"YURA Cloud", version:CLOUD_VERSION, mode:"minimal", message:"READY" });
      } catch (e:any) {
        return json({ ok:false, service:"YURA Cloud", version:CLOUD_VERSION, mode:"minimal", message:`D1 unavailable: ${String(e?.message ?? e)}` }, 503);
      }
    }
    if (url.pathname === "/api/status" && req.method === "GET") return json(await cloudStatus(env));
    if (url.pathname === "/api/accounts" && req.method === "GET") return readSharedSnapshot(env,"accounts",()=>apiAccounts(env));
    if (url.pathname === "/api/accrual-history" && req.method === "GET") return apiAccrualHistory(req,env);
    if (url.pathname === "/api/points-rates" && (req.method === "GET" || req.method === "PUT")) return handlePointsRates(req,env);
    if (url.pathname === "/api/exp-settings" && req.method === "GET") return apiExpSettings(env);
    if (url.pathname === "/api/public-rewards" && req.method === "GET") return apiPublicRewardRules(env);
    if (url.pathname === "/api/exp-settings" && req.method === "PUT") return handleExpSettings(req,env);
    if (url.pathname === "/api/points-blacklist" && req.method === "PUT") return handlePointsBlacklist(req,env);
    if (url.pathname === "/api/points-reset" && req.method === "POST") return handlePointsReset(req,env);
    if (url.pathname === "/api/leaderboard-revision" && req.method === "GET") return readSharedSnapshot(env,"leaderboard_revision",()=>apiLeaderboardRevision(env));
    if (url.pathname === "/api/leaderboard" && req.method === "GET") return readSharedSnapshot(env,"leaderboard",()=>apiLeaderboard(env));
    if (url.pathname === "/api/viewer-analytics" && req.method === "GET") return apiViewerAnalytics(req,env);
    if (url.pathname === "/api/points-stats" && req.method === "GET") return apiPointHistoryStats(req,env);
    if (url.pathname === "/api/ranking" && req.method === "GET") return readSharedSnapshot(env,"ranking",()=>apiYuraRanking(env));
    if (url.pathname === "/api/raffle/public" && req.method === "GET") return apiRaffleOverlayState(env);
    if (url.pathname === "/api/pokemon/collection" && req.method === "GET") return apiPokemonCollection(env);
    if (url.pathname === "/api/pokemon/market/history" && req.method === "GET") return apiPokemonMarketHistory(env);
    if (url.pathname === "/api/pokemon/market" && req.method === "GET") return apiPokemonMarket(env);
    if (url.pathname === "/api/avatars" && req.method === "GET") return apiPublicAvatarBatch(req,env);
    if (url.pathname === "/api/public-stats" && req.method === "GET") return readSharedSnapshot(env,"public_stats",()=>apiYuraPublicStats(env));
    if (url.pathname === "/api/levels-revision" && req.method === "GET") return readSharedSnapshot(env,"levels_revision",()=>apiLevelsRevision(env));
    if (url.pathname === "/api/levels" && req.method === "GET") return readSharedSnapshot(env,"levels",()=>apiLevels(env));
    if (url.pathname === "/api/discord-member-check" && req.method === "POST") return handleDiscordMemberCheck(req,env);
    if (url.pathname === "/api/command-settings" && req.method === "PUT") return handleCommandSettings(req,env);
    if (url.pathname === "/api/discord-member-leave-settings" && req.method === "PUT") return handleDiscordMemberLeaveSettings(req,env);
    if (url.pathname === "/api/oauth-sync" && req.method === "PUT") return handleBroadcasterOauthSync(req,env);
    if (url.pathname === "/api/oauth-cloud-grant" && (req.method === "GET" || req.method === "PUT")) return handleDedicatedCloudOauth(req,env);
    if (url.pathname === "/api/community-watch-settings" && req.method === "PUT") return handleCommunityWatchSettings(req,env);
    if (url.pathname === "/api/cloud-runtime-settings" && req.method === "GET") return apiCloudRuntimeSettings(env);
    if (url.pathname === "/api/cloud-runtime-settings" && req.method === "PUT") return handleCloudRuntimeSettings(req,env);
    if (url.pathname === "/api/death-state" && req.method === "GET") return apiDeathState(env);
    if (url.pathname === "/api/death-state" && req.method === "PUT") return handleDeathState(req,env);
    if (url.pathname === "/api/dashboard" && req.method === "GET") return apiCloudDashboard(req,env);
    if (url.pathname === "/api/admin/import" && req.method === "POST") return handleAdminImport(req,env);
    if (url.pathname === "/api/admin/oauth" && req.method === "POST") return handleAdminOauth(req,env);
    if (url.pathname === "/api/admin/register-eventsub" && req.method === "POST") {
      if (!requireAdmin(req,env)) return json({error:"unauthorized"},401);
      const repaired = await ensureEventSub(env, env.CLOUD_PUBLIC_URL || url.origin);
      return json(repaired, repaired.ok ? 200 : 502);
    }
    if (url.pathname === "/eventsub" && req.method === "POST") {
      const body = await req.text();
      if (!await verifyEventSub(req,env,body)) return new Response("bad signature",{status:403});
      const kind = req.headers.get("Twitch-Eventsub-Message-Type") ?? "";
      const payload:any = JSON.parse(body);
      if (kind === "webhook_callback_verification") {
        const challenge = String(payload.challenge ?? "");
        return new Response(challenge,{status:200,headers:{"content-type":"text/plain; charset=utf-8","content-length":String(enc.encode(challenge).byteLength)}});
      }
      if (kind === "revocation") {
        const subType = String(payload?.subscription?.type ?? "");
        const status = String(payload?.subscription?.status ?? "revoked");
        if(subType==="channel.ban") ctx.waitUntil(setMeta(env,"stats_timeout_status","unavailable"));
        if (subType === "channel.chat.message")
          ctx.waitUntil(env.DB.batch([
            env.DB.prepare("INSERT INTO meta(key,value) VALUES('eventsub_chat_status',?1) ON CONFLICT(key) DO UPDATE SET value=excluded.value").bind(status),
            env.DB.prepare("INSERT INTO meta(key,value) VALUES('eventsub_last_error',?1) ON CONFLICT(key) DO UPDATE SET value=excluded.value").bind(`revoked:${status}`)
          ]));
        return new Response("ok",{status:202});
      }
      if (kind === "notification" && payload?.subscription?.type === "channel.chat.message") {
        ctx.waitUntil((async () => {
          try{await setMeta(env, "eventsub_last_chat_utc", nowIso());}
          catch(e){console.warn("Chat timestamp unavailable",safeRuntimeError(e));}
          try{await handleChatMessage(env,payload.event as TwitchChatEvent);}
          catch(e){await rememberRuntimeError(env,"chat_command_last_error",e);console.error("Chat handler failed",safeRuntimeError(e));}
        })());
        return new Response("ok",{status:202});
      }
      if(kind==="notification"&&payload?.subscription?.type==="channel.ban"){
        ctx.waitUntil(recordViewerTimeout(env,payload.event,req.headers.get("Twitch-Eventsub-Message-Id")||"").catch(e=>console.warn("Timeout statistics unavailable",safeRuntimeError(e))));
        return new Response("ok",{status:202});
      }
      if(kind==="notification"&&payload?.subscription?.type==="channel.subscription.message"){
        const ev=payload.event||{};
        ctx.waitUntil(recordViewerSubMonths(env,norm(String(ev.user_login||"")),String(ev.user_id||""),ev.cumulative_months).catch(e=>console.warn("Sub statistics unavailable",safeRuntimeError(e))));
        return new Response("ok",{status:202});
      }
      if (kind === "notification" && payload?.subscription?.type === "stream.online") {
        ctx.waitUntil(handleCloudStreamOnline(env,payload?.event ?? {}));
        return new Response("ok",{status:202});
      }
      if (kind === "notification" && payload?.subscription?.type === "stream.offline") {
        ctx.waitUntil(handleCloudStreamOffline(env,payload?.event ?? {}));
        return new Response("ok",{status:202});
      }
      return new Response("ok",{status:202});
    }
    return json({ service:"YURA Cloud", version:CLOUD_VERSION, endpoints:["/health","/api/status","/api/accounts","/api/points-reset","/api/leaderboard-revision","/api/leaderboard","/api/levels-revision","/api/levels","/api/discord-member-check","/api/command-settings","/api/discord-member-leave-settings","/api/oauth-sync","/api/community-watch-settings","/api/cloud-runtime-settings","/api/death-state","/api/dashboard","/eventsub"] });
    })();
    } finally { nativeCtx.waitUntil(Promise.allSettled(pending).then(()=>scope.finish())); }
  },
  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext) {
    const vipSyncAt=new Date(_controller.scheduledTime);
    ctx.waitUntil(measureUsage(env,"POKEMON MARKET RECOVERY",0,env=>processPokemonTrades(env)).catch(e=>console.warn("Pokemon market recovery",String(e))));
    // FFXIV sources are checked once at 10:00 Europe/Warsaw (DST-aware).
    // Independent waitUntil: news outages cannot block stream/presence cron jobs.
    ctx.waitUntil(measureUsage(env,"FFXIV NEWS",0,env=>scheduleFfxivNews(env,vipSyncAt)).catch(e=>console.warn("FFXIV News:",String(e))));
    // Existing panel buttons remain event-driven; only missing-panel recovery is periodic.
    if(vipSyncAt.getUTCMinutes()%15===0)
      ctx.waitUntil(measureUsage(env,"DISCORD SELF ROLES",0,env=>ensureSelfRolePanel(env)).catch(e=>console.warn("Self roles:",String(e))));
    if(vipSyncAt.getUTCHours()===3 && vipSyncAt.getUTCMinutes()===0) ctx.waitUntil(measureUsage(env,"DISCORD VIP SYNC",0,env=>syncDiscordVips(env,()=>loadDiscordTwitchVips(env))).catch(e=>console.warn("Discord VIP sync:",String(e))));
    // Five-minute fail-closed FC Linkshell role AND gate (XIV + FC -> FC XIV).
    // Independent of Desktop, FFXIV feeds and the once-daily Twitch VIP sync.
    if(vipSyncAt.getUTCMinutes()%5===2)
      ctx.waitUntil(measureUsage(env,"DISCORD AUTO ROLES",0,env=>syncDiscordAutoRoles(env)).catch(e=>console.warn("Discord automatic roles:",String(e))));
    ctx.waitUntil((async () => {
      // Presence must run independently of failed raffle notices and EventSub
      // maintenance. Keep the existing single sample and 10-minute flush.
      const scheduledAt = new Date(_controller.scheduledTime);
      await measureUsage(env,"VIEWER PRESENCE",0,async env=>{
      try{
        await samplePresence(env, scheduledAt.getUTCMinutes() % PRESENCE_INTERVAL_MINUTES === 0);
        if(await getMetaValue(env,"presence_last_error"))await setMeta(env,"presence_last_error","");
      }catch(e){await rememberRuntimeError(env,"presence_last_error",e);console.warn("Presence failed",safeRuntimeError(e));}
      });
      const base = (env.CLOUD_PUBLIC_URL || "").trim();
      if (base) await measureUsage(env,"EVENTSUB MAINTENANCE",0,async env=>{
        try {
          const status=await env.DB.prepare("SELECT key,value FROM meta WHERE key IN ('eventsub_chat_status','eventsub_last_check_utc')").all<{key:string;value:string}>();
          const meta=new Map((status.results??[]).map(x=>[x.key,x.value]));
          const age=Date.now()-Date.parse(meta.get("eventsub_last_check_utc")??"");
          const healthy=meta.get("eventsub_chat_status")==="enabled";
          // Preserve fast repair of missing/failed/pending subscriptions. A healthy
          // subscription does not require a full Twitch enumeration every minute.
          if(!healthy||!Number.isFinite(age)||age>=15*60000) await ensureEventSub(env, base);
        }
        catch (e:any) {
          try{await env.DB.batch([
            env.DB.prepare("INSERT INTO meta(key,value) VALUES('eventsub_chat_status','error:check-failed') ON CONFLICT(key) DO UPDATE SET value=excluded.value"),
            env.DB.prepare("INSERT INTO meta(key,value) VALUES('eventsub_last_check_utc',?1) ON CONFLICT(key) DO UPDATE SET value=excluded.value").bind(nowIso()),
            env.DB.prepare("INSERT INTO meta(key,value) VALUES('eventsub_last_error',?1) ON CONFLICT(key) DO UPDATE SET value=excluded.value").bind(safeRuntimeError(e))
          ]);}catch(diag){console.warn("EventSub diagnostic unavailable",safeRuntimeError(diag));}
        }
      });
      // A failure in a notification must not prevent unrelated recovery work.
      await measureUsage(env,"RAFFLE MANAGEMENT",0,async env=>{
        try{await warnYuraRaffleIfDue(env);}catch(e){console.warn("Raffle warning",safeRuntimeError(e));}
        try{await finishYuraRaffleIfDue(env);}catch(e){console.warn("Raffle finish",safeRuntimeError(e));}
      });
      await measureUsage(env,"JACKPOT RECOVERY",0,env=>recoverJackpots(env));
      if (scheduledAt.getUTCMinutes() === 0) await measureUsage(env,"GAINS RECORD VIP & EXP",0,async env=>{
        // EXP writers independently initialize the monthly baseline before awarding XP.
        await ensureMonthlyLevelProgress(env);
        await syncGainsRecordVip(env);
        const pending=await env.DB.prepare(`SELECT login FROM vip_permanent_awards WHERE status='pending' ORDER BY created_at_utc LIMIT 5`).all<{login:string}>();
        for (const row of pending.results||[]) await tryGrantPendingPermanentVip(env,row.login);
      });

      // One automatic social job only: a combined Followers + Subs + Discord report.
      // Evaluate only on the top of each UTC hour; the report itself is guarded to once / 24h.
      if (scheduledAt.getUTCMinutes() === 0)
        await measureUsage(env,"COMMUNITY WATCH",0,env=>pollCloudCommunityChanges(env));
    })());
  }
};
