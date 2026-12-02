'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const DAY = 86400000;
const SOURCES = Object.freeze({ pricing: 'https://developers.openai.com/api/docs/pricing.md', deprecations: 'https://developers.openai.com/api/docs/deprecations.md' });
const hash = text => crypto.createHash('sha256').update(text).digest('hex');
const cells = line => line.trim().replace(/^\||\|$/g, '').split('|').map(c => c.trim());
const emptyState = () => ({ schema: 1, lastAttempt: null, lastSuccess: null, nextCheck: 0, error: null, sources: {}, versions: [] });

function parsePricing(markdown) {
  if (!markdown.includes('Prices per 1M tokens.')) throw Error('未找到百万 token 定价单位，保留原价表。');
  const threshold = markdown.match(/Short context:\s*[≤<]=?\s*([\d.]+)K input tokens\.\s*Long context:\s*>\s*\1K input tokens\./i);
  if (!threshold) throw Error('无法确认长短上下文分界，保留原价表。');
  const models = {}, found = new Set();
  const blocks = markdown.split(/^#{3,4} /m).slice(1);
  const legacy = ['Model','Short context input','Short context cached input','Short context cache writes','Short context output','Long context input','Long context cached input','Long context cache writes','Long context output'];
  const retention = ['Model',...['Short context','Long context'].flatMap(p=>['input','output','cached input','30m write','12h write'].map(k=>`${p} ${k}`))];
  const flat = ['Model','Input','Output','Cached input'];
  const price = cell => {
    if (cell === '-') return null;
    if (!/^\$\d+(?:\.\d+)?$/.test(cell)) throw Error('遇到无法识别的价格，保留原价表。');
    const n=Number(cell.slice(1));if(!Number.isFinite(n)||n>100000)throw Error('价格超出校验范围，需人工核对。');return n;
  };
  for (const block of blocks) {
    const match = block.match(/^(Standard|Flex|Fast|Ultrafast)(?: pricing data)?\s*\n/);
    if (!match) continue;
    const tier = match[1].toLowerCase();
    found.add(tier);
    let count = 0;
    const tables=block.match(/^[ \t]*\|[^\n]*(?:\n[ \t]*\|[^\n]*)*/gm)||[];
    for(const table of tables){
      const lines=table.split('\n'),header=cells(lines[0]);
      const scheme=[legacy,retention,flat].find(keys=>keys.length===header.length&&new Set(header).size===header.length&&keys.every(k=>header.includes(k)));
      if(!scheme)throw Error('官方价表列结构变化，需检查解析器。');
      const separator=cells(lines[1]||'');
      if(separator.length!==header.length||!separator.every(c=>/^:?-+:?$/.test(c)))throw Error('官方价表分隔行异常。');
      for(const line of lines.slice(2)){
        const parts=cells(line);if(parts.length!==header.length)throw Error('价表行不完整，保留原价表。');
        const row=Object.fromEntries(header.map((key,i)=>[key,parts[i]]));
        const name=row.Model.replace(/\s*\(<272K context length\)$/, '');
        if(!/^[a-z][a-z0-9.-]{1,99}$/.test(name))throw Error('遇到无法识别的模型名称，需检查解析器。');
        const rates={threshold:Number(threshold[1])*1000};
        if(scheme===flat){
          rates.short=[price(row.Input),price(row['Cached input']),null,price(row.Output)];rates.long=[...rates.short];
        }else{
          for(const [key,prefix]of [['short','Short context'],['long','Long context']]){
            rates[key]=[price(row[`${prefix} input`]),price(row[`${prefix} cached input`]),scheme===legacy?price(row[`${prefix} cache writes`]):null,price(row[`${prefix} output`])];
            if(scheme===retention){
              const writes={'30m':price(row[`${prefix} 30m write`]),'12h':price(row[`${prefix} 12h write`])};
              if(Object.values(writes).some(n=>n!=null)){rates.cacheWrites||={};rates.cacheWrites[key]=writes;}
            }
          }
        }
        if(rates.short[0]==null||rates.short[3]==null)throw Error('缺少输入或输出价格。');
        const canonical={short:rates.short,long:rates.long,threshold:rates.threshold};
        if(rates.cacheWrites)canonical.cacheWrites=rates.cacheWrites;
        models[name]||={};
        if(models[name][tier]&&JSON.stringify(models[name][tier])!==JSON.stringify(canonical))throw Error('重复模型价格不一致，保留原价表。');
        models[name][tier]=canonical;count++;
      }
    }
    if (!count) throw Error('价表为空，保留原价表。');
  }
  if (found.size !== 4 || Object.keys(models).length < 5) throw Error('价表档位缺失或模型数量异常。');
  return Object.fromEntries(Object.entries(models).sort(([a],[b])=>a.localeCompare(b)));
}

function parseDeprecations(markdown) {
  if (!markdown.startsWith('# Deprecations') || !markdown.includes('Shutdown date')) throw Error('下架公告格式变化，保留已确认版本。');
  const result = {};
  let table = false;
  for (const line of markdown.split('\n')) {
    if (!line.trim().startsWith('|')) { table = false; continue; }
    const parts = cells(line);
    if (/^Shutdown date$/i.test(parts[0]) && /Model/i.test(parts[1] || '')) { table = true; continue; }
    if (!table || /^[-:]+$/.test(parts[0])) continue;
    const timestamp = Date.parse(parts[0] + ' UTC');
    if (!Number.isFinite(timestamp)) continue; // Relative/ambiguous dates are not invented.
    const names = [...(parts[1] || '').matchAll(/`([a-z][a-z0-9.-]+)`/g)].map(m=>m[1]);
    if (!names.length && /^[a-z][a-z0-9.-]+$/.test(parts[1] || '')) names.push(parts[1]);
    for (const name of names) result[name] ||= { shutdownDate: new Date(timestamp).toISOString().slice(0,10), replacement: (parts[2] || '').slice(0,200) };
  }
  return Object.fromEntries(Object.entries(result).sort(([a],[b])=>a.localeCompare(b)));
}

function changesBetween(before, after) {
  if (!before) return [{ kind:'baseline', model:'首次官方价格基线' }];
  const changes=[];
  for (const model of new Set([...Object.keys(before.models),...Object.keys(after.models)])) {
    if (!before.models[model]) changes.push({kind:'added',model});
    else if (!after.models[model]) changes.push({kind:'missing',model});
    else if (JSON.stringify(before.models[model]) !== JSON.stringify(after.models[model])) changes.push({kind:'changed',model});
  }
  for (const [model, value] of Object.entries(after.deprecations)) if (JSON.stringify(value)!==JSON.stringify(before.deprecations[model])) changes.push({kind:'deprecation',model,shutdownDate:value.shutdownDate});
  return changes;
}

// Never use a version first observed after the request. Discovery time is not
// claimed to be OpenAI's effective date. Existing charges are persisted once.
function quoteResponse(record, versions) {
  const at = record.requestedAt ?? record.at;
  const version = [...versions].reverse().find(v => v.observedAt <= at);
  const unknown = reason => ({ amount:null, reason, versionId:version?.id || null });
  if (!version) return unknown('historical_price_unavailable');
  const model = version.models[record.model];
  if (!model) return unknown('model_not_listed');
  const tierMap = {default:'standard',standard:'standard',priority:'fast',fast:'fast',flex:'flex',ultrafast:'ultrafast'};
  const assumedTier = !record.tier || record.tier==='unknown' || record.tier==='auto';
  const tier = assumedTier ? 'standard' : tierMap[record.tier];
  if (!tier || !model[tier]) return unknown('tier_not_listed');
  const rates = model[tier];
  const long = record.input > rates.threshold;
  const [input,cached,legacyWritten,output] = long ? rates.long : rates.short;
  const retainedWrites=rates.cacheWrites?.[long?'long':'short'];
  let written=legacyWritten;
  if (input==null || output==null) return unknown('context_rate_not_listed');
  if (record.written==null && (written!=null||retainedWrites)) return unknown('cache_write_count_missing');
  if(record.written>0&&retainedWrites){
    if(!Object.hasOwn(retainedWrites,record.cacheWriteTtl))return unknown('cache_write_ttl_missing');
    written=retainedWrites[record.cacheWriteTtl];
  }
  if (record.cached>0 && cached==null || record.written>0 && written==null) return unknown('cache_rate_not_listed');
  const fresh=record.input-record.cached-(record.written||0);
  if (fresh<0 || [fresh,record.cached,record.output,record.written||0].some(x=>!Number.isFinite(x)||x<0)) return unknown('invalid_usage');
  return { amount:(fresh*input+record.cached*(cached||0)+(record.written||0)*(written||0)+record.output*output)/1e6,
    versionId:version.id, reason:null, assumedTier, tier, long, effectiveDateUnconfirmed:true };
}

class Pricing {
  constructor(stateDir, options={}) {
    this.dir=path.join(stateDir,'pricing'); this.state=emptyState(); this.versions=[];
    this.fetch=options.fetch || fetch; this.now=options.now || Date.now; this.onChange=options.onChange || (()=>{});
    this.timeoutMs=options.timeoutMs??15000;
    this.running=false; this.loaded=false; this.closed=false; this.controller=null;
    this.ready=this.load(stateDir);
  }
  async load(stateDir) {
    try {
      await fs.mkdir(path.join(this.dir,'versions'),{recursive:true});
      await fs.mkdir(path.join(this.dir,'sources'),{recursive:true});
      try { this.state=JSON.parse(await fs.readFile(path.join(this.dir,'state.json'),'utf8')); } catch(e) { if(e.code!=='ENOENT') throw e; }
      if(this.state.schema!==1 || !Array.isArray(this.state.versions)) throw Error('Invalid cache');
      for(const meta of this.state.versions) {
        if(!/^[\d]+-[a-f0-9]{16}$/.test(meta.id)) throw Error('Invalid version');
        const version=JSON.parse(await fs.readFile(path.join(this.dir,'versions',`${meta.id}.json`),'utf8'));
        if(hash(JSON.stringify({models:version.models,deprecations:version.deprecations}))!==meta.digest) throw Error('Version checksum mismatch');
        this.versions.push(version);
      }
      // Preserve the pre-upgrade ccusage reference. It is not reinterpreted as
      // an official historical price, nor overwritten on later refreshes.
      try { const old=await fs.readFile(path.join(stateDir,'history.json'));await fs.writeFile(path.join(this.dir,'legacy-history.json'),old,{flag:'wx'}); } catch(e) { if(!['ENOENT','EEXIST'].includes(e.code)) throw e; }
    } catch { this.state.error='本地价格缓存读取或校验失败；请检查价格历史文件。'; this.broken=true; }
    this.loaded=true; this.onChange(this.versions);
  }
  status() {
    const latest=this.versions.at(-1),now=this.now();
    return { loaded:this.loaded,running:this.running,blocked:!!this.broken,error:this.state.error,lastAttempt:this.state.lastAttempt,
      lastSuccess:this.state.lastSuccess,nextCheck:this.state.nextCheck,stale:!this.state.lastSuccess||now-this.state.lastSuccess>DAY,
      manualAvailableAt:(this.state.lastAttempt||0)+30000,versionId:latest?.id||null,modelCount:Object.keys(latest?.models||{}).length,
      sources:SOURCES,effectiveDatePolicy:'observed_forward_only',deprecations:latest?.deprecations||{},
      versions:this.state.versions.slice(-30).reverse(),versionCount:this.state.versions.length };
  }
  async persist() {
    const file=path.join(this.dir,'state.json');await fs.writeFile(`${file}.tmp`,JSON.stringify(this.state,null,2));await fs.rename(`${file}.tmp`,file);
  }
  async source(name) {
    const previous=this.state.sources[name],headers={'Accept':'text/markdown','User-Agent':'CodexUsageDesk/0.2 (local pricing sync)'};
    if(previous?.etag)headers['If-None-Match']=previous.etag;
    if(previous?.modified)headers['If-Modified-Since']=previous.modified;
    const response=await this.fetch(SOURCES[name],{headers,redirect:'error',signal:this.controller.signal});
    if(response.status===304 && previous) {
      const text=await fs.readFile(path.join(this.dir,'sources',`${previous.digest}.md`),'utf8');
      if(hash(text)!==previous.digest)throw Error('缓存源文件校验失败。');
      return {text,meta:previous};
    }
    if(!response.ok)throw Error(`官方文档暂不可用（HTTP ${response.status}），沿用已保存版本。`);
    if(Number(response.headers.get('content-length'))>2*1024*1024)throw Error('官方文档体积超出限制，已停止检查。');
    const reader=response.body.getReader();let length=0,chunks=[];
    try { while(true){const {done,value}=await reader.read();if(done)break;length+=value.length;if(length>2*1024*1024)throw Error('官方文档体积超出限制。');chunks.push(value);} }
    finally { await reader.cancel().catch(()=>{}); }
    const text=Buffer.concat(chunks).toString('utf8'),digest=hash(text);
    if(/^\s*<!doctype html|^\s*<html/i.test(text))throw Error('返回内容不是官方 Markdown 价表。');
    try { await fs.writeFile(path.join(this.dir,'sources',`${digest}.md`),text,{flag:'wx'}); }catch(e){if(e.code!=='EEXIST')throw e;}
    return {text,meta:{url:SOURCES[name],digest,etag:response.headers.get('etag'),modified:response.headers.get('last-modified')}};
  }
  async check(manual=false) {
    if(!this.loaded || this.running || this.closed || this.broken)return false;
    const now=this.now();if(manual?now<(this.state.lastAttempt||0)+30000:now<this.state.nextCheck)return false;
    this.running=true;this.state.lastAttempt=now;this.state.nextCheck=now+DAY;this.state.error=null;
    this.controller=new AbortController();const timeout=setTimeout(()=>this.controller?.abort(),this.timeoutMs);
    try {
      await this.persist();
      const [prices,retired]=await Promise.all([this.source('pricing'),this.source('deprecations')]);
      const content={models:parsePricing(prices.text),deprecations:parseDeprecations(retired.text)};
      const previous=this.versions.at(-1),changes=changesBetween(previous,content);
      if(previous && changes.filter(c=>c.kind==='missing').length>Math.max(3,Object.keys(previous.models).length*.25))throw Error('官方价表一次移除大量模型，已保留原版本，需核对页面结构。');
      const digest=hash(JSON.stringify(content));
      if(previous?.digest!==digest) {
        const observedAt=this.now(),id=`${observedAt}-${digest.slice(0,16)}`;
        const version={schema:1,id,digest,observedAt,effectiveAt:null,effectiveDatePolicy:'observed_forward_only',...content,
          sources:{pricing:prices.meta,deprecations:retired.meta},changes};
        await fs.writeFile(path.join(this.dir,'versions',`${id}.json`),JSON.stringify(version,null,2),{flag:'wx'});
        const meta={id,digest,observedAt,effectiveAt:null,modelCount:Object.keys(content.models).length,changes};
        // Commit manifest before publishing; a failed write cannot activate a price.
        const next={...this.state,versions:[...this.state.versions,meta],sources:{pricing:prices.meta,deprecations:retired.meta},lastSuccess:this.now()};
        const old=this.state;this.state=next;try{await this.persist();}catch(e){this.state=old;throw e;}
        this.versions.push(version);this.onChange(this.versions);
      } else {
        this.state.sources={pricing:prices.meta,deprecations:retired.meta};this.state.lastSuccess=this.now();await this.persist();
      }
    } catch(e) {
      this.controller.abort();this.state.error=e.name==='AbortError'?'检查超过 15 秒，已停止；沿用已保存版本。':e.message;
      try{await this.persist();}catch{this.state.error='价格状态无法保存，已保留已加载版本。';}
    } finally {clearTimeout(timeout);this.running=false;this.controller=null;}
    return true;
  }
  close(){this.closed=true;this.controller?.abort();}
}
module.exports={Pricing,parsePricing,parseDeprecations,quoteResponse,changesBetween,SOURCES,DAY};
