'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Worker } = require('node:worker_threads');
const { DatabaseSync } = require('node:sqlite');
const { once } = require('node:events');

test('incremental collector handles split UTF-8, archive copies and restart checkpoints',async()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'codex-desk-test-')),home=path.join(dir,'codex'),stateDir=path.join(dir,'state');
  fs.mkdirSync(path.join(home,'sessions'),{recursive:true});fs.mkdirSync(path.join(home,'archived_sessions'),{recursive:true});
  const stamp=Date.now(),row=(type,payload,delta=0)=>JSON.stringify({type,payload,timestamp:new Date(stamp+delta).toISOString()})+'\n';
  const base=row('session_meta',{id:'test-thread',cwd:'C:\\work\\中文工程'})+row('turn_context',{model:'test-model'})+row('event_msg',{type:'task_started'})+row('response_item',{type:'message',role:'assistant',id:'a',content:'私密正文'},1000)+row('token_usage_record',{thread_id:'test-thread',response_id:'unique-response',usage:{input_tokens:100,output_tokens:20}},1000)+row('event_msg',{type:'token_count',rate_limits:{limit_id:'codex',primary:{used_percent:20,window_minutes:300,resets_at:Math.floor(stamp/1000)+3600}}},1000);
  const file=path.join(home,'sessions','a.jsonl'),buffer=Buffer.from(base);
  const cut=buffer.indexOf(Buffer.from('私密'))+1;fs.writeFileSync(file,buffer.subarray(0,cut));
  let worker;
  const start=()=>new Worker(path.resolve(__dirname,'../collector.js'),{workerData:{home,stateDir}});
  async function status(){worker.postMessage({type:'snapshot'});const [s]=await once(worker,'message');return s;}
  async function until(predicate){for(let i=0;i<50;i++){const s=await status();if(predicate(s))return s;await new Promise(r=>setTimeout(r,100));}throw Error('Collector did not reach expected state');}
  async function stop(){worker.postMessage({type:'stop'});await once(worker,'exit');}
  try{
    worker=start();await until(s=>s.collector.discovered);fs.appendFileSync(file,buffer.subarray(cut));
    await until(s=>s.recent.length===1);fs.writeFileSync(path.join(home,'archived_sessions','copy.jsonl'),base);
    await until(s=>s.collector.backlog===0&&s.collector.files===2);
    let s=await status();assert.equal(s.recent.length,1);assert.equal(s.recent[0].output,20);assert.equal(s.recent[0].project,'中文工程');assert.equal(s.collector.malformed,0);
    const priceVersion=(id,observedAt,input)=>({id,observedAt,models:{'test-model':{standard:{short:[input,null,null,10],long:[input,null,null,10],threshold:272000}}},deprecations:{}});
    const firstPrice=priceVersion('v1',stamp-5000,1);
    worker.postMessage({type:'prices',versions:[firstPrice]});
    s=await until(s=>s.recent[0]?.pricing?.amount!=null);
    const frozenAmount=s.recent[0].pricing.amount;assert.equal(frozenAmount,.0003);
    worker.postMessage({type:'prices',versions:[firstPrice,priceVersion('v2',stamp-2000,99)]});
    s=await until(s=>!s.pricingPending);
    assert.equal(s.recent[0].pricing.amount,frozenAmount);assert.equal(s.recent[0].pricing.versionId,'v1');
    await stop();worker=start();await until(s=>s.collector.discovered&&s.collector.backlog===0);
    s=await status();assert.equal(s.recent.length,1);assert.equal(s.collector.bytesRead,0);assert.equal(s.recent[0].pricing.amount,frozenAmount);
    assert.equal(s.quota.primary.usedPercent,20);assert.equal(s.quota.limitId,'codex');
    // A broken optional quota history must not undo or prevent usage commits.
    const damage=new DatabaseSync(path.join(stateDir,'timing.sqlite'));damage.exec('DROP TABLE quota_observations');damage.close();
    const next=Date.now()-stamp+100;
    fs.appendFileSync(file,row('event_msg',{type:'task_started'},next)+row('response_item',{type:'message',role:'assistant',id:'b'},next+1000)
      +row('token_usage_record',{thread_id:'test-thread',response_id:'after-quota-failure',usage:{input_tokens:200,output_tokens:30}},next+1000)
      +row('event_msg',{type:'token_count',rate_limits:{limit_id:'codex',primary:{used_percent:21,window_minutes:300}}},next+1000));
    s=await until(s=>s.recent.length===2&&s.quotaStatus.error);
    assert.equal(s.recent.find(r=>r.id==='after-quota-failure').total,230);
    assert.equal(s.recent.find(r=>r.id==='unique-response').pricing.amount,frozenAmount);
    assert.equal(s.quota.primary.usedPercent,21);assert.equal(s.collector.failedFiles,0);
    await stop();worker=null;
    const db=new DatabaseSync(path.join(stateDir,'timing.sqlite'));const stored=db.prepare('SELECT data FROM responses').all();db.close();assert.equal(JSON.stringify(stored).includes('私密正文'),false);
  }finally{
    if(worker)await worker.terminate();
    const resolved=fs.realpathSync(dir),temp=fs.realpathSync(os.tmpdir());
    assert.equal(path.dirname(resolved).toLowerCase(),temp.toLowerCase());
    assert.ok(path.basename(resolved).startsWith('codex-desk-test-'));
    fs.rmSync(resolved,{recursive:true,force:true});
  }
});
