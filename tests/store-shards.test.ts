import test from 'node:test';
import assert from 'node:assert/strict';
import { serialize } from 'node:v8';
import type { Snapshot, StoreBucket } from 'libzaungast/format';
import { TeamsSchemaParser, normalizeMessage } from '../src/parser/teams-schema.js';
import { classifyStore, PARSER_RULES_VERSION } from '../src/parser/stores.js';
import { Archive } from '../src/db/archive.js';
import { HistoryEngine } from '../src/history/history-engine.js';
import { fixture, batch, ACCOUNT_A } from './helpers.js';

const DB = 'Teams:replychain-manager:react-web-client:tenant-a:user-a:zh-cn';
const PRIVATE = '19:user-a_user-b@unq.gbl.spaces';
const input = { sourceId: 'test', sourcePath: 'fixture', signature: 'test', observedAt: '2026-10-22T09:05:00.000Z' };
function chain(id: number, conversationId: string, m: Record<string, unknown>) {
  return { key: Buffer.from([0, 1, id, 1, id]), seq: id, type: 1,
    value: Buffer.concat([Buffer.from([1]), serialize({ conversationId, replyChainId: String(m.id), messageMap: { [`creator${m.id}`]: m } })]) };
}
// Cache layout seen on Teams 26225.1806.5074.1452: the newest private-chat messages exist
// only in the second shard. Store IDs, record keys and payloads mirror that structure.
function shardedSnapshot(stores: Record<string, ReturnType<typeof chain>[]>): Snapshot {
  const buckets = new Map<string, StoreBucket>(); let osId = 0;
  for (const [storeName, records] of Object.entries(stores))
    buckets.set(`1:${++osId}`, { dbId: 1, osId, dbName: DB, storeName, maxSeq: Math.max(...records.map(r => r.seq)), records });
  return { buckets, dbNames: new Map([[1, DB]]), storeNames: new Map([...buckets].map(([k, b]) => [k, b.storeName!])),
    maxSeq: Math.max(...[...buckets.values()].map(b => b.maxSeq)), rawCount: 0, uniqueCount: 0, lossy: false };
}
const msg = (id: string, conversationId: string, body: string, sentAt: number, sender = 'b') =>
  ({ ...fixture(), id, conversationId, version: String(sentAt), originalArrivalTime: sentAt, content: `<p>${body}</p>`,
     creator: `8:orgid:user-${sender}`, imDisplayName: sender === 'a' ? '我' : 'Kelly' });

test('messages that exist only in the replychains-2 shard are archived', () => {
  const p = new TeamsSchemaParser();
  const b = p.parse(shardedSnapshot({
    replychains: [chain(1, PRIVATE, msg('1760000000000', PRIVATE, '10/19 旧消息', 1760864700000))],
    'replychains-2': [chain(2, PRIVATE, msg('1761123718000', PRIVATE, '今天 17:01 新消息', 1761123718000))]
  }), input);
  assert.deepEqual(b.issues, []); assert.equal(b.complete, true);
  assert.deepEqual(b.messages.map(m => m.body).sort(), ['10/19 旧消息', '今天 17:01 新消息'].sort());
  assert.equal(b.messages.find(m => m.body.includes('17:01'))!.conversationId, PRIVATE);
});

test('an unrecognized message-like store fails the scan instead of reporting a healthy subset', () => {
  const b = new TeamsSchemaParser().parse(shardedSnapshot({
    replychains: [chain(1, PRIVATE, msg('1', PRIVATE, 'a', 1760864700000))],
    'replychains-v3': [chain(2, PRIVATE, msg('2', PRIVATE, 'b', 1760864800000))]
  }), input);
  assert.equal(b.complete, false); assert.ok(b.issues.includes('unknown_teams_message_store'));
});

test('store rule: numbered shards are messages; drafts, metadata and other managers are not', () => {
  assert.equal(classifyStore(DB, 'replychains'), 'chain');
  assert.equal(classifyStore(DB, 'replychains-2'), 'chain');
  assert.equal(classifyStore(DB, 'replychains-17'), 'chain');
  assert.equal(classifyStore(DB, 'replychains-0'), 'unknown_message_store');
  assert.equal(classifyStore(DB, 'replychains_backup'), 'unknown_message_store');
  assert.equal(classifyStore('Teams:replychain-metadata-manager:react-web-client:t:u:zh-cn', 'replychainmetadata'), null);
  assert.equal(classifyStore('Teams:streams-replychain-manager:react-web-client:t:u:en-us', 'drafts'), null);
  assert.equal(classifyStore('Teams:conversation-manager:react-web-client:t:u:zh-cn', 'conversations'), 'conversation');
  assert.equal(classifyStore('Teams:conversation-manager:react-web-client:t:u:zh-cn', 'conversations-internal-data'), null);
});

test('untitled private chat and untitled group with the same person get different names', t => {
  const archive = new Archive(':memory:'); t.after(() => archive.close());
  const GROUP = '19:0123456789abcdef0123456789abcdef@thread.v2';
  const parts = (cid: string, id: string, sender: string, name: string, at: number) => normalizeMessage(
    { ...fixture(), id, conversationId: cid, creator: `8:orgid:${sender}`, imDisplayName: name, version: String(at), originalArrivalTime: at },
    { accountId: ACCOUNT_A, conversationId: cid, chainKey: id, sequence: 1 })!;
  const messages = [
    parts(PRIVATE, '11', 'user-b', 'Kelly', 1760864700000), parts(PRIVATE, '12', 'user-a', '我', 1760864800000),
    parts(GROUP, '21', 'user-b', 'Kelly', 1760324000000), parts(GROUP, '22', 'user-c', 'Cynthia', 1760324100000),
    parts(GROUP, '23', 'user-b', 'Kelly', 1760324200000)
  ];
  new HistoryEngine(archive).ingest(batch(messages, 1, { conversations: [], coverage: [] }));
  const titles = Object.fromEntries(archive.listConversations().map(c => [c.conversationId, c.title]));
  assert.equal(titles[PRIVATE], 'Kelly');
  assert.equal(titles[GROUP], 'Kelly、Cynthia（群聊）');
  // The account owner never appears in the derived label, even as the latest sender.
  assert.ok(!String(titles[PRIVATE]).includes('我'));
  const found = archive.search({ conversationId: PRIVATE, accountId: ACCOUNT_A, sourceId: 'source-a' });
  assert.equal(found.total, 2); assert.ok(found.items.every(i => i.conversationTitle === 'Kelly'));
  // An explicit Teams title still wins over any derived label.
  archive.db.prepare('UPDATE conversations SET title=? WHERE conversation_id=?').run('发布讨论', GROUP);
  assert.equal(archive.listConversations().find(c => c.conversationId === GROUP)!.title, '发布讨论');
});

test('upgrading parser rules re-ingests unchanged cache files instead of skipping them', t => {
  const archive = new Archive(':memory:'); t.after(() => archive.close());
  const engine = new HistoryEngine(archive), files = 'same-cache-file-inventory';
  const oldOnly = { replychains: [chain(1, PRIVATE, msg('1760000000000', PRIVATE, '旧表消息', 1760864700000))] };
  const both = { ...oldOnly, 'replychains-2': [chain(2, PRIVATE, msg('1761123718000', PRIVATE, '新表消息', 1761123718000))] };
  // Previous release: only the first shard was parsed, signature = file inventory only.
  const before = new TeamsSchemaParser().parse(shardedSnapshot(both), { ...input, signature: files });
  before.messages = before.messages.filter(m => m.body === '旧表消息'); before.coverage = [];
  engine.ingest(before);
  assert.equal(archive.stats().messages, 1);
  // Same files, new rules: the worker now prefixes the parser rules version.
  const after = new TeamsSchemaParser().parse(shardedSnapshot(both), { ...input, signature: `${PARSER_RULES_VERSION}:${files}` });
  const changes = engine.ingest(after);
  assert.equal(changes.created, 1);
  const bodies = archive.search({}).items.map(i => i.body).sort();
  assert.deepEqual(bodies, ['新表消息', '旧表消息'].sort());
  // A repeat scan of the same files with the same rules stays a no-op.
  assert.equal(engine.ingest(new TeamsSchemaParser().parse(shardedSnapshot(both), { ...input, signature: `${PARSER_RULES_VERSION}:${files}` })).created, 0);
});
