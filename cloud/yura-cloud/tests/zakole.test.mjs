import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {renderZakole,zakoleComment} from '../src/zakole.ts';
const template='📏 @{user} | Zakole: {zakole_cm} cm — {zakole_comment}.';
test('every result 0–30 shares one random draw and matching commentary',()=>{
  for(let cm=0;cm<=30;cm++){
    let calls=0;
    assert.equal(renderZakole(template,'@viewer',()=>{calls++;return (cm+0.5)/31;}),`📏 @viewer | Zakole: ${cm} cm — ${zakoleComment(cm)}.`);
    assert.equal(calls,1);
  }
  assert.equal(zakoleComment(17),'Poziom Vegety');
  assert.equal(zakoleComment(30),'ZAKOLATHON WORLD RECORD');
});
test('other custom replies remain literally unchanged',()=>{
  assert.equal(renderZakole('normal {user} reply','visitor',()=>{throw Error('not random');}),'normal {user} reply');
});
test('one raw indexed command config read per command, no random persistence',()=>{
  const src=readFileSync(new URL('../src/index.ts',import.meta.url),'utf8');
  const h=src.split('async function handleCommand(',2)[1].split('async function ',1)[0];
  assert.equal((h.match(/readCommandConfig\(env\)/g)||[]).length,1);
  assert(h.includes('recordViewerCommand(env,event,cmd,raw)'));
  assert(h.includes('loadCommandSettings(env,raw)'));
  assert(h.includes('loadCustomCommands(env,raw)'));
  assert(h.includes('await sendChat(env, renderZakole(custom.message,display))'));
  assert(src.includes('if (check.seconds <= 0) continue;'));
});
