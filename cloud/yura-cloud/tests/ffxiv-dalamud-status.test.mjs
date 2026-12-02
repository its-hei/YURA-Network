import test from "node:test";
import assert from "node:assert/strict";
import {classifyDalamudAnnouncement,parseFollowedDalamudMessages,confirmedPatch758Announcement} from "../src/ffxiv-dalamud-status.ts";
const guild="911111111111111111",channel="922222222222222222",
  sourceGuild="933333333333333333",sourceChannel="944444444444444444";
const now=Date.UTC(2026,10,22,18);
const official=(id,content,date=now-60000,author="KazWolfe")=>({
  id,webhook_id:"955555555555555555",
  content,timestamp:new Date(date).toISOString(),
  author:{username:author,bot:true},
  message_reference:{guild_id:sourceGuild,channel_id:sourceChannel,message_id:id}
});
test("KazWolfe restoration announcement is recognized, without inventing an ETA",()=>{
  const id="966666666666666666";
  const input=[{id:"977777777777777777",timestamp:new Date(now).toISOString(),
      author:{username:"Y.U.R.A.",bot:true},content:"Stable 15.0.4.1"},
    official(id,"**Patch 7.58 - Dalamud Updated**\n"+
      "The game servers are back, the plugins are back, weekly reset has happened.")];
  const r=parseFollowedDalamudMessages(input,guild,channel,now);
  assert.equal(r.inspected,2);
  assert.equal(r.followed,1);
  assert.equal(r.qualified,1);
  assert.equal(r.status.messageId,id);
  assert.equal(r.status.state,"available");
  assert.equal(r.status.eta,"");
  assert.equal(r.status.author,"KazWolfe");
  assert.equal(r.status.sourceUrl,
    "https://discord.com/channels/"+sourceGuild+"/"+sourceChannel+"/"+id);
});
test("Newest official outage with a stated ETA supersedes a prior restoration",()=>{
  const older=official("966666666666666661","The plugins are back.",now-100000);
  const latest=official("966666666666666662",
    "Dalamud is currently unavailable. We are working on compatibility. ETA: Friday 19:00.",now-1000);
  const r=parseFollowedDalamudMessages([older,latest],guild,channel,now);
  assert.equal(r.status.messageId,latest.id);
  assert.equal(r.status.state,"unavailable");
  assert.equal(r.status.eta,"Friday 19:00");
});
test("No confirmed ETA is never fabricated",()=>{
  const r=parseFollowedDalamudMessages([
    official("966666666666666663","Plugins are disabled after the game patch. No ETA at this time.")
  ],guild,channel,now);
  assert.equal(r.status.state,"unavailable");
  assert.equal(r.status.eta,"");
});
test("Non-followed text, bots impersonating KazWolfe and off-topic webhooks are ignored",()=>{
  const copy={...official("966666666666666664","Plugins are back"),webhook_id:null};
  const unrelated=official("966666666666666665","Plugins are back",now-3000,"Another Bot");
  const notStatus=official("966666666666666666","Greetings everybody!",now-1000);
  const result=parseFollowedDalamudMessages([copy,unrelated,notStatus],guild,channel,now);
  assert.equal(result.followed,2);
  assert.equal(result.qualified,0);
  assert.equal(result.status,null);
});
test("Source link falls back safely to the forwarded post when origin IDs are incomplete",()=>{
  const msg=official("966666666666666667","Plugins are back",now-8000);
  msg.message_reference={channel_id:sourceChannel};
  const r=parseFollowedDalamudMessages([msg],guild,channel,now);
  assert.equal(r.status.sourceUrl,
    "https://discord.com/channels/"+guild+"/"+channel+"/"+msg.id);
});
test("Vague plugin update wording is not proof plugins work",()=>{
  assert.equal(classifyDalamudAnnouncement("Dalamud updated, plugins still being tested."),"working");
  assert.equal(classifyDalamudAnnouncement("The patch is live, but plugins do not yet work."),"unknown");
  assert.equal(classifyDalamudAnnouncement("Plugins are back."),"available");
});

test("Confirmed KazWolfe 7.58 statement carries original date and internal provenance",()=>{
  const x=confirmedPatch758Announcement();
  assert.equal(x.headline,"Patch 7.58 - Dalamud Updated");
  assert.equal(x.state,"available");
  assert.equal(x.sourceKind,"user-screenshot");
  assert.equal(x.at,Date.parse("2026-11-10T22:05:00Z"));
  assert.equal(x.sourceUrl,"","no invented link to the original private message");
  assert.equal(x.eta,"","no ETA in KazWolfe's 10 Nov announcement");
  assert.match(x.excerpt,/pluginy Dalamuda zostały przywrócone/);
  assert.match(x.support,/wyjątków antywirusa/);
  assert.match(x.support,/naprawy gry/);
  assert.match(x.support,/niestandardowych repozytoriów/);
});

 test("Hotfix shutdown and post-hotfix validation supersede the old restoration",()=>{
  const older=official("966666666666666661","Plugins are back.",now-200000);
  const down=official("966666666666666662","The game servers are down for hotfix 7.58.",now-100000);
  const newest=official("966666666666666663","The servers are back online. Dalamud will need to be validated.",now-1000);
  assert.equal(parseFollowedDalamudMessages([older,down],guild,channel,now).status.state,"unavailable");
  const result=parseFollowedDalamudMessages([older,down,newest],guild,channel,now);
  assert.equal(result.status.messageId,newest.id);
  assert.equal(result.status.state,"working");
  assert.equal(result.status.eta,"");
  assert.equal(result.status.sourceKind,"discord-follow");
});

test("Hotfix: server status and enabled plugin status are independent",()=>{
  const down=official("966666666666666661","Patch 7.58 Hotfix status - Servers down for maintenance",now-3000);
  const online=official("966666666666666662","Patch 7.58 Hotfix status - Servers are online!\nDalamud will need to be validated. We do not have an ETA for how long this will take.",now-2000);
  const enabled=official("966666666666666663","Dalamud Enabled for Patch 7.58hf1\nAttention Dalamud shoppers! You can find a set of great plugins in our plugin installer, now also available on Patch 7.58hf1.",now-1000,"XIVLauncher & Dalamud #announcements");
  let r=parseFollowedDalamudMessages([down,online],guild,channel,now);
  assert.equal(r.status.servers,"available");
  assert.equal(r.status.state,"working");
  assert.equal(r.status.eta,"");
  r=parseFollowedDalamudMessages([enabled,online,down],guild,channel,now);
  assert.equal(r.status.servers,"available");
  assert.equal(r.status.state,"available");
  assert.equal(r.status.patch,"7.58hf1");
  assert.equal(r.status.messageId,enabled.id);
});
