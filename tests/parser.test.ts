import test from 'node:test';
import assert from 'node:assert/strict';
import { serialize } from 'node:v8';
import type { Snapshot, StoreBucket } from 'libzaungast/format';
import { normalizeMessage, accountFromDatabase, TeamsSchemaParser } from '../src/parser/teams-schema.js';
import { normalizeBody, normalizeAttachments, timestamp } from '../src/parser/normalizer.js';
import { validateWal,indexedDbPrefix } from '../src/reader/snapshot.js';
import { fixture, message, ACCOUNT_A, CID, CHAIN } from './helpers.js';
const context={accountId:ACCOUNT_A,conversationId:CID,chainKey:CHAIN,sequence:1};

test('real Windows field shapes support create, edit and delete tombstones',()=>{
  assert.equal(message().body,'今晚 8 点上线');assert.equal(message('edited-message').editedAt,'2026-09-15T06:23:00.000Z');
  assert.equal(message('deleted-message').deleted,true);assert.equal(message('deleted-message').body,'');
});
test('HTML attributes/reactions do not alter body; text and entities preserve meaning',()=>{
  assert.equal(normalizeBody('<p data-track="a">A&nbsp;&amp; 中文 &copy; &#x1F642;</p>',true),normalizeBody('<p class="new">A &amp; 中文 © 🙂</p>',true));
  assert.equal(normalizeBody('a < b > c\n  code',false),'a < b > c\n  code');
  assert.equal(normalizeBody('<p>一行</p><p>第二行</p>',true),'一行\n第二行');
});
test('HTML script/style are not retained as message text',()=>assert.equal(normalizeBody('<style>body{}</style><p>你好</p><script>fetch("x")</script>',true),'你好'));
test('deletionInfo alone, false flags, zero time, or failed deletion are NOT proof',()=>{
  for(const override of [
    {deletionInfo:{canBeUndeleted:true,showMessageAsDeleted:false}},
    {properties:{deletetime:0}},
    {properties:{deletetime:1789453560000},deletionInfo:{deleteFailed:true}}
  ])assert.equal(normalizeMessage({...fixture(),...override},context)!.deleted,false);
});
test('system deletion string milliseconds is recognized without requiring a nonempty body',()=>{
  const m=normalizeMessage({...fixture(),type:'',content:undefined,properties:{deletetime:'1789453560000',systemdelete:'true'}},context)!;
  assert.equal(m.deleted,true);assert.equal(m.body,'');
});
test('native ID is required and identity mismatch is rejected',()=>{
  assert.throws(()=>normalizeMessage({...fixture(),id:''},context),/native_identity/);
  assert.throws(()=>normalizeMessage({...fixture(),conversationId:'other'},context),/identity_mismatch/);
  assert.equal(message().messageId,'1789453200000');
});
test('wrong body and attachment JSON fail explicitly',()=>{
  assert.throws(()=>normalizeMessage({...fixture(),content:{text:'unexpected'}},context),/invalid_message_body/);
  assert.throws(()=>normalizeMessage({...fixture(),properties:{files:'broken-json'}},context),/invalid_files_json/);
});
test('empty text is not deletion; unsent and system activity are excluded',()=>{
  assert.equal(normalizeMessage({...fixture(),content:''},context)!.deleted,false);
  assert.equal(normalizeMessage({...fixture(),state:0},context),null);
  assert.equal(normalizeMessage({...fixture(),messageType:'ThreadActivity/AddMember'},context),null);
});
test('attachment references discard query tokens without downloading content',()=>{
  const a=normalizeAttachments({files:JSON.stringify([{id:'f',fileName:'报告.pdf',objectUrl:'https://example.test/file?token=secret'}])},'');
  assert.equal(a[0]!.reference,'https://example.test/file');assert.equal(a[0]!.name,'报告.pdf');
});
test('account identity excludes locale and includes tenant plus user',()=>{
  assert.equal(accountFromDatabase('Teams:replychain-manager:react-web-client:tenant-a:user-a:zh-cn'),ACCOUNT_A);
  assert.equal(accountFromDatabase('Teams:replychain-manager:react-web-client:tenant-a:user-a:en-us'),ACCOUNT_A);
  assert.equal(accountFromDatabase('Teams:replychain-manager:react-web-client:tenant-a:user-a:zh-Hans-CN'),ACCOUNT_A);
  assert.equal(accountFromDatabase('Teams:replychain-manager:react-web-client:tenant-a:user-a:es-419'),ACCOUNT_A);
  assert.equal(accountFromDatabase('unexpected'),null);
});
test('invalid dates and zero sentinels never fabricate a timestamp',()=>{
  assert.equal(timestamp(0),null);assert.equal(timestamp('bad'),null);assert.equal(timestamp(true),null);
});
function snapshot(raws: Record<string,unknown>[],seqs:number[] = raws.map((_,i)=>i+1)):Snapshot {
  const buckets=new Map<string,StoreBucket>();
  raws.forEach((m,i)=>{
    const id=i+1;const dbName=`Teams:replychain-manager:react-web-client:tenant-a:user-a:${i?'en-us':'zh-cn'}`;
    buckets.set(`${id}:1`,{dbId:id,osId:1,dbName,storeName:'replychains',maxSeq:seqs[i]!,records:[{
      key:Buffer.from([id,1,1,1]),seq:seqs[i]!,type:1,value:Buffer.concat([Buffer.from([1]),serialize({conversationId:CID,replyChainId:CHAIN,messageMap:{'creator-plus-id':m}})])
    }]});
  });
  return {buckets,dbNames:new Map([...buckets.values()].map(b=>[b.dbId,b.dbName!])),storeNames:new Map([...buckets.keys()].map(k=>[k,'replychains'])),maxSeq:Math.max(0,...seqs),rawCount:raws.length,uniqueCount:raws.length,lossy:false};
}
const input={sourceId:'test',sourcePath:'fixture',signature:'test',observedAt:'2026-09-15T08:00:00.000Z'};
test('public Chromium/V8 decoder + adapter deduplicates locale caches by newest native revision',()=>{
  const p=new TeamsSchemaParser();const b=p.parse(snapshot([fixture('edited-message'),fixture()],[1,200]),input);
  assert.deepEqual(b.issues,[]);assert.equal(b.complete,true);assert.equal(b.messages.length,1);assert.equal(b.messages[0]!.body,'今晚 9 点上线');
  const again=p.parse(snapshot([fixture('edited-message'),fixture()],[1,200]),input);
  assert.equal(again.metrics.reusedRecords,2);assert.equal(again.messages[0]!.body,'今晚 9 点上线');
});
test('unknown/corrupt schema is not silently reported as a healthy empty cache',()=>{
  const p=new TeamsSchemaParser();const s=snapshot([fixture()]);s.buckets.clear();
  assert.equal(p.parse(s,input).complete,false);
  const invalid=p.parse(snapshot([{...fixture(),content:42}]),input);assert.equal(invalid.complete,false);assert.ok(invalid.issues.includes('invalid_message_body'));
});
test('WAL validation detects torn records, invalid CRC, and accepts zero padding',()=>{
  assert.equal(validateWal(Buffer.alloc(32768)),true);
  const invalid=Buffer.alloc(10);invalid.writeUInt16LE(20,4);invalid[6]=1;assert.equal(validateWal(invalid),false);
  const corrupt=Buffer.alloc(20);corrupt.writeUInt16LE(12,4);corrupt[6]=1;assert.equal(validateWal(corrupt),false);
});
test('projection decodes multi-byte object store IDs without confusing index rows',()=>{
  assert.deepEqual(indexedDbPrefix(Buffer.from([0,9,3,1])),{databaseId:9,objectStoreId:3,indexId:1});
  assert.deepEqual(indexedDbPrefix(Buffer.from([4,9,0,2,1])),{databaseId:9,objectStoreId:512,indexId:1});
  assert.equal(indexedDbPrefix(Buffer.from([4,9,0])),null);
});
