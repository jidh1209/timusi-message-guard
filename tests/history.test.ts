import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Archive } from '../src/db/archive.js';
import { HistoryEngine } from '../src/history/history-engine.js';
import { batch, message, ACCOUNT_B } from './helpers.js';

function setup(t: { after(fn: () => void): void }) { const archive = new Archive(':memory:'); t.after(()=>archive.close()); return { archive, engine:new HistoryEngine(archive) }; }
const row = (a: Archive) => a.db.prepare('SELECT * FROM messages ORDER BY id').get()!;
const versions = (a: Archive) => a.db.prepare('SELECT version,body,event_type FROM message_versions ORDER BY version').all();

test('capture → edit → delete keeps BOTH exact bodies and explicit deletion evidence',t=>{
  const {archive:a,engine:e}=setup(t);
  e.ingest(batch([message()])); e.ingest(batch([message('edited-message')],2)); e.ingest(batch([message('deleted-message')],3));
  assert.deepEqual(versions(a).map(v=>v.body),['今晚 8 点上线','今晚 9 点上线']);
  assert.equal(row(a).status,'deleted'); assert.equal(row(a).current_version,2);
  assert.equal(row(a).deletion_evidence,'properties.deletetime');
  assert.deepEqual(a.db.prepare('SELECT event_type FROM message_events ORDER BY id').all().map(v=>v.event_type),['captured','edited','deleted']);
});
test('identical scans and metadata changes are idempotent',t=>{
  const {archive:a,engine:e}=setup(t); const b=batch([message()]); e.ingest(b); e.ingest(b);
  e.ingest(batch([message('original-message',{version:'1789453300000',properties:{emotions:[{count:9}],files:'[]',cards:'[]'}})],2));
  assert.equal(versions(a).length,1); assert.equal(row(a).status,'active');
});
test('stale locale revision cannot overwrite a newer body',t=>{
  const {archive:a,engine:e}=setup(t);e.ingest(batch([message('edited-message')]));
  e.ingest(batch([{...message(),sourceSequence:99999}],2));
  assert.equal(versions(a)[0]!.body,'今晚 9 点上线');assert.equal(versions(a).length,1);
});
test('A → B → A keeps all three versions',t=>{
  const {archive:a,engine:e}=setup(t); e.ingest(batch([message()]));e.ingest(batch([message('edited-message')],2));
  e.ingest(batch([message('original-message',{version:'1789453990000'})],3));
  assert.deepEqual(versions(a).map(v=>v.body),['今晚 8 点上线','今晚 9 点上线','今晚 8 点上线']);
});
test('initial already-deleted record does not invent a recovered original',t=>{
  const {archive:a,engine:e}=setup(t);e.ingest(batch([message('deleted-message')]));
  assert.equal(row(a).status,'deleted');assert.equal(row(a).current_version,0);assert.equal(versions(a).length,0);
});
test('initial edited record captures only the observed version',t=>{
  const {archive:a,engine:e}=setup(t);e.ingest(batch([message('edited-message')]));
  assert.equal(versions(a).length,1);assert.equal(row(a).status,'edited');
  assert.equal(a.db.prepare('SELECT evidence FROM message_events').get()!.evidence,'already_edited_at_first_capture');
});
test('partial/unknown schema batch changes neither body nor disappearance counters',t=>{
  const {archive:a,engine:e}=setup(t);e.ingest(batch([message()]));
  e.ingest(batch([message('edited-message')],2,{complete:false,issues:['undecodable_teams_records']}));
  e.ingest(batch([],3,{complete:false,issues:['partial_leveldb_snapshot']}));
  assert.equal(versions(a).length,1);assert.equal(row(a).status,'active');assert.equal(row(a).missing_count,0);
  assert.equal(a.db.prepare('SELECT SUM(errors) AS n FROM scan_runs').get()!.n,2);
});
test('missing entire conversation/cache does not mean deleted',t=>{
  const {archive:a,engine:e}=setup(t);e.ingest(batch([message()]));
  for(let n=2;n<7;n++)e.ingest(batch([],n,{coverage:[],conversations:[]}));
  assert.equal(row(a).status,'active');assert.equal(row(a).missing_count,0);
});
test('N fresh changed-chain observations stay uncertain; unchanged chain does not count',t=>{
  const {archive:a,engine:e}=setup(t);e.ingest(batch([message()]));e.ingest(batch([],2));
  assert.equal(row(a).status,'possibly_missing');
  e.ingest(batch([],3,{coverage:batch([],2).coverage}));assert.equal(row(a).missing_count,1);
  e.ingest(batch([],4));e.ingest(batch([],5));
  assert.equal(row(a).status,'possibly_deleted');assert.equal(row(a).missing_count,3);assert.equal(versions(a).length,1);
  e.ingest(batch([message()],6));assert.equal(row(a).status,'active');assert.equal(row(a).missing_count,0);
});
test('cache sequence reset cannot advance suspicion',t=>{
  const {archive:a,engine:e}=setup(t);e.ingest(batch([message()],8));e.ingest(batch([],9,{maxSequence:1}));
  assert.equal(row(a).status,'active');assert.equal(row(a).missing_count,0);
});
test('deleted record is restored only by a strictly newer source revision',t=>{
  const {archive:a,engine:e}=setup(t);e.ingest(batch([message()]));e.ingest(batch([message('deleted-message')],2));
  e.ingest(batch([message('edited-message')],3));assert.equal(row(a).status,'deleted');
  e.ingest(batch([message('edited-message',{version:'1789455000000'})],4));
  assert.equal(row(a).status,'edited');assert.equal(row(a).deleted_at,null);assert.equal(versions(a).length,2);
});
test('account A and account B with identical message IDs keep isolated histories',t=>{
  const {archive:a,engine:e}=setup(t);const b=message('original-message',{content:'<p>B 的独立消息</p>'},ACCOUNT_B);
  e.ingest(batch([message(),b]));e.ingest(batch([message('edited-message'),b],2));
  const rows=a.db.prepare('SELECT account_id,current_version FROM messages ORDER BY account_id').all();
  assert.deepEqual(rows.map(r=>r.current_version),[2,1]);
  assert.equal(a.search({accountId:ACCOUNT_B}).items[0]!.body,'B 的独立消息');
});
test('same account across different database sources is isolated',t=>{
  const {archive:a,engine:e}=setup(t);e.ingest(batch([message()]));e.ingest(batch([message('edited-message')],2,{sourceId:'source-b'}));
  assert.equal(a.stats().messages,2);assert.equal(a.search({sourceId:'source-a'}).items[0]!.body,'今晚 8 点上线');
});
test('attachment-only change is retained and distinguished from body edit',t=>{
  const {archive:a,engine:e}=setup(t);e.ingest(batch([message()]));
  e.ingest(batch([message('original-message',{version:'1789453400000',properties:{files:JSON.stringify([{id:'file-1',fileName:'部署说明.pdf',fileType:'pdf'}]),cards:'[]'}})],2));
  assert.deepEqual(versions(a).map(v=>v.event_type),['captured','attachment_changed']);
});
test('search finds OLD versions, Chinese substrings and literal SQL wildcard characters',t=>{
  const {archive:a,engine:e}=setup(t);e.ingest(batch([message()]));e.ingest(batch([message('edited-message')],2));
  const result=a.search({query:'8 点'});assert.equal(result.total,1);assert.equal(result.items[0]!.matchedVersion,1);assert.equal(result.items[0]!.body,'今晚 9 点上线');
  assert.equal(a.search({query:"%' OR 1=1 --"}).total,0);assert.equal(a.search({query:'%'}).total,0);
});
test('invalid duplicate batch rolls back atomically',t=>{
  const {archive:a,engine:e}=setup(t);assert.throws(()=>e.ingest(batch([message(),message()])));
  assert.equal(a.stats().messages,0);assert.equal(a.db.prepare('SELECT COUNT(*) AS n FROM scan_runs').get()!.n,0);
});
test('restart keeps body versions and deletion state in a real SQLite file',t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'tmg-restart-'));
  t.after(()=>{fs.rmSync(dir,{recursive:true,force:true});});
  const file=path.join(dir,'archive.db');
  let a=new Archive(file);const e=new HistoryEngine(a);e.ingest(batch([message()]));e.ingest(batch([message('edited-message')],2));e.ingest(batch([message('deleted-message')],3));a.close();
  a=new Archive(file);assert.equal(a.stats().messages,1);assert.equal(row(a).status,'deleted');assert.equal(versions(a).length,2);assert.equal(a.db.prepare('PRAGMA integrity_check').get()!.integrity_check,'ok');a.close();
});
