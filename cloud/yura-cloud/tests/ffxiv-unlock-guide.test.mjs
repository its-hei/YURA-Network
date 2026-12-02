import test from "node:test";
import assert from "node:assert/strict";
import {selectUnlockGuide,guideForPatch} from "../src/ffxiv-unlock-guide.ts";
const path="guides/7.56/abcdef0123456789.png";
const manifest={schema:1,patches:{"7.56":{version:"7.56",status:"ready",panels:3,path},"7.58":{version:"7.58",status:"no-unlocks"}}};
test("Guide belongs only to its own numbered patch",()=>{
 assert.ok(selectUnlockGuide("Patch 7.56 Notes",manifest).endsWith(path));
 assert.equal(selectUnlockGuide("Patch 7.58 Notes",manifest),undefined);
 assert.equal(selectUnlockGuide("Patch 7.56 Hotfixes",manifest),undefined);
 assert.equal(selectUnlockGuide("Patch 7.55 Notes",manifest),undefined);
});
test("Manifest cannot supply external arbitrary URLs",()=>{
 assert.equal(selectUnlockGuide("Patch 7.56 Notes",{schema:1,patches:{"7.56":{version:"7.56",status:"ready",panels:1,path:"https://other.invalid/image.png"}}}),undefined);
});
test("Unavailable static output leaves ordinary Patch Notes unchanged",async()=>{
 assert.equal(await guideForPatch("Patch 7.56 Notes",async()=>new Response("",{status:404})),undefined);
});
