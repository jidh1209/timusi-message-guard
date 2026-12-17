import type { StatementSync } from 'node:sqlite';
import { Archive } from '../db/archive.js';
import type { ScanBatch, MessageObservation, ChangeCounts, EventType } from '../model.js';
import { messageKey, coverageKey } from '../model.js';
import { compareRevision } from '../parser/normalizer.js';

interface StoredMessage {
  id: number; account_id: string; conversation_id: string; message_id: string; sender_id: string;
  source_version: string; source_sequence: number; current_version: number; status: string;
  body_hash: string; attachment_hash: string; chain_key: string; missing_count: number;
  pre_missing_status: string | null; edited_at: string | null;
}
const emptyCounts = (): ChangeCounts => ({ created: 0, edited: 0, deleted: 0, uncertain: 0, restored: 0, stale: 0 });
export class HistoryEngine {
  constructor(readonly archive: Archive) {}
  ingest(batch: ScanBatch, missingThreshold = 3): ChangeCounts {
    if (!Number.isInteger(missingThreshold) || missingThreshold < 2 || missingThreshold > 20) throw new Error('invalid_missing_threshold');
    const counts = emptyCounts(), db = this.archive.db;
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare('INSERT INTO sources(id,path) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET path=excluded.path').run(batch.sourceId,batch.sourcePath);
      const source = db.prepare('SELECT * FROM sources WHERE id=?').get(batch.sourceId)!;
      if (!batch.complete || batch.issues.length) {
        this.scanRecord(batch, 0, batch.issues.length || 1);
        db.prepare('UPDATE sources SET last_error=? WHERE id=?').run(JSON.stringify(batch.issues),batch.sourceId);
        db.exec('COMMIT'); return counts;
      }
      if (source.last_signature === batch.signature) { db.exec('COMMIT'); return counts; }
      const reset = batch.maxSequence < Number(source.max_sequence);
      const oldMessages = db.prepare(`SELECT id,account_id,conversation_id,message_id,sender_id,source_version,source_sequence,current_version,status,
        body_hash,attachment_hash,chain_key,missing_count,pre_missing_status,edited_at FROM messages WHERE source_id=?`).all(batch.sourceId) as unknown as StoredMessage[];
      const byId = new Map(oldMessages.map(m => [JSON.stringify([m.account_id,m.conversation_id,m.message_id]), m]));
      const previousCoverage = new Map(db.prepare('SELECT * FROM chain_coverage WHERE source_id=?').all(batch.sourceId)
        .map(c => [JSON.stringify([c.account_id,c.conversation_id,c.chain_key]), String(c.signature)]));
      const live = new Map(batch.messages.map(m => [messageKey(m), m]));
      if (live.size !== batch.messages.length) throw new Error('duplicate_batch_identity');
      const coverage = new Map(batch.coverage.map(c => [coverageKey(c), c]));
      const addVersion = db.prepare(`INSERT INTO message_versions(message_row_id,version,body,body_hash,attachments,attachment_hash,observed_at,source_version,event_type) VALUES(?,?,?,?,?,?,?,?,?)`);
      const addEvent = db.prepare('INSERT INTO message_events(message_row_id,event_type,observed_at,source_time,version,evidence) VALUES(?,?,?,?,?,?)');
      const event = (id: number, type: EventType, version: number | null, sourceTime: string | null, evidence: string | null = null) =>
        addEvent.run(id,type,batch.observedAt,sourceTime,version,evidence);
      const addMessage = db.prepare(`INSERT INTO messages(source_id,account_id,conversation_id,message_id,sender_id,sender_name,sent_at,first_seen_at,latest_seen_at,current_version,status,edited_at,deleted_at,source_version,source_sequence,body_hash,attachment_hash,chain_key,deletion_evidence)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
      const observe = db.prepare(`UPDATE messages SET latest_seen_at=?,sender_id=CASE WHEN ?<>'' THEN ? ELSE sender_id END,
        sender_name=CASE WHEN ?<>'' THEN ? ELSE sender_name END,source_version=?,source_sequence=?,chain_key=?,missing_count=0,pre_missing_status=NULL,
        edited_at=COALESCE(?,edited_at) WHERE id=?`);
      const updateBody = db.prepare('UPDATE messages SET current_version=?,body_hash=?,attachment_hash=?,status=? WHERE id=?');
      const conv = db.prepare(`INSERT INTO conversations(source_id,account_id,conversation_id,title,kind,last_activity_at) VALUES(?,?,?,?,?,?)
        ON CONFLICT(source_id,account_id,conversation_id) DO UPDATE SET
          title=CASE WHEN excluded.title<>'' THEN excluded.title ELSE conversations.title END,
          kind=excluded.kind,last_activity_at=COALESCE(excluded.last_activity_at,conversations.last_activity_at)`);
      for (const c of batch.conversations) conv.run(batch.sourceId,c.accountId,c.conversationId,c.title,c.kind,c.lastActivityAt);
      const ensureConv = db.prepare('INSERT OR IGNORE INTO conversations(source_id,account_id,conversation_id) VALUES(?,?,?)');
      for (const m of live.values()) {
        const old = byId.get(messageKey(m));
        if (!old) {
          ensureConv.run(batch.sourceId,m.accountId,m.conversationId);
          const capturedContent = !m.deleted || m.body.length > 0 || m.attachments.length > 0;
          const version = capturedContent ? 1 : 0;
          const result = addMessage.run(batch.sourceId,m.accountId,m.conversationId,m.messageId,m.senderId,m.senderName,m.sentAt,
            batch.observedAt,batch.observedAt,version,m.deleted ? 'deleted' : m.editedAt ? 'edited' : 'active',m.editedAt,m.deletedAt,
            m.sourceVersion,m.sourceSequence,m.bodyHash,m.attachmentHash,m.chainKey,m.deletionEvidence);
          const id = Number(result.lastInsertRowid);
          if (capturedContent) this.version(addVersion,id,version,m,batch.observedAt,'captured');
          event(id,'captured',version || null,null,m.deleted ? 'already_deleted_at_first_capture' : m.editedAt ? 'already_edited_at_first_capture' : 'first_observation');
          if (m.deleted) { event(id,'deleted',version || null,m.deletedAt,m.deletionEvidence); counts.deleted++; }
          counts.created++; continue;
        }
        const revision = compareRevision(m.sourceVersion,old.source_version);
        const older = revision !== null ? revision < 0 : !reset && m.sourceSequence < old.source_sequence;
        // A stale locale/profile cache must never restore a deleted message.
        const staleRestoration = old.status === 'deleted' && !m.deleted && (revision === null ? reset || m.sourceSequence <= old.source_sequence : revision <= 0);
        if (older || staleRestoration) { counts.stale++; continue; }
        if (old.sender_id && m.senderId && old.sender_id !== m.senderId) throw new Error('message_sender_identity_collision');
        const samePayload=m.deleted?old.status==='deleted':old.status!=='deleted'&&old.body_hash===m.bodyHash&&old.attachment_hash===m.attachmentHash;
        // Reused immutable source records do not need 60k identical SQLite writes
        // every five seconds. Source-level scan time tracks refresh health; per-
        // message latest_seen_at advances when that source record is re-observed.
        if(!old.status.startsWith('possibly_')&&old.source_sequence===m.sourceSequence&&old.source_version===m.sourceVersion&&samePayload&&old.sender_id===m.senderId)continue;
        observe.run(batch.observedAt,m.senderId,m.senderId,m.senderName,m.senderName,m.sourceVersion,m.sourceSequence,m.chainKey,m.editedAt,old.id);
        if (m.deleted) {
          if (old.status !== 'deleted') { event(old.id,'deleted',old.current_version || null,m.deletedAt,m.deletionEvidence); counts.deleted++; }
          db.prepare('UPDATE messages SET status=\'deleted\',deleted_at=?,deletion_evidence=? WHERE id=?').run(m.deletedAt,m.deletionEvidence,old.id);
          // Tombstone body is often empty; the last saved body/version stays intact.
          continue;
        }
        if (old.status === 'deleted') {
          event(old.id,'restored',old.current_version || null,null,'newer_source_revision'); counts.restored++;
          db.prepare('UPDATE messages SET deleted_at=NULL,deletion_evidence=NULL WHERE id=?').run(old.id);
        } else if (old.status.startsWith('possibly_')) event(old.id,'reappeared',old.current_version || null,null,'record_observed_again');
        const bodyChanged = old.current_version === 0 || old.body_hash !== m.bodyHash;
        const attachmentChanged = old.attachment_hash !== m.attachmentHash;
        if (bodyChanged || attachmentChanged) {
          const version = old.current_version + 1;
          const kind = old.current_version === 0 ? 'captured' : bodyChanged ? 'edited' : 'attachment_changed';
          this.version(addVersion,old.id,version,m,batch.observedAt,kind);
          event(old.id,kind,version,m.editedAt,kind === 'edited' ? 'normalized_body_changed' : null);
          updateBody.run(version,m.bodyHash,m.attachmentHash,kind === 'edited' || m.editedAt ? 'edited' : 'active',old.id);
          counts.edited++;
        } else {
          const status = m.editedAt || old.current_version > 1 || old.pre_missing_status === 'edited' || old.status === 'edited' ? 'edited' : 'active';
          db.prepare('UPDATE messages SET status=? WHERE id=?').run(status,old.id);
        }
      }
      // Missing is NOT deletion. Require a complete scan AND a changed, still-present
      // containing chain. Missing whole chats, unchanged snapshots, failures and cache
      // resets never advance this counter. Even N confirmations remain uncertain.
      if (!reset) for (const old of oldMessages) {
        if (old.status === 'deleted' || live.has(JSON.stringify([old.account_id,old.conversation_id,old.message_id]))) continue;
        const ck = JSON.stringify([old.account_id,old.conversation_id,old.chain_key]);
        const current = coverage.get(ck), previous = previousCoverage.get(ck);
        if (!current || !previous || current.signature === previous || current.messageIds.includes(old.message_id)) continue;
        const misses = old.missing_count + 1;
        const status = misses >= missingThreshold ? 'possibly_deleted' : 'possibly_missing';
        if (status !== old.status) { event(old.id,status,old.current_version || null,null,'absent_from_changed_replychain_not_proof_of_deletion'); counts.uncertain++; }
        db.prepare('UPDATE messages SET status=?,missing_count=?,pre_missing_status=COALESCE(pre_missing_status,?) WHERE id=?')
          .run(status,misses,old.status.startsWith('possibly_') ? 'active' : old.status,old.id);
      }
      const saveCoverage = db.prepare(`INSERT INTO chain_coverage(source_id,account_id,conversation_id,chain_key,signature,last_seen_at) VALUES(?,?,?,?,?,?)
        ON CONFLICT(source_id,account_id,conversation_id,chain_key) DO UPDATE SET signature=excluded.signature,last_seen_at=excluded.last_seen_at`);
      for (const c of batch.coverage) {
        if(!reset&&previousCoverage.get(coverageKey(c))===c.signature)continue;
        saveCoverage.run(batch.sourceId,c.accountId,c.conversationId,c.chainKey,c.signature,batch.observedAt);
      }
      db.prepare('UPDATE sources SET last_signature=?,max_sequence=?,last_success_at=?,fingerprint=?,last_error=NULL WHERE id=?')
        .run(batch.signature,batch.maxSequence,batch.observedAt,batch.fingerprint,batch.sourceId);
      this.scanRecord(batch,counts.created+counts.edited+counts.deleted+counts.uncertain+counts.restored,0);
      db.exec('COMMIT'); return counts;
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  }
  private version(statement: StatementSync,id: number,version: number,m: MessageObservation,observedAt: string,eventType: string): void {
    statement.run(id,version,m.body,m.bodyHash,JSON.stringify(m.attachments),m.attachmentHash,observedAt,m.sourceVersion,eventType);
  }
  private scanRecord(batch: ScanBatch,changes: number,errors: number): void {
    this.archive.db.prepare(`INSERT INTO scan_runs(source_id,started_at,finished_at,database_signature,messages_seen,changes_found,errors,error_codes,duration_ms) VALUES(?,?,?,?,?,?,?,?,?)`)
      .run(batch.sourceId,batch.observedAt,new Date().toISOString(),batch.signature,batch.messages.length,changes,errors,JSON.stringify(batch.issues),batch.metrics.durationMs);
  }
  recordFailure(sourceId: string,sourcePath: string,code: string,durationMs: number): void {
    const now = new Date().toISOString();
    this.archive.db.prepare(`INSERT INTO sources(id,path,last_error) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET last_error=excluded.last_error`).run(sourceId,sourcePath,code);
    this.archive.db.prepare(`INSERT INTO scan_runs(source_id,started_at,finished_at,errors,error_codes,duration_ms) VALUES(?,?,?,1,?,?)`)
      .run(sourceId,now,now,JSON.stringify([code]),durationMs);
  }
}
