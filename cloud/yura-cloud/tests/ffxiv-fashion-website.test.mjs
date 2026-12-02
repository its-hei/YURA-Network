import test from "node:test";
import assert from "node:assert/strict";
import {fashionPeriod,isCurrentFashion,publisherPageWeek,publisherStateWeek,imageMetadataWeek,fetchPublisherFashion} from "../src/ffxiv-fashion-website.ts";
const now=Date.UTC(2026,11,2,12),period=fashionPeriod(now);
function png(week){
 const buf=new Uint8Array(24000);buf.set([137,80,78,71,13,10,26,10]);
 const data=new TextEncoder().encode("Description\0Fashion Report - Week "+week);
 const view=new DataView(buf.buffer);view.setUint32(8,data.length);buf.set(new TextEncoder().encode("tEXt"),12);buf.set(data,16);return buf;
}
function fake(page,week,modified){
 return async url=>String(url).endsWith("hint.png")?new Response(png(week),{headers:{"content-type":"image/png","last-modified":modified}}):new Response(page);
}
test("Tuesday UTC boundary rejects older Discord and website reports",()=>{
 assert.equal(period.week,462);assert.equal(period.end,Date.UTC(2026,11,8,8));
 assert.equal(isCurrentFashion({id:"discord-fashion-week-461",date:now},now),false);
 assert.equal(isCurrentFashion({id:"discord-fashion-week-462",date:now},now),true);
 assert.equal(publisherPageWeek("<select><option>Week 461</option></select><h2>Week 462</h2>"),462);
 assert.equal(imageMetadataWeek(png(461)),461);
});
test("Website accepts current verified image but rejects stale weeks and repeat hashes",async()=>{
 assert.equal(publisherStateWeek({currentWeek:462,history:[{week:461}]}),462);
 assert.equal(publisherStateWeek({week:461,currentWeek:462}),null);
 const good=await fetchPublisherFashion(now,undefined,fake("<h2>Week 462</h2>",462,new Date(now).toUTCString()));
 assert.equal(good.status,"website-verified");assert.ok(good.blob);
 const old=await fetchPublisherFashion(now,undefined,fake("<h2>Week 462</h2>",461,new Date(now).toUTCString()));
 assert.equal(old.status,"website-old-image-week");assert.equal(old.blob,undefined);
 const repeated=await fetchPublisherFashion(now,{week:461,hash:good.hash},fake("<h2>Week 462</h2>",462,new Date(now).toUTCString()));
 assert.equal(repeated.status,"website-unchanged-old-image");
 const noDate=await fetchPublisherFashion(now,undefined,fake("<h2>Week 461</h2>",462,new Date(now).toUTCString()));
 assert.equal(noDate.status,"website-old-week");
});

test("Publisher public state is preferred to Javascript shell",async()=>{
 const get=async url=>{
   if(String(url).endsWith("/api/report-state"))return new Response(JSON.stringify({currentWeek:461}));
   throw Error("Must not fetch image of an explicitly old week");
 };
 assert.equal((await fetchPublisherFashion(now,undefined,get)).status,"website-old-week");
});

test("Actual publisher state: new Tuesday week but previous Friday solutions must not publish",async()=>{
 const get=async url=>{
   if(String(url).endsWith("/api/report-state"))return new Response(JSON.stringify({
     lastOptions:{week:"462",reportTitle:"Freezing Rituals"},dyesFresh:false,easy100Fresh:false,easy80Fresh:false
   }));
   throw Error("Must not fetch old PNG while the publisher marks scoring data stale");
 };
 assert.equal((await fetchPublisherFashion(now,undefined,get)).status,"website-awaiting-current-solutions");
 assert.equal(publisherStateWeek({lastOptions:{week:"462"},easy100Fresh:false}),462);
});
test("Actual publisher state: fresh solutions plus verified current PNG",async()=>{
 const get=async url=>String(url).endsWith("/api/report-state")?new Response(JSON.stringify({
   lastOptions:{week:"462"},dyesFresh:true,easy100Fresh:true,easy80Fresh:true
 })):new Response(png(462),{headers:{"content-type":"image/png","last-modified":new Date(now).toUTCString()}});
 assert.equal((await fetchPublisherFashion(now,undefined,get)).status,"website-verified");
});
