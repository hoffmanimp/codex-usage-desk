'use strict';

// ccusage reads JSONL only. Its compatibility view contains usage and routing
// metadata, never prompts, reasoning, tool arguments/results or credentials.
const HISTORY_SOURCE_VERSION = 3;
const usageFields = ['input_tokens','prompt_tokens','input','cached_input_tokens','cache_read_input_tokens','cached_tokens',
  'cache_creation_input_tokens','cache_write_input_tokens','output_tokens','completion_tokens','output','reasoning_output_tokens','reasoning_tokens','total_tokens'];
function usage(value) {
  if (!value || typeof value !== 'object') return null;
  return Object.fromEntries(usageFields.filter(key => Number.isFinite(value[key]) && value[key] >= 0).map(key => [key,value[key]]));
}
function text(value) { return typeof value === 'string' ? value.slice(0,1024) : undefined; }
function model(value) { return {model:text(value?.model),model_name:text(value?.model_name),metadata:value?.metadata?{model:text(value.metadata.model)}:undefined}; }
function historyRow(row) {
  const p = row.payload || {};
  let payload;
  if (row.type === 'session_meta') {
    payload = {id:text(p.id),thread_id:text(p.thread_id),timestamp:text(p.timestamp),originator:text(p.originator),
      forked_from_id:text(p.forked_from_id),parent_thread_id:text(p.parent_thread_id)};
    if (typeof p.source === 'string') payload.source = text(p.source);
    else if (p.source?.subagent) payload.source = {subagent:{thread_spawn:{parent_thread_id:text(p.source.subagent.thread_spawn?.parent_thread_id)}}};
  } else if (row.type === 'turn_context') {
    payload = {...model(p),thread_id:text(p.thread_id)};
  } else if (row.type === 'token_usage_record' && p.response_id && p.usage) {
    payload = {...model(p),response_id:text(p.response_id),thread_id:text(p.thread_id),turn_id:text(p.turn_id),
      usage:usage(p.usage),thread_token_usage:usage(p.thread_token_usage)};
  } else if (row.type === 'event_msg' && p.type === 'token_count' && p.info) {
    payload = {...model(p),type:'token_count',thread_id:text(p.thread_id),info:{...model(p.info),
      total_token_usage:usage(p.info.total_token_usage),last_token_usage:usage(p.info.last_token_usage)}};
  } else if (row.type === 'compacted') {
    payload = {compaction_response_id:text(p.compaction_response_id)};
  } else if (row.type === 'event_msg' && p.type === 'thread_settings_applied') {
    payload = {type:p.type,thread_settings:{service_tier:text(p.thread_settings?.service_tier)}};
  } else if (row.type === 'event_msg' && ['task_started','task_complete','turn_aborted'].includes(p.type)) {
    payload = {type:p.type,thread_id:text(p.thread_id),turn_id:text(p.turn_id)};
  } else return null;
  return {timestamp:row.timestamp,type:row.type,payload};
}
module.exports = { historyRow, HISTORY_SOURCE_VERSION };
