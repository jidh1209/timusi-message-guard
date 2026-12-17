import { extractRecords, fingerprint } from 'libzaungast/format';
import type { Mapping, Snapshot, StoreBucket } from 'libzaungast/format';
import type { ScanBatch, MessageObservation, ConversationObservation, ChainCoverage } from '../model.js';
import { messageKey, coverageKey } from '../model.js';
import { sha256, record, text, timestamp, normalizeBody, normalizeAttachments, compareRevision } from './normalizer.js';
import { classifyStore } from './stores.js';

// The library owns Chromium decoding; this adapter owns Teams semantics. Never use its
// high-level message filter, which drops empty deletion records and account boundaries.
const mapping: Mapping = { mappingVersion: 'tmg-teams-v1', entities: {
  // extractRecords maps explicit records; store selection is done by classifyStore.
  chain: { db: '*replychain-manager*', store: 'replychains', fields: {
    messageMap: 'messageMap', conversationId: 'conversationId', replyChainId: 'replyChainId'
  } },
  conversation: { db: '*conversation-manager*', store: 'conversations', fields: {
    id: 'id', threadProperties: 'threadProperties', members: 'members', lastMessageTimeUtc: 'lastMessageTimeUtc', type: 'type', displayName: 'displayName', externalBlob: '__externalBlob'
  } }
} };
export function accountFromDatabase(dbName: string): string | null {
  const m = /^Teams:[^:]+:react-web-client:([^:]+):([^:]+):[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/i.exec(dbName);
  return m ? `${m[1]}:${m[2]}` : null;
}
export function normalizeMessage(raw: unknown, context: { accountId: string; conversationId: string; chainKey: string; sequence: number }): MessageObservation | null {
  const m = record(raw);
  if (!m) throw new Error('invalid_message_shape');
  const properties = record(m.properties) ?? {};
  const deletionInfo = record(m.deletionInfo);
  const deletedAt = timestamp(properties.deletetime) || timestamp(properties.hardDeleteTime);
  const deleteFailed = deletionInfo?.deleteFailed === true;
  // deletionInfo exists on live messages too; truthiness is not evidence of deletion.
  const evidence = !deleteFailed && deletedAt ? (timestamp(properties.deletetime) ? 'properties.deletetime' : 'properties.hardDeleteTime') : null;
  const messageType = text(m.messageType);
  if (/^(?:ThreadActivity|Event|Control)\//i.test(messageType)) return null;
  if (m.type !== 'Message' && !evidence) {
    if (m.type === '' || m.type === undefined) return null;
    throw new Error('unknown_message_type');
  }
  if (m.state === 0 || m.lieType !== undefined) return null; // unsent local placeholder
  if (!/^RichText(?:\/|$)|^Text$/i.test(messageType) && !evidence) throw new Error('unsupported_content_type');
  const messageId = text(m.id);
  const conversationId = text(m.conversationId) || context.conversationId;
  if (!messageId || !conversationId) throw new Error('missing_native_identity');
  if (context.conversationId && conversationId !== context.conversationId) throw new Error('conversation_identity_mismatch');
  if (m.content !== undefined && m.content !== null && typeof m.content !== 'string') throw new Error('invalid_message_body');
  if ((m.content === undefined || m.content === null) && !evidence) throw new Error('missing_message_body');
  const rawBody = text(m.content);
  const body = normalizeBody(rawBody, messageType !== 'Text');
  const attachments = normalizeAttachments(properties, messageType !== 'Text' ? rawBody : '');
  const senderId = text(m.creator);
  if (!senderId && !evidence) throw new Error('missing_sender');
  return {
    accountId: context.accountId, conversationId, messageId,
    senderId, senderName: text(m.imDisplayName) || senderId || '未知发送者',
    sentAt: timestamp(m.originalArrivalTime) || timestamp(m.composeTime) || timestamp(properties.composetime),
    editedAt: timestamp(properties.edittime), deletedAt: evidence ? deletedAt : null,
    sourceVersion: text(m.version), sourceSequence: context.sequence,
    body, bodyHash: sha256(body), attachments, attachmentHash: sha256(JSON.stringify(attachments)),
    deleted: evidence !== null, deletionEvidence: evidence, chainKey: context.chainKey
  };
}

function conversationTitle(row: Record<string, unknown>): string {
  const tp = record(row.threadProperties);
  const title = text(tp?.topic) || text(tp?.spaceThreadTopic) || text(row.displayName);
  if (title) return title;
  const members = Array.isArray(row.members) ? row.members : [];
  const names = members.map(v => { const m = record(v); return text(m?.displayName) || text(m?.name); }).filter(Boolean);
  return names.length ? names.slice(0, 4).join('、') : '';
}
function newer(a: MessageObservation, b: MessageObservation): boolean {
  const compare = compareRevision(a.sourceVersion, b.sourceVersion);
  return compare === null || compare === 0 ? a.sourceSequence > b.sourceSequence : compare > 0;
}
type ParseInput = {
  sourceId: string; sourcePath: string; signature: string; observedAt: string; copiedBytes?: number; reusedTables?: number;
};
interface CachedRow {
  seq: number; messages: MessageObservation[]; conversation?: ConversationObservation; coverage?: ChainCoverage;
  decoded: number; dropped: number; issues: string[]; warnings: string[];
}
export class TeamsSchemaParser {
  private cached = new Map<string, CachedRow>();
  private maxSequence = 0;
  parse(snapshot: Snapshot, input: ParseInput): ScanBatch {
  const started = Date.now();
  if (snapshot.maxSeq < this.maxSequence) this.cached.clear();
  this.maxSequence = snapshot.maxSeq;
  const nextCache = new Map<string, CachedRow>();
  const messages = new Map<string, MessageObservation>();
  const conversations = new Map<string, ConversationObservation>();
  const coverage = new Map<string, ChainCoverage & { parts: string[] }>();
  const issues = new Set<string>();
  const warnings = new Set<string>();
  const accounts = new Set<string>();
  let decoded = 0, dropped = 0, chainStores = 0, reusedRecords = 0;
  if (snapshot.lossy) issues.add('partial_leveldb_snapshot');
  const consume = (bucket: StoreBucket, kind: 'chain' | 'conversation') => {
    const accountId = accountFromDatabase(bucket.dbName ?? '');
    if (!accountId) { issues.add('unsupported_account_schema'); return; }
    accounts.add(accountId);
    for (const sourceRecord of bucket.records) {
      // Record keys start with the IndexedDB database/store prefix, so shards never collide.
      const cacheKey = Buffer.from(sourceRecord.key).toString('latin1');
      let cached = this.cached.get(cacheKey);
      if (cached?.seq === sourceRecord.seq) reusedRecords++;
      else {
      // Decode one record at a time. Retaining 70k full Teams objects costs hundreds
      // of MB; retain only our small normalized rows between refreshes.
      const ex = extractRecords([sourceRecord], mapping, kind);
      cached = { seq: sourceRecord.seq, messages: [], decoded: ex.decoded, dropped: ex.dropped, issues: [], warnings: [] };
      if (ex.dropped) cached.issues.push('undecodable_teams_records');
      const row = ex.records[0];
      if (row) {
      if (kind === 'conversation') {
        // Chromium stores two oversized conversation metadata values externally
        // on the verified Windows cache. Names may be unavailable; message chains
        // remain complete and are validated independently.
        if (row.externalBlob === true) cached.warnings.push('conversation_metadata_in_external_blob');
        else if (!text(row.id)) cached.issues.push('invalid_conversation_schema');
        else cached.conversation = {
          accountId, conversationId: text(row.id), title: conversationTitle(row),
          kind: text(record(row.threadProperties)?.threadType) || text(row.type) || 'chat',
          lastActivityAt: timestamp(row.lastMessageTimeUtc)
        };
      } else {
      const mm = record(row.messageMap);
      if (!mm || !text(row.conversationId)) cached.issues.push('unsupported_replychain_schema');
      else {
      const chainKey = text(row.replyChainId) || sha256(row.__key).slice(0, 24);
      const sequence = sourceRecord.seq;
      const chainMessages: MessageObservation[] = [];
      for (const value of Object.values(mm)) {
        try {
          const m = normalizeMessage(value, { accountId, conversationId: text(row.conversationId), chainKey, sequence });
          if (!m) continue;
          chainMessages.push(m);
        } catch (error) { cached.issues.push(error instanceof Error ? error.message : 'message_schema_error'); cached.dropped++; }
      }
      cached.messages = chainMessages;
      cached.coverage = { accountId, conversationId: text(row.conversationId), chainKey,
        signature: sha256(JSON.stringify(chainMessages.map(m => [m.messageId, m.sourceVersion, m.bodyHash, m.attachmentHash, m.deleted]).sort())),
        messageIds: chainMessages.map(m => m.messageId) };
      }
      }
      }
      }
      nextCache.set(cacheKey,cached);
      decoded += cached.decoded; dropped += cached.dropped;
      for (const issue of cached.issues) issues.add(issue);
      for (const warning of cached.warnings) warnings.add(warning);
      if (cached.conversation) {
        const c = cached.conversation, key = JSON.stringify([accountId,c.conversationId]), old = conversations.get(key);
        if (!old || (c.lastActivityAt ?? '') > (old.lastActivityAt ?? '')) conversations.set(key,c);
      }
      for (const m of cached.messages) {
        const key = messageKey(m), old = messages.get(key);
        if (old && old.senderId && m.senderId && old.senderId !== m.senderId) { issues.add('native_message_id_collision'); continue; }
        if (old && compareRevision(old.sourceVersion,m.sourceVersion) === 0 && old.bodyHash !== m.bodyHash && old.sourceSequence === m.sourceSequence) {
          issues.add('ambiguous_same_revision'); continue;
        }
        if (!old || newer(m,old)) messages.set(key,m);
      }
      if (cached.coverage) {
        const c = cached.coverage, ck = coverageKey(c), old = coverage.get(ck);
        if (old) { old.messageIds.push(...c.messageIds); old.parts.push(c.signature); }
        else coverage.set(ck,{ ...c, messageIds: [...c.messageIds], parts: [c.signature] });
      }
    }
  };
  for (const bucket of snapshot.buckets.values()) {
    const kind = classifyStore(bucket.dbName, bucket.storeName);
    if (kind === 'chain') { chainStores++; consume(bucket, 'chain'); }
    else if (kind === 'conversation') consume(bucket, 'conversation');
    else if (kind === 'unknown_message_store') issues.add('unknown_teams_message_store');
  }
  if (!chainStores) issues.add('teams_message_schema_not_found');
  this.cached = nextCache;
  return { ...input, maxSequence: snapshot.maxSeq, fingerprint: fingerprint(snapshot).hash,
    complete: issues.size === 0, issues: [...issues], warnings: [...warnings], messages: [...messages.values()],
    conversations: [...conversations.values()], coverage: [...coverage.values()].map(({parts,...c}) => ({...c, signature:sha256(parts.sort().join(':')),messageIds:[...new Set(c.messageIds)]})),
    metrics: { copiedBytes: input.copiedBytes ?? 0, reusedTables: input.reusedTables ?? 0,
      reusedRecords, decodedRecords: decoded, droppedRecords: dropped, accounts: accounts.size, durationMs: Date.now() - started } };
  }
}
export function parseTeamsSnapshot(snapshot: Snapshot,input: ParseInput): ScanBatch { return new TeamsSchemaParser().parse(snapshot,input); }
