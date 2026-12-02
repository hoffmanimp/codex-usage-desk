'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { AgentDirectory, agentMetadata } = require('../lib/agents');

test('agent identities use explicit delegation; forks, missing metadata and self edges are not invented parents', () => {
  assert.equal(agentMetadata({id:'fork',source:'cli',forked_from_id:'original'}).kind,'main');
  assert.equal(agentMetadata({id:'fork',source:'cli',forked_from_id:'original'}).parentId,null);
  assert.equal(agentMetadata({id:'legacy',forked_from_id:'original'}).kind,'unknown');
  assert.equal(agentMetadata({id:'orphan',source:{subagent:'review'}}).kind,'subagent');
  assert.equal(agentMetadata({id:'self',parent_thread_id:'self'}).parentId,null);
  assert.equal(agentMetadata({id:'bad',parent_thread_id:'../secret'}).parentId,null);
  assert.equal(agentMetadata(null).kind,'unknown');
  const child=agentMetadata({id:'child',source:JSON.stringify({subagent:{thread_spawn:{parent_thread_id:'parent',agent_path:'/root/review',agent_nickname:'Newton',depth:2}}}),base_instructions:'PRIVATE'});
  assert.equal(child.kind,'subagent');assert.equal(child.parentId,'parent');assert.equal(child.path,'/root/review');assert.equal(child.nickname,'Newton');assert.equal(child.depth,2);
  assert.equal(JSON.stringify(child).includes('PRIVATE'),false);
});

test('old indexed sessions backfill from read-only metadata and spawn edges; persisted identities survive source loss', async () => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'codex-desk-agents-'));
  const db=new DatabaseSync(':memory:');let directory;
  try {
    const source=new DatabaseSync(path.join(dir,'state_5.sqlite'));
    source.exec('CREATE TABLE threads(id TEXT PRIMARY KEY,title TEXT,source TEXT,agent_path TEXT,first_user_message TEXT); CREATE TABLE thread_spawn_edges(parent_thread_id TEXT,child_thread_id TEXT PRIMARY KEY);');
    const put=source.prepare('INSERT INTO threads VALUES(?,?,?,?,?)');
    put.run('parent','父任务','vscode',null,'PRIVATE PROMPT');put.run('child','校验公式',null,'/root/review','PRIVATE CHILD');
    source.prepare('INSERT INTO thread_spawn_edges VALUES(?,?)').run('parent','child');source.close();
    let now=100000,yields=0;
    directory=new AgentDirectory(db,{home:dir,now:()=>now,yieldControl:async()=>{yields++;}});
    await directory.read(['child']);
    const child=directory.label({id:'child'}),parent=directory.label({id:'parent'});
    assert.equal(child.agent.parentId,'parent');assert.equal(child.agent.kind,'subagent');assert.equal(child.agent.parentTitle,'父任务');
    assert.equal(parent.agent.childCount,1);assert.equal(parent.agent.kind,'main');assert.equal(child.title,'校验公式');
    directory.ingest({id:'child',source:{subagent:{thread_spawn:{parent_thread_id:'parent'}}}});
    assert.equal(directory.get('child').path,'/root/review');
    const stored=JSON.stringify(db.prepare('SELECT * FROM session_agents').all());
    assert.equal(stored.includes('PRIVATE'),false);assert.equal(stored.includes('校验公式'),false);
    directory.close();directory=new AgentDirectory(db);await directory.read(['child']);
    assert.equal(directory.get('child').parentId,'parent');assert.equal(directory.label({id:'child'}).title,'review');assert.deepEqual(directory.children('parent'),['child']);
    assert.equal(yields,0);
  } finally {
    directory?.close();db.close();
    const resolved=fs.realpathSync(dir);assert.equal(path.dirname(resolved).toLowerCase(),fs.realpathSync(os.tmpdir()).toLowerCase());
    assert.ok(path.basename(resolved).startsWith('codex-desk-agents-'));fs.rmSync(resolved,{recursive:true,force:true});
  }
});
