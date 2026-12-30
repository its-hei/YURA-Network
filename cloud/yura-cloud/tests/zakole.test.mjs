import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {renderZakole,zakoleComment,normalizeZakoleRange} from '../src/zakole.ts';
const template='📏 @{user} | Zakole: {zakole_cm} cm — {zakole_comment}.';
test('every configured result shares one random draw and matching commentary',()=>{
  for(const range of [{min:0,max:15},{min:0,max:30},{min:5,max:20},{min:9,max:9},{min:0,max:100}]){
    for(let cm=range.min;cm<=range.max;cm++){
      let calls=0;
      assert.equal(renderZakole(template,'@viewer',range,()=>{calls++;return (cm-range.min+0.5)/(range.max-range.min+1);}),`📏 @viewer | Zakole: ${cm} cm — ${zakoleComment(cm,range)}.`);
      assert.equal(calls,1);
      assert.equal(zakoleComment(cm,range)==='ZAKOLATHON WORLD RECORD',cm===range.max);
    }
  }
  assert.equal(zakoleComment(8),'Poziom Vegety');
  assert.equal(zakoleComment(15),'ZAKOLATHON WORLD RECORD');
});
test('existing configs default to 0–15; malformed values fall back safely',()=>{
  for(const value of [undefined,null,{}, {min:20,max:5},{min:-1,max:10},{min:0,max:101},{min:'0',max:15},{min:0,max:1.5}]){
    assert.deepEqual(normalizeZakoleRange(value),{min:0,max:15});
  }
  assert.match(renderZakole(template,'viewer',undefined,()=>0),/Zakole: 0 cm/);
  assert.match(renderZakole(template,'viewer',undefined,()=>0.99999),/Zakole: 15 cm — ZAKOLATHON WORLD RECORD/);
});
test('other custom replies remain literally unchanged',()=>{
  assert.equal(renderZakole('normal {user} reply','visitor',undefined,()=>{throw Error('not random');}),'normal {user} reply');
});
test('one raw indexed command config read per command, no random persistence',()=>{
  const src=readFileSync(new URL('../src/index.ts',import.meta.url),'utf8');
  const h=src.split('async function handleCommand(',2)[1].split('async function ',1)[0];
  assert.equal((h.match(/readCommandConfig\(env\)/g)||[]).length,1);
  assert(h.includes('recordViewerCommand(env,event,cmd,raw)'));
  assert(h.includes('loadCommandSettings(env,raw)'));
  assert(h.includes('loadCustomCommands(env,raw)'));
  assert(h.includes('await sendChat(env, renderZakole(custom.message,display,custom.zakoleRange))'));
  assert.equal((src.match(/normalizeZakoleRange\(src\.zakoleRange\)/g)||[]).length,2);
  assert(src.includes('if (check.seconds <= 0) continue;'));
});
