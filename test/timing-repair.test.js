'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { zstdCompressSync } = require('node:zlib');
const { DatabaseSync } = require('node:sqlite');
const { UsageParser } = require('../lib/parser');
const { repairTiming } = require('../scripts/repair-timing');

test('timing maintenance changes only timing, preserves every usage/price field, and is repeatable', async () => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'codex-timing-repair-'));
  const db=new DatabaseSync(path.join(dir,'timing.sqlite'));
  try {
    db.exec('CREATE TABLE responses(id TEXT PRIMARY KEY,at INTEGER,data TEXT); CREATE TABLE charges(id TEXT PRIMARY KEY,at INTEGER,amount REAL,data TEXT); CREATE TABLE files(path TEXT PRIMARY KEY,offset INTEGER,state TEXT);');
    const at=Date.parse('2026-10-25T09:31:53Z');
    const row=(type,payload,ms)=>({type,payload,timestamp:new Date(at+ms).toISOString()});
    const rows=[row('session_meta',{id:'thread'},0),row('event_msg',{type:'task_started'},0),
      row('event_msg',{type:'item_completed',item:{type:'Reasoning',id:'r',summary_text:[],raw_content:[]},started_at_ms:at+1779,completed_at_ms:at+1779},1779),
      row('response_item',{type:'message',role:'assistant',id:'m'},1807),
      row('token_usage_record',{thread_id:'thread',response_id:'buffered',usage:{input_tokens:200,cached_input_tokens:120,cache_write_input_tokens:20,output_tokens:109,reasoning_output_tokens:42}},1820)];
    const parser=new UsageParser();let record;
    for(const r of rows) { const result=parser.feed(r);if(result?.kind==='response')record=result; }
    const previous={...record,stream:28,firstDelay:1779,requestedAt:at-10};delete previous.timingVersion;delete previous.streamReason;
    const original=JSON.stringify(previous),cost=JSON.stringify({amount:2.5,versionId:'original',usage:{input:200,output:109}});
    db.prepare('INSERT INTO responses VALUES(?,?,?)').run(record.id,record.at,original);
    db.prepare('INSERT INTO charges VALUES(?,?,?,?)').run(record.id,record.at,2.5,cost);
    const file=path.join(dir,'source.jsonl.zst');fs.writeFileSync(file,zstdCompressSync(Buffer.from(rows.map(r=>JSON.stringify(r)).join('\n')+'\n')));
    db.prepare('INSERT INTO files VALUES(?,?,?)').run(file,0,JSON.stringify({parser:{thread:'thread'}}));
    const dry=await repairTiming({stateDir:dir});assert.equal(dry.corrected,1);assert.equal(dry.remaining,0);assert.equal(dry.failedFiles,0);
    assert.equal(db.prepare('SELECT data FROM responses').get().data,original);assert.equal(dry.backup,null);
    const applied=await repairTiming({stateDir:dir,apply:true});assert.equal(applied.corrected,1);assert.ok(fs.existsSync(applied.backup));
    const next=JSON.parse(db.prepare('SELECT data FROM responses').get().data);
    assert.equal(next.stream,null);assert.equal(next.streamReason,'hidden_reasoning_timing');assert.equal(next.firstDelay,null);
    for(const key of Object.keys(previous).filter(k=>!['stream','firstDelay'].includes(k)))assert.deepEqual(next[key],previous[key],key);
    assert.equal(db.prepare('SELECT data FROM charges').get().data,cost);assert.equal(db.prepare('SELECT at FROM responses').get().at,record.at);
    assert.equal((await repairTiming({stateDir:dir,apply:true})).reviewed,0);
  } finally {db.close();fs.rmSync(dir,{recursive:true,force:true});}
});
