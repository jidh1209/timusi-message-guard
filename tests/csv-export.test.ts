import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Archive } from '../src/db/archive.js';
import { HistoryEngine } from '../src/history/history-engine.js';
import { startLocalServer } from '../src/server/local-web.js';
import { csvTimeFormatter } from '../src/server/csv-export.js';
import { DEFAULT_SETTINGS, type MessageObservation } from '../src/model.js';
import { batch, message, ACCOUNT_A, ACCOUNT_B, CID } from './helpers.js';

// Independent CSV reader: quoted commas, doubled quotes and embedded newlines.
function parseCsv(text: string, firstHeader = '会话名称'): Record<string,string>[] {
  const rows: string[][] = []; let fields: string[] = [], value = '', quoted = false;
  const input = text.replace(/^\uFEFF/, '');
  for (let i = 0; i < input.length; i++) {
    const char = input[i]!;
    if (char === '"') {
      if (quoted && input[i + 1] === '"') { value += '"'; i++; }
      else quoted = !quoted;
    } else if (char === ',' && !quoted) { fields.push(value); value = ''; }
    else if (char === '\r' && input[i + 1] === '\n' && !quoted) {
      fields.push(value); rows.push(fields); fields = []; value = ''; i++;
    } else value += char;
  }
  assert.equal(quoted, false, 'CSV must not end inside a quoted cell');
  assert.equal(value, '', 'CSV must end with CRLF'); assert.deepEqual(fields, []);
  const headers = rows.shift()!; assert.equal(headers[0], firstHeader);
  return rows.map(row => {
    assert.equal(row.length, headers.length, 'Every record must have all columns');
    return Object.fromEntries(headers.map((header, i) => [header, row[i]!]));
  });
}
async function setup(t: TestContext, filename = ':memory:') {
  const archive = new Archive(filename), engine = new HistoryEngine(archive);
  const server = await startLocalServer({archive, webDir:fileURLToPath(new URL('../../web/', import.meta.url)),
    dataDir:'synthetic-csv-tests', demo:true, getStatus:()=>({state:'demo'}), getSettings:()=>DEFAULT_SETTINGS,
    updateSettings:async()=>{}, refresh:()=>{}, shutdown:()=>{}}, 0);
  t.after(async()=>{await server.close(); archive.close();});
  const base = `http://127.0.0.1:${server.port}/api/messages`, headers = {Authorization:`Bearer ${server.token}`};
  const get = (params: Record<string,string> = {}) => fetch(`${base}/export?${new URLSearchParams(params)}`, {headers});
  const csv = async (params: Record<string,string> = {}) => {
    const response = await get(params); assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'text/csv; charset=utf-8');
    assert.match(response.headers.get('content-disposition')!, /^attachment; filename="timusi-messages-.*\.csv"$/);
    const bytes = new Uint8Array(await response.arrayBuffer()); assert.deepEqual([...bytes.slice(0,3)], [239,187,191]);
    return parseCsv(new TextDecoder().decode(bytes), params.layout === 'compact' ? '发送人' : '会话名称');
  };
  return {archive, engine, server, base, headers, get, csv};
}
const scope = {source:'source-a', account:ACCOUNT_A, conversation:CID};
function observed(id: string, body: string, sentAt: string | null, extra: Partial<MessageObservation> = {}): MessageObservation {
  return {...message(), messageId:id, body, bodyHash:`hash-${body}`, sentAt, ...extra};
}

test('CSV exports the entire selected conversation, keeps accounts/sources separate and sorts chronologically', async t=>{
  // Given: 125 messages plus identical IDs belonging to account B, another source and another chat.
  const {engine, base, headers, csv} = await setup(t);
  const messages = Array.from({length:125}, (_,i)=>observed(`csv-${i}`, `正文 ${i}`, new Date(Date.UTC(2026,8,20,0,0,i)).toISOString()));
  engine.ingest(batch([...messages, observed('csv-0','账户 B 内容',messages[0]!.sentAt,{accountId:ACCOUNT_B}),
    observed('other-chat','其他会话',messages[0]!.sentAt,{conversationId:'19:other@thread.v2'})]));
  engine.ingest(batch([observed('csv-0','来源 B 内容',messages[0]!.sentAt)],1,{sourceId:'source-b'}));
  // When: list is one page; export requests the same precise conversation.
  const response = await fetch(`${base}?${new URLSearchParams({...scope,limit:'50'})}`,{headers});
  assert.equal(response.status,200); const listing = await response.json() as {total:number;items:unknown[]};
  assert.equal(listing.total,125); assert.equal(listing.items.length,50);
  const rows = await csv(scope);
  // Then: all 125 intended bodies, identities and timestamps survive, with no cross-account/source records.
  assert.deepEqual(rows.map(r=>r['正文']),messages.map(m=>m.body));
  assert.deepEqual(rows.map(r=>r['消息ID']),messages.map(m=>m.messageId));
  assert.equal(rows.every(r=>r['账户ID']===ACCOUNT_A && r['缓存来源ID']==='source-a' && r['会话ID']===CID),true);
  assert.deepEqual((await csv({...scope,account:ACCOUNT_B})).map(r=>r['正文']),['账户 B 内容']);
  assert.deepEqual((await csv({...scope,source:'source-b'})).map(r=>r['正文']),['来源 B 内容']);
  assert.deepEqual(await csv({...scope,account:'nonexistent-account'}),[]);
});

test('CSV retains saved pre-deletion text and every version without inventing an uncaptured original',async t=>{
  // Given: capture, edit, delete; a separate message is first observed after deletion.
  const {engine,csv} = await setup(t);
  engine.ingest(batch([message()])); engine.ingest(batch([message('edited-message')],2));
  engine.ingest(batch([message('deleted-message'), {...message('deleted-message'),messageId:'never-captured'}],3));
  // When: export latest bodies and then history selected by a keyword found only in V1.
  const latest=await csv({...scope,status:'deleted'});
  const saved=latest.find(r=>r['消息ID']===message().messageId)!;
  const absent=latest.find(r=>r['消息ID']==='never-captured')!;
  assert.equal(saved['正文'],'今晚 9 点上线'); assert.equal(saved['当前状态'],'已删除 / 撤回');
  assert.equal(saved['版本号'],'2'); assert.equal(saved['已保存版本数'],'2');
  assert.equal(saved['删除时间（客户端）'],csvTimeFormatter('UTC')(message('deleted-message').deletedAt));
  assert.notEqual(saved['删除时间（客户端）'],saved['最近删除标记观察时间']);
  assert.equal(absent['正文'],''); assert.equal(absent['版本号'],'');
  assert.equal(absent['已保存版本数'],'0'); assert.equal(absent['归档说明'],'首次归档时已删除，未保存到原文');
  const versions=await csv({...scope,q:'8 点',versions:'all'});
  // Then: old-version search exports both saved versions, with distinct observation and edit times.
  assert.deepEqual(versions.map(r=>[r['版本号'],r['正文'],r['版本记录类型']]),[['1','今晚 8 点上线','首次保存'],['2','今晚 9 点上线','正文编辑']]);
  assert.equal(versions[0]!['版本编辑时间（客户端）'],'');
  assert.equal(versions[1]!['版本编辑时间（客户端）'],csvTimeFormatter('UTC')(message('edited-message').editedAt));
  assert.deepEqual((await csv({...scope,q:'8 点'})).map(r=>r['正文']),['今晚 9 点上线']);
  assert.equal((await csv({...scope,versions:'all'})).length,3);
});

test('CSV date range includes local start and final millisecond, excludes next midnight and unknown times',async t=>{
  // Given: exact Singapore-day boundaries plus an unknown send time.
  const {engine,csv,base,headers}=await setup(t);
  const times=['2026-09-18T15:59:59.999Z','2026-09-18T16:00:00.000Z','2026-09-19T15:59:59.999Z','2026-09-19T16:00:00.000Z',null];
  engine.ingest(batch(times.map((at,i)=>observed(`date-${i}`,`边界 ${i}`,at))));
  const filter={...scope,from:'2026-09-18T16:00:00.000Z',before:'2026-09-19T16:00:00.000Z'};
  // When: list and export use the same half-open UTC instants.
  const response=await fetch(`${base}?${new URLSearchParams(filter)}`,{headers});assert.equal(response.status,200);
  const list=await response.json() as {items:{messageId:string}[]};
  const rows=await csv({...filter,timeZone:'Asia/Singapore'});
  // Then: exactly the two messages sent on September 19, not archive-observation substitutes.
  assert.deepEqual(rows.map(r=>r['消息ID']),['date-1','date-2']);
  assert.deepEqual(rows.map(r=>r['消息ID']),list.items.map(r=>r.messageId).reverse());
  assert.deepEqual(rows.map(r=>r['发送时间']),['2026-09-19T00:00:00.000+08:00','2026-09-19T23:59:59.999+08:00']);
  const unlimited=await csv(scope);assert.equal(unlimited.length,5);assert.equal(unlimited.find(r=>r['消息ID']==='date-4')!['发送时间'],'');
  assert.equal(csvTimeFormatter('America/New_York')('2026-03-08T06:59:59.999Z'),'2026-03-08T01:59:59.999-05:00');
  assert.equal(csvTimeFormatter('America/New_York')('2026-03-08T07:00:00.000Z'),'2026-03-08T03:00:00.000-04:00');
});

test('CSV preserves Chinese, quotes, multiline text and attachment metadata and neutralizes spreadsheet formulas',async t=>{
  // Given: synthetic spreadsheet-sensitive cells and exact literal SQL wildcard text.
  const {engine,csv}=await setup(t);
  const bodies=['中文, "引号"\r\n第二行 😀','100%_\\路径', '=SUM(1,2)', ' +1', '-2', '@name', '\ttext','\rtext','\ntext','00123','1234567890123456789'];
  engine.ingest(batch(bodies.map((body,i)=>observed(`special-${i}`,body,new Date(Date.UTC(2026,8,20,0,0,i)).toISOString(),{
    senderName:'=sender', senderId:'000123',attachments:[{id:'att',name:'报告, "终版".pdf',type:'file',reference:'https://example.test/report'}]
  }))));
  // When/Then: parsing downloaded CSV yields intact values; dangerous cells have a literal apostrophe prefix.
  const rows=await csv(scope);
  assert.deepEqual(rows.map(r=>r['正文']),[bodies[0],bodies[1],...bodies.slice(2).map(body=>`'${body}`)]);
  assert.equal(rows[0]!['发送者'],"'=sender");assert.equal(rows[0]!['发送者ID'],"'000123");
  assert.equal(rows[0]!['附件名称'],'报告, "终版".pdf');assert.equal(rows[0]!['附件引用'],'https://example.test/report');
  assert.deepEqual((await csv({...scope,q:'%_\\'})).map(r=>r['正文']),[bodies[1]]);
});

test('CSV rejects unauthenticated, cross-origin and invalid export requests without returning message bodies',async t=>{
  // Given: protected archive containing a known message; When: invalid access/filter requests.
  const {engine,base,headers,get}=await setup(t);engine.ingest(batch([message()]));
  for(const [requestHeaders,status,error] of [[{},401,'open_from_tray'],[{Authorization:'Bearer invalid'},401,'open_from_tray'],[{...headers,Origin:'https://example.test'},403,'cross_origin_denied']] as const){
    const response=await fetch(`${base}/export`,{headers:requestHeaders});assert.equal(response.status,status);assert.deepEqual(await response.json(),{error});
  }
  const cases: [Record<string,string>,string][] = [
    [{layout:'unknown'},'invalid_export_layout'],
    [{limit:'50'},'invalid_export_parameter'],[{versions:'every'},'invalid_export_versions'],[{timeZone:'not-a-zone'},'invalid_time_zone'],
    [{conversation:CID},'incomplete_conversation_filter'],[{status:'unknown'},'invalid_status_filter'],[{q:'a'.repeat(501)},'query_too_long'],
    [{from:'invalid'},'invalid_date_filter'],[{from:'2026-02-30T00:00:00.000Z'},'invalid_date_filter'],
    [{from:'2026-09-21T00:00:00.000Z',before:'2026-09-20T00:00:00.000Z'},'invalid_date_range'],
    [{from:'2026-09-20T00:00:00.000Z',before:'2026-09-20T00:00:00.000Z'},'invalid_date_range']
  ];
  // Then: exact errors, no success fallback or partially generated CSV.
  for(const [params,error] of cases){const response=await get(params);assert.equal(response.status,400,JSON.stringify(params));assert.deepEqual(await response.json(),{error});}
  const duplicate=await fetch(`${base}/export?account=a&account=b`,{headers});assert.equal(duplicate.status,400);assert.deepEqual(await duplicate.json(),{error:'invalid_export_parameter'});
});

test('compact CSV contains exactly sender, unchanged message and send time with the same filters as full export',async t=>{
  // Given: two accounts, multiline text, formula-like text and an unknown send time.
  const {engine,csv,get}=await setup(t);
  engine.ingest(batch([
    observed('compact-1','中文, "引号"\r\n第二行 😀','2026-09-20T01:02:03.456Z',{senderName:'张三'}),
    observed('compact-2','=SUM(1,2)',null,{senderName:'李四'}),
    observed('compact-1','另一账户的正文','2026-09-20T01:02:03.456Z',{accountId:ACCOUNT_B})
  ]));
  // When: export both formats with the same conversation filter and timezone.
  const params={...scope,timeZone:'Asia/Singapore'};
  const compact=await csv({...params,layout:'compact'}),full=await csv({...params,layout:'full'});
  // Then: only three columns, no metadata, truncation, invented time or cross-account data.
  assert.equal(compact.length,2);
  for(const row of compact)assert.deepEqual(Object.keys(row),['发送人','消息','发送时间']);
  assert.deepEqual(compact,full.map(r=>({'发送人':r['发送者'],'消息':r['正文'],'发送时间':r['发送时间']})));
  assert.deepEqual(compact.find(r=>r['发送人']==='张三'),{'发送人':'张三','消息':'中文, "引号"\r\n第二行 😀','发送时间':'2026-09-20T09:02:03.456+08:00'});
  assert.deepEqual(compact.find(r=>r['发送人']==='李四'),{'发送人':'李四','消息':"'=SUM(1,2)",'发送时间':''});
  assert.deepEqual(await csv({...params,layout:'compact',q:'第二行',from:'2026-09-20T00:00:00.000Z',before:'2026-09-21T00:00:00.000Z'}),compact.filter(r=>r['发送人']==='张三'));
  assert.deepEqual(await csv({...params,layout:'compact',q:'不存在的正文'}),[]);
  assert.deepEqual(await csv(params),full);
  const response=await get({...params,layout:'compact'});assert.equal(response.status,200);
  assert.match(response.headers.get('content-disposition')!,/timusi-messages-compact-/);await response.arrayBuffer();
});

test('compact CSV supports complete conversations and optional saved history without adding metadata columns',async t=>{
  // Given: more than a page of messages plus edited/deleted history and an uncaptured original.
  const {engine,csv}=await setup(t);
  const many=Array.from({length:60},(_,i)=>observed(`compact-many-${i}`,`记录 ${i}`,null));
  engine.ingest(batch([message(),...many]));
  engine.ingest(batch([message('edited-message'),...many],2));
  engine.ingest(batch([message('deleted-message'),...many,{...message('deleted-message'),messageId:'compact-uncaptured'}],3));
  // When/Then: latest mode exports all 62 messages; history adds one saved version, preserving exact bodies.
  const latest=await csv({...scope,layout:'compact'});assert.equal(latest.length,62);
  assert.equal(latest.filter(r=>r['消息']==='').length,1);
  const history=await csv({...scope,layout:'compact',versions:'all'});assert.equal(history.length,63);
  const matched=await csv({...scope,layout:'compact',versions:'all',q:'8 点'});
  assert.deepEqual(matched.map(r=>r['消息']),['今晚 8 点上线','今晚 9 点上线']);
  for(const row of history)assert.deepEqual(Object.keys(row),['发送人','消息','发送时间']);
});

test('disk export holds one snapshot while concurrent archive writes remain available',async t=>{
  // Given: real WAL database in an isolated temp directory cleaned up after the test.
  const folder=fs.mkdtempSync(path.join(os.tmpdir(),'tmg-csv-'));
  const filename=path.join(folder,`snapshot-${process.pid}-${Date.now()}.db`);
  const {archive,engine,csv}=await setup(t,filename);
  t.after(()=>{fs.rmSync(folder,{recursive:true,force:true});});
  engine.ingest(batch([message()]));
  // When: begin iterating, then commit a newer body through an independent writer.
  const rows=archive.exportRows({},true);const first=rows.next();assert.equal(first.done,false);assert.equal(first.value!.body,'今晚 8 点上线');
  const writer=new Archive(filename);
  try{new HistoryEngine(writer).ingest(batch([message('edited-message')],2));assert.equal(rows.next().done,true);}
  finally{rows.return(undefined);writer.close();}
  // Then: the first export remains unchanged and the next download sees the completed edit.
  assert.deepEqual((await csv({versions:'all'})).map(r=>r['正文']),['今晚 8 点上线','今晚 9 点上线']);
  assert.equal(archive.stats().versions,2);
});

test('large CSV can be cancelled while local search remains responsive',async t=>{
  // Given: a large deterministic export exceeding socket buffers and one event-loop yield.
  const {engine,base,headers}=await setup(t);
  engine.ingest(batch(Array.from({length:512},(_,i)=>observed(`large-${i}`,`记录 ${i}: ${'x'.repeat(8192)}`,null))));
  const controller=new AbortController();
  const response=await fetch(`${base}/export`,{headers,signal:controller.signal});assert.equal(response.status,200);
  const reader=response.body!.getReader();const first=await reader.read();assert.equal(first.done,false);
  // When: another request runs during the download, then the user aborts the download.
  const listing=await fetch(`${base}?q=${encodeURIComponent('记录 511:')}`,{headers});assert.equal(listing.status,200);
  const result=await listing.json() as {total:number;items:{messageId:string}[]};
  assert.equal(result.total,1);assert.equal(result.items[0]!.messageId,'large-511');
  controller.abort();await reader.cancel().catch((error:Error)=>assert.equal(error.name,'AbortError'));
  // Then: cancellation does not stop the local service or damage archived data.
  const after=await fetch(`${base}?limit=1`,{headers});assert.equal(after.status,200);
  assert.equal((await after.json() as {total:number}).total,512);
});
