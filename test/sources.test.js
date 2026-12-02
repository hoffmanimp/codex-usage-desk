'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {zstdCompressSync}=require('node:zlib');
const {Worker}=require('node:worker_threads');
const {once}=require('node:events');
const {History}=require('../lib/history');
const {dayStart}=require('../lib/metrics');
const {Readable,Writable}=require('node:stream');
const {pipeline}=require('node:stream/promises');
const {constants}=require('node:zlib');
const {ZstdFrames}=require('../lib/zstd-frames');
const {historyRow,HISTORY_SOURCE_VERSION}=require('../lib/history-source');
const {spawnSync}=require('node:child_process');

test('zstd frame validation accepts split/concatenated/checksummed frames and rejects every truncated prefix',async()=>{
  const frame=zstdCompressSync('usage metadata\n'.repeat(200),{params:{[constants.ZSTD_c_checksumFlag]:1}});
  const validate=bytes=>pipeline(Readable.from([...bytes].map(b=>Buffer.from([b]))),new ZstdFrames(),new Writable({write(chunk,encoding,done){done();}}));
  for(let length=0;length<frame.length;length++)await assert.rejects(validate(frame.subarray(0,length)));
  const skip=Buffer.alloc(11);skip.writeUInt32LE(0x184d2a50,0);skip.writeUInt32LE(3,4);skip.set([1,2,3],8);
  await validate(Buffer.concat([frame,skip,frame]));
  await assert.rejects(validate(Buffer.concat([frame,Buffer.from([1])])));
});

function fixture(){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'codex-source-test-'));
  const home=path.join(dir,'codex'),stateDir=path.join(dir,'state');
  for(const folder of ['sessions','archived_sessions'])fs.mkdirSync(path.join(home,folder),{recursive:true});
  let worker,error;
  return {dir,home,stateDir,
    start(){worker=new Worker(path.resolve(__dirname,'../collector.js'),{workerData:{home,stateDir}});worker.on('error',e=>error=e);},
    async status(){if(error)throw error;worker.postMessage({type:'snapshot'});const[s]=await once(worker,'message');return s;},
    async until(predicate){for(let i=0;i<100;i++){const s=await this.status();if(predicate(s))return s;await new Promise(r=>setTimeout(r,50));}throw Error('Source indexing did not settle');},
    async stop(){if(worker){worker.postMessage({type:'stop'});await once(worker,'exit');worker=null;}},
    async cleanup(){if(worker)await worker.terminate();const resolved=fs.realpathSync(dir);assert.equal(path.dirname(resolved).toLowerCase(),fs.realpathSync(os.tmpdir()).toLowerCase());assert.ok(path.basename(resolved).startsWith('codex-source-test-'));fs.rmSync(resolved,{recursive:true,force:true});}
  };
}
function records(id,stamp,ledger=true){
  const u={input_tokens:1000,cached_input_tokens:700,output_tokens:100,reasoning_output_tokens:40,total_tokens:1100};
  const row=(type,payload,delta=0)=>({timestamp:new Date(stamp+delta).toISOString(),type,payload});
  const rows=[row('session_meta',{id,originator:'codex_work_desktop',cwd:'C:/fixture',instructions:'PRIVATE PROMPT'}),row('turn_context',{model:'gpt-5',system_prompt:'PRIVATE SYSTEM'}),row('event_msg',{type:'task_started'}),
    row('response_item',{type:'message',role:'assistant',id:id+'-item',content:'PRIVATE ANSWER'},1000),
    row('event_msg',{type:'token_count',info:{total_token_usage:u,last_token_usage:u,private:'PRIVATE INFO'}},1000)];
  if(ledger)rows.push(row('token_usage_record',{thread_id:id,response_id:id+'-response',usage:{...u,private:'PRIVATE USAGE'}},1000));
  return rows.map(r=>JSON.stringify(r)).join('\n');
}

test('compressed Work history, raw/archive duplicates, metadata privacy and restart checkpoints',async()=>{
  const f=fixture();let history;
  try{
    const stamp=dayStart(Date.now())-2*86400000+3600000;
    const body=records('work-ledger',stamp);
    fs.writeFileSync(path.join(f.home,'sessions','raw.jsonl'),body+'\n');
    // No trailing newline, multiple zstd frames, and a duplicate archived ledger.
    const cut=body.indexOf('\n')+1;
    fs.writeFileSync(path.join(f.home,'archived_sessions','archive.jsonl.zst'),Buffer.concat([zstdCompressSync(body.slice(0,cut)),zstdCompressSync(body.slice(cut))]));
    fs.writeFileSync(path.join(f.home,'sessions','legacy.jsonl.zst'),zstdCompressSync(records('work-legacy',stamp+60000,false)));
    history=new History(path.join(f.stateDir,'history-source'),f.stateDir);
    assert.equal(history.refresh(),false);assert.equal(history.child,null);assert.equal(history.status().preparing,true);
    f.start();let s=await f.until(s=>s.collector.sourceReady);
    assert.equal(s.recent.length,1);assert.equal(s.recent[0].at,stamp+1000);assert.equal(s.collector.compressedFiles,2);
    const mirrors=fs.readdirSync(path.join(f.stateDir,'history-source/sessions')).filter(n=>n.endsWith('.jsonl'));
    assert.equal(mirrors.length,3);
    for(const name of mirrors)assert.equal(fs.readFileSync(path.join(f.stateDir,'history-source/sessions',name),'utf8').includes('PRIVATE'),false);
    history.setSourceReady();await once(history.child,'close');
    assert.equal(history.snapshot.sourceVersion,HISTORY_SOURCE_VERSION);
    // One ledger thread plus one legacy-only thread, not three file copies.
    assert.equal(history.snapshot.daily.reduce((sum,d)=>sum+d.totalTokens,0),2200);
    assert.equal(history.snapshot.daily.reduce((sum,d)=>sum+d.cacheReadTokens,0),1400);
    await f.stop();f.start();s=await f.until(s=>s.collector.sourceReady);
    assert.equal(s.collector.bytesRead,0);assert.equal(s.recent.length,1);
  }finally{history?.stop();await f.cleanup();}
});

test('incomplete zstd frames keep history unready and recover without double counting',async()=>{
  const f=fixture();
  try{
    const compressed=zstdCompressSync(records('recover-work',Date.now()-5000));
    const file=path.join(f.home,'sessions','recover.jsonl.zst');
    fs.writeFileSync(file,compressed.subarray(0,compressed.length-7));f.start();
    let s=await f.until(s=>s.collector.failedFiles===1);
    assert.equal(s.collector.sourceReady,false);
    assert.equal(fs.readdirSync(path.join(f.stateDir,'history-source/sessions')).some(n=>n.endsWith('.jsonl')),false);
    fs.writeFileSync(file,compressed);
    s=await f.until(s=>s.collector.sourceReady);
    assert.equal(s.collector.failedFiles,0);assert.equal(s.recent.length,1);
    assert.equal(s.recent[0].total,1100);
  }finally{await f.cleanup();}
});

test('compressed child identity is retained across checkpoints without copying inherited parent responses',async()=>{
  const f=fixture();
  try {
    const stamp=Date.now()-10000;
    const parent=records('parent-agent',stamp).split('\n').map(JSON.parse);
    parent[0].payload.source='cli';
    const child=records('child-agent',stamp+3000).split('\n').map(JSON.parse);
    Object.assign(child[0].payload,{parent_thread_id:'parent-agent',forked_from_id:'parent-agent',source:{subagent:{thread_spawn:{parent_thread_id:'parent-agent',agent_path:'/root/verify',agent_nickname:'Newton',depth:1}}}});
    // Some rollouts include inherited session headers as well as earlier usage.
    const inherited=[child[0],...parent,...child.slice(1)];
    fs.writeFileSync(path.join(f.home,'sessions','parent.jsonl'),parent.map(JSON.stringify).join('\n')+'\n');
    fs.writeFileSync(path.join(f.home,'sessions','child.jsonl.zst'),zstdCompressSync(inherited.map(JSON.stringify).join('\n')));
    f.start();let s=await f.until(s=>s.collector.sourceReady);
    assert.equal(s.recent.length,2);assert.equal(s.recent.reduce((n,r)=>n+r.total,0),2200);
    const childRow=s.recent.find(r=>r.thread==='child-agent');
    assert.equal(childRow.agent.parentId,'parent-agent');assert.equal(childRow.agent.nickname,'Newton');assert.equal(childRow.agent.path,'/root/verify');
    assert.equal(s.recent.find(r=>r.thread==='parent-agent').agent.childCount,1);
    await f.stop();f.start();s=await f.until(s=>s.collector.sourceReady);
    assert.equal(s.collector.bytesRead,0);assert.deepEqual(s.recent.find(r=>r.thread==='child-agent').agent,childRow.agent);
  } finally {await f.cleanup();}
});

test('metadata view preserves fork baselines, compaction usage, model aliases and recorded pricing tier',async()=>{
  const f=fixture();
  try{
    const stamp=dayStart(Date.now())-86400000+3600000;
    const row=(type,payload,delta)=>({timestamp:new Date(stamp+delta).toISOString(),type,payload});
    const initial={input_tokens:1000,cached_input_tokens:700,output_tokens:100,total_tokens:1100};
    const parent=[row('session_meta',{id:'parent',originator:'codex_work_desktop'},0),
      row('turn_context',{model_name:'gpt-5',instructions:'PRIVATE CONTEXT'},0),
      row('event_msg',{type:'thread_settings_applied',thread_settings:{service_tier:'priority',instructions:'PRIVATE SETTINGS'}},0),
      row('event_msg',{type:'token_count',info:{total_token_usage:initial,last_token_usage:initial}},1000),
      row('token_usage_record',{response_id:'remote-compaction',model:'gpt-5',usage:{prompt_tokens:200,cached_tokens:50,completion_tokens:20}},2000),
      row('compacted',{compaction_response_id:'remote-compaction',replacement_history:[{content:'PRIVATE COMPACTION'}]},3000)];
    const child=[row('session_meta',{id:'child',forked_from_id:'parent',source:{subagent:{thread_spawn:{parent_thread_id:'parent'}}}},4000),
      row('turn_context',{metadata:{model:'gpt-5'}},4000),
      row('event_msg',{type:'token_count',info:{total_token_usage:initial,last_token_usage:initial}},4001),
      row('event_msg',{type:'task_started',turn_id:'own-turn'},5000),
      row('event_msg',{type:'token_count',info:{metadata:{model:'gpt-5'},
        total_token_usage:{input_tokens:1100,cached_input_tokens:750,output_tokens:110,total_tokens:1210},
        last_token_usage:{input_tokens:100,cached_input_tokens:50,output_tokens:10,total_tokens:110}}},6000)];
    for(const [name,rows]of [['parent',parent],['child',child]]){
      fs.writeFileSync(path.join(f.home,'sessions',name+'.jsonl'),rows.map(JSON.stringify).join('\n')+'\n');
      const clean=rows.map(historyRow).filter(Boolean).map(JSON.stringify).join('\n')+'\n';assert.equal(clean.includes('PRIVATE'),false);
      fs.mkdirSync(path.join(f.dir,'view','sessions'),{recursive:true});fs.writeFileSync(path.join(f.dir,'view','sessions',name+'.jsonl'),clean);
    }
    const binary=require.resolve(`@ccusage/ccusage-${process.platform}-${process.arch}/bin/ccusage${process.platform==='win32'?'.exe':''}`);
    const run=home=>{
      const r=spawnSync(binary,['codex','daily','--json','--offline','--timezone','Asia/Shanghai'],{windowsHide:true,encoding:'utf8',env:{...process.env,CODEX_HOME:home,NO_COLOR:'1',RAYON_NUM_THREADS:'1'}});
      assert.equal(r.status,0);return JSON.parse(r.stdout);
    };
    const original=run(f.home),projected=run(path.join(f.dir,'view'));
    assert.equal(original.totals.totalTokens,1430);
    assert.deepEqual(projected,original);
    // Exercise the collector's line prefilter as well as the pure projection.
    f.start();await f.until(s=>s.collector.sourceReady);
    assert.deepEqual(run(path.join(f.stateDir,'history-source')),original);
  }finally{await f.cleanup();}
});

test('a recent child loads its older parent baseline outside the reporting window',async()=>{
  const f=fixture();let history;
  try{
    const old=dayStart(Date.now())-40*86400000,recent=dayStart(Date.now())-86400000+3600000;
    const parentId='11111111-1111-4111-8111-111111111111',childId='22222222-2222-4222-8222-222222222222';
    const initial={input_tokens:1000,output_tokens:100,total_tokens:1100};
    const row=(type,payload,at)=>({type,payload,timestamp:new Date(at).toISOString()});
    const count=(at,last,total=last)=>row('event_msg',{type:'token_count',info:{last_token_usage:last,total_token_usage:total}},at);
    const parent=path.join(f.home,'sessions','rollout-old-'+parentId+'.jsonl');
    fs.writeFileSync(parent,[row('session_meta',{id:parentId},old),row('turn_context',{model:'gpt-5'},old),count(old+1000,initial)].map(JSON.stringify).join('\n')+'\n');
    fs.utimesSync(parent,new Date(old),new Date(old));
    const child=[row('session_meta',{id:childId,forked_from_id:parentId},recent),row('turn_context',{model:'gpt-5'},recent),count(recent+1,initial),
      count(recent+60000,{input_tokens:20,output_tokens:2,total_tokens:22},{input_tokens:1020,output_tokens:102,total_tokens:1122})];
    fs.writeFileSync(path.join(f.home,'sessions','rollout-new-'+childId+'.jsonl'),child.map(JSON.stringify).join('\n')+'\n');
    f.start();const s=await f.until(s=>s.collector.sourceReady);
    assert.equal(s.collector.files,2);assert.equal(s.collector.unresolvedParents,0);
    history=new History(path.join(f.stateDir,'history-source'),f.stateDir);history.setSourceReady();await once(history.child,'close');
    assert.equal(history.snapshot.daily.reduce((sum,d)=>sum+d.totalTokens,0),22);
  }finally{history?.stop();await f.cleanup();}
});
