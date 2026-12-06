import test from 'node:test';
import assert from 'node:assert/strict';
import {usageScope,measureUsage,usageRoute} from '../src/usage-telemetry.ts';
test('single execution, metadata aggregation and real batch statements',async()=>{
  let executed=0; const written=[]; const original=new WeakSet();
  function makeStatement(){
    const stmt={bind(){return makeStatement()},async all(){executed++;return {results:[{v:7}],meta:{rows_read:3,rows_written:0}}},async run(){executed++;return {results:[],meta:{rows_read:1,rows_written:2}}}};
    original.add(stmt);return stmt;
  }
  const env={DB:{prepare:makeStatement,async batch(stmts){assert(stmts.every(s=>original.has(s)));executed+=stmts.length;return stmts.map(()=>({meta:{rows_read:4,rows_written:5}}));}},USAGE_METRICS:{writeDataPoint(x){written.push(x)}}};
  const scope=usageScope(env,'VIEWER PRESENCE',1);
  assert.equal(await scope.env.DB.prepare('x').bind(1).first('v'),7);
  await scope.env.DB.prepare('x').run();
  await scope.env.DB.batch([scope.env.DB.prepare('x').bind(2),scope.env.DB.prepare('x')]);
  scope.finish();scope.finish();
  assert.equal(executed,4);assert.equal(written.length,1);
  assert.deepEqual(written[0].doubles,[12,12,1,4,0,1]);
});
test('missing analytics or failing sink does not block work',async()=>{
  const env={DB:{}};
  assert.equal(await measureUsage(env,'TEST',0,async e=>{assert.equal(e,env);return 5}),5);
  assert.equal(await measureUsage({...env,USAGE_METRICS:{writeDataPoint(){throw Error('offline')}}},'TEST',0,async()=>6),6);
});
test('scope isolates concurrent operations; errors still flush',async()=>{
  const points=[]; const env={DB:{prepare(){return {async all(){return {results:[],meta:{rows_read:10,rows_written:1}}}}}},USAGE_METRICS:{writeDataPoint(x){points.push(x)}}};
  await Promise.all([measureUsage(env,'A',0,async e=>{await e.DB.prepare('x').all()}),measureUsage(env,'B',1,async e=>{await e.DB.prepare('x').all();await e.DB.prepare('x').all()})]);
  assert.deepEqual(points.find(p=>p.blobs[0]==='A').doubles,[10,1,0,1,0,1]);
  assert.deepEqual(points.find(p=>p.blobs[0]==='B').doubles,[20,2,1,2,0,1]);
  await assert.rejects(measureUsage(env,'C',0,async()=>{throw Error('original')}),/original/);
  assert(points.some(p=>p.blobs[0]==='C'));
});
test('routes use fixed operation labels, never user data',()=>{
  assert.equal(usageRoute('/health'),'CLOUD HEALTH');
  assert.equal(usageRoute('/api/pokemon/collection'),'POKEMON COLLECTION');
  assert.equal(usageRoute('/api/raffle/public'),'RAFFLE OVERLAY POLLING');
  assert.equal(usageRoute('/api/death-state'),'DEATH COUNTER');
  assert.equal(usageRoute('/api/discord-member-check'),'DISCORD MEMBER CHECK');
  assert.equal(usageRoute('/api/leaderboard-revision'),'LEADERBOARD REVISION');
  assert.equal(usageRoute('/api/cloud-runtime-settings'),'CLOUD RUNTIME SETTINGS');
  assert.equal(usageRoute('/random/secret'),'UNCLASSIFIED REQUESTS');
  assert.equal(usageRoute('__proto__'),'UNCLASSIFIED REQUESTS');
});
