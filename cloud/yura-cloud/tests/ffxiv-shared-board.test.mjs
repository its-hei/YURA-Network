import test from "node:test";
import assert from "node:assert/strict";
import {renderSharedFfxivEmbeds} from "../src/ffxiv-dashboard.ts";
test("One board always has four ordered embeds including empty sections",()=>{
  const empty=renderSharedFfxivEmbeds({event:null,fashion:null,patch:null,dalamud:null});
  assert.equal(empty.length,4);
  assert.match(empty[0].title,/Eventy/);assert.match(empty[1].description,/Oczekujemy/);
  assert.match(empty[2].title,/Patch Notes/);assert.match(empty[3].description,/Serwery/);
});
test("Active events are grouped, official artwork and Dalamud status remain",()=>{
  const current={id:"e1",title:"Event 1",url:"https://eu.finalfantasyxiv.com/event1",end:Date.now()+10000,image:"https://img.finalfantasyxiv.com/e.jpg"};
  const embeds=renderSharedFfxivEmbeds({event:{...current,otherEvents:[{...current,id:"e2",title:"Event 2",url:"https://eu.finalfantasyxiv.com/event2"}]},
    fashion:null,patch:{id:"patch",title:"Patch 7.58 Notes",url:"https://eu.finalfantasyxiv.com/patch"},
    dalamud:{id:"d",title:"Dalamud",url:"https://dalamud.dev/",dalamudStatus:{messageId:"123",channelId:"",guildId:"",headline:"Dalamud Enabled for Patch 7.58hf1",excerpt:"",author:"XIVLauncher",sourceUrl:"",at:Date.now(),state:"available",servers:"available",patch:"7.58hf1",eta:""}}});
  assert.equal(embeds.length,4);assert.match(embeds[0].description,/Event 2/);assert.ok(embeds[0].image);
  assert.equal(embeds[3].color,0x23A55A);assert.match(embeds[3].description,/Przywrócone/);
});
