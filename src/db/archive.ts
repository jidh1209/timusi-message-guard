import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { escapeLike, messageQuery, type MessageFilter } from './message-query.js';

const schema = `
CREATE TABLE IF NOT EXISTS sources (
 id TEXT PRIMARY KEY, path TEXT NOT NULL, last_signature TEXT, max_sequence INTEGER NOT NULL DEFAULT 0,
 last_success_at TEXT, fingerprint TEXT, last_error TEXT
);
CREATE TABLE IF NOT EXISTS conversations (
 source_id TEXT NOT NULL, account_id TEXT NOT NULL, conversation_id TEXT NOT NULL,
 title TEXT NOT NULL DEFAULT '', kind TEXT NOT NULL DEFAULT 'chat', last_activity_at TEXT,
 PRIMARY KEY(source_id,account_id,conversation_id)
);
CREATE TABLE IF NOT EXISTS messages (
 id INTEGER PRIMARY KEY, source_id TEXT NOT NULL, account_id TEXT NOT NULL, conversation_id TEXT NOT NULL, message_id TEXT NOT NULL,
 sender_id TEXT NOT NULL DEFAULT '', sender_name TEXT NOT NULL DEFAULT '', sent_at TEXT,
 first_seen_at TEXT NOT NULL, latest_seen_at TEXT NOT NULL, current_version INTEGER NOT NULL DEFAULT 0,
 status TEXT NOT NULL, edited_at TEXT, deleted_at TEXT, source_version TEXT NOT NULL DEFAULT '', source_sequence INTEGER NOT NULL DEFAULT 0,
 body_hash TEXT NOT NULL, attachment_hash TEXT NOT NULL, chain_key TEXT NOT NULL, missing_count INTEGER NOT NULL DEFAULT 0,
 pre_missing_status TEXT, deletion_evidence TEXT,
 UNIQUE(source_id,account_id,conversation_id,message_id)
);
CREATE INDEX IF NOT EXISTS messages_latest ON messages(sent_at DESC,id DESC);
CREATE INDEX IF NOT EXISTS messages_conversation ON messages(source_id,account_id,conversation_id,sent_at DESC);
CREATE INDEX IF NOT EXISTS messages_status ON messages(status,sent_at DESC);
CREATE TABLE IF NOT EXISTS message_versions (
 id INTEGER PRIMARY KEY, message_row_id INTEGER NOT NULL REFERENCES messages(id), version INTEGER NOT NULL,
 body TEXT NOT NULL, body_hash TEXT NOT NULL, attachments TEXT NOT NULL, attachment_hash TEXT NOT NULL,
 observed_at TEXT NOT NULL, source_version TEXT NOT NULL, event_type TEXT NOT NULL,
 UNIQUE(message_row_id,version)
);
CREATE TABLE IF NOT EXISTS message_events (
 id INTEGER PRIMARY KEY, message_row_id INTEGER NOT NULL REFERENCES messages(id), event_type TEXT NOT NULL,
 observed_at TEXT NOT NULL, source_time TEXT, version INTEGER, evidence TEXT
);
CREATE INDEX IF NOT EXISTS events_message ON message_events(message_row_id,id);
CREATE TABLE IF NOT EXISTS chain_coverage (
 source_id TEXT NOT NULL, account_id TEXT NOT NULL, conversation_id TEXT NOT NULL, chain_key TEXT NOT NULL,
 signature TEXT NOT NULL, last_seen_at TEXT NOT NULL,
 PRIMARY KEY(source_id,account_id,conversation_id,chain_key)
);
CREATE TABLE IF NOT EXISTS scan_runs (
 id INTEGER PRIMARY KEY, source_id TEXT NOT NULL, started_at TEXT NOT NULL, finished_at TEXT NOT NULL,
 database_signature TEXT, messages_seen INTEGER NOT NULL DEFAULT 0, changes_found INTEGER NOT NULL DEFAULT 0,
 errors INTEGER NOT NULL DEFAULT 0, error_codes TEXT NOT NULL DEFAULT '[]', duration_ms INTEGER NOT NULL DEFAULT 0
);
`;
export class Archive {
  readonly db: DatabaseSync;
  constructor(readonly filename: string) {
    if (filename !== ':memory:') mkdirSync(path.dirname(filename), { recursive: true });
    this.db = new DatabaseSync(filename);
    this.db.exec('PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;');
    const version = Number((this.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version);
    if (version > 1) { this.db.close(); throw new Error('archive_created_by_newer_version'); }
    if (version === 0) {
      this.db.exec('BEGIN IMMEDIATE');
      try { this.db.exec(schema); this.db.exec('PRAGMA user_version=1; COMMIT'); }
      catch (error) { this.db.exec('ROLLBACK'); throw error; }
    }
  }
  close(): void { this.db.close(); }
  stats(): Record<string, unknown> {
    return this.db.prepare(`SELECT COUNT(*) AS messages,
      COALESCE(SUM(current_version),0) AS versions,
      COALESCE(SUM(CASE WHEN current_version>1 THEN 1 ELSE 0 END),0) AS withHistory,
      COALESCE(SUM(CASE WHEN status='deleted' THEN 1 ELSE 0 END),0) AS deleted,
      COALESCE(SUM(CASE WHEN status IN ('possibly_missing','possibly_deleted') THEN 1 ELSE 0 END),0) AS uncertain,
      MAX(latest_seen_at) AS lastObservedAt FROM messages`).get()!;
  }
  accounts(): Record<string, unknown>[] {
    return this.db.prepare(`SELECT source_id AS sourceId, account_id AS accountId, COUNT(*) AS messages
      FROM messages GROUP BY source_id,account_id ORDER BY messages DESC`).all();
  }
  // Teams leaves 1:1 and many group chats untitled. Falling back to the latest sender made a
  // private chat and a small group with the same person look identical, so derive the label
  // from the other participants instead: 1:1 -> the other person, group -> members + 群聊.
  private titleResolver(db: DatabaseSync = this.db): (row: Record<string, unknown>) => string {
    const memo = new Map<string, string>();
    const others = db.prepare(`SELECT sender_name AS name,COUNT(*) AS n FROM messages
      WHERE source_id=? AND account_id=? AND conversation_id=? AND sender_id NOT IN (?,?,?) AND sender_name<>''
      GROUP BY sender_name ORDER BY n DESC,name LIMIT 4`);
    return row => {
      const stored = String(row.storedTitle ?? '');
      if (stored) return stored;
      const sourceId = String(row.sourceId), accountId = String(row.accountId), conversationId = String(row.conversationId);
      const key = JSON.stringify([sourceId, accountId, conversationId]);
      let label = memo.get(key);
      if (label === undefined) {
        const uid = accountId.split(':')[1] ?? '';
        const names = (others.all(sourceId, accountId, conversationId, `8:orgid:${uid}`, `8:live:${uid}`, `8:cid:${uid}`) as { name: string }[]).map(r => r.name);
        if (conversationId.endsWith('@unq.gbl.spaces')) label = names[0] ?? '未命名私聊';
        else if (names.length) label = `${names.slice(0, 3).join('、')}${names.length > 3 ? ' 等' : ''}（群聊）`;
        else label = '未命名会话';
        memo.set(key, label);
      }
      return label;
    };
  }
  listConversations(filter = ''): Record<string, unknown>[] {
    const title = this.titleResolver();
    return this.db.prepare(`SELECT c.source_id AS sourceId,c.account_id AS accountId,c.conversation_id AS conversationId,
      COALESCE(c.title,'') AS storedTitle,c.kind,COUNT(m.id) AS messages,MAX(m.sent_at) AS lastActivityAt
      FROM conversations c LEFT JOIN messages m ON m.source_id=c.source_id AND m.account_id=c.account_id AND m.conversation_id=c.conversation_id
      WHERE (?='' OR c.title LIKE ? ESCAPE '\\' OR m.sender_name LIKE ? ESCAPE '\\')
      GROUP BY c.source_id,c.account_id,c.conversation_id ORDER BY lastActivityAt DESC LIMIT 600`)
      .all(filter, `%${escapeLike(filter)}%`, `%${escapeLike(filter)}%`)
      .map(({ storedTitle, ...row }) => ({ ...row, title: title({ ...row, storedTitle }) }));
  }
  search(options: MessageFilter & { limit?: number; offset?: number; }): { items: Record<string, unknown>[]; total: number } {
    const { filter, params, join } = messageQuery(options);
    const total = Number(this.db.prepare(`SELECT COUNT(*) AS n ${join} ${filter}`).get(...params)!.n);
    const items = this.db.prepare(`SELECT m.id,m.source_id AS sourceId,m.account_id AS accountId,m.conversation_id AS conversationId,
      m.message_id AS messageId,m.sender_name AS senderName,m.sent_at AS sentAt,m.first_seen_at AS firstSeenAt,m.latest_seen_at AS latestSeenAt,
      m.current_version AS versionCount,m.status,m.edited_at AS editedAt,m.deleted_at AS deletedAt,
      COALESCE(c.title,'') AS storedTitle,COALESCE(v.body,'') AS body,COALESCE(v.attachments,'[]') AS attachments,
      (SELECT MIN(sv.version) FROM message_versions sv WHERE sv.message_row_id=m.id AND sv.body LIKE ? ESCAPE '\\') AS matchedVersion
      ${join} LEFT JOIN message_versions v ON v.message_row_id=m.id AND v.version=m.current_version
      ${filter} ORDER BY COALESCE(m.sent_at,m.first_seen_at) DESC,m.id DESC LIMIT ? OFFSET ?`)
      .all(options.query ? `%${escapeLike(options.query)}%` : '\u0000', ...params, options.limit ?? 50, options.offset ?? 0);
    const title = this.titleResolver();
    return { items: items.map(({ storedTitle, ...row }) => ({ ...row, conversationTitle: title({ ...row, storedTitle }), attachments: JSON.parse(String(row.attachments)) })), total };
  }
  *exportRows(options: MessageFilter, allVersions = false): Generator<Record<string, unknown>> {
    const { filter, params, join } = messageQuery(options);
    // An independent read connection holds one SQLite snapshot while the worker keeps
    // archiving. The in-memory branch is used only by isolated synthetic unit tests.
    const reader = this.filename === ':memory:' ? this.db : new DatabaseSync(this.filename, { readOnly: true });
    try {
      if (reader !== this.db) reader.exec('PRAGMA busy_timeout=5000;');
      const title = this.titleResolver(reader);
      const statement = reader.prepare(`SELECT m.*,COALESCE(c.title,'') AS stored_title,
        v.version,v.body,v.attachments,v.observed_at AS version_observed_at,v.source_version AS version_source_revision,v.event_type AS version_event,
        (SELECT e.source_time FROM message_events e WHERE e.message_row_id=m.id AND e.version=v.version AND e.event_type='edited' ORDER BY e.id DESC LIMIT 1) AS version_edited_at,
        (SELECT e.observed_at FROM message_events e WHERE e.message_row_id=m.id AND e.event_type='deleted' ORDER BY e.id DESC LIMIT 1) AS deletion_observed_at
        ${join} LEFT JOIN message_versions v ON v.message_row_id=m.id ${allVersions ? '' : 'AND v.version=m.current_version'}
        ${filter} ORDER BY COALESCE(m.sent_at,m.first_seen_at) ASC,m.id ASC,v.version ASC`);
      for (const row of statement.iterate(...params)) {
        yield { ...row, conversation_title: title({ sourceId: row.source_id, accountId: row.account_id, conversationId: row.conversation_id, storedTitle: row.stored_title }) };
      }
    } finally { if (reader !== this.db) reader.close(); }
  }
  detail(id: number): Record<string, unknown> | null {
    const row = this.db.prepare(`SELECT m.*,COALESCE(c.title,'') AS stored_title FROM messages m
      LEFT JOIN conversations c ON c.source_id=m.source_id AND c.account_id=m.account_id AND c.conversation_id=m.conversation_id WHERE m.id=?`).get(id);
    if (!row) return null;
    const message = { ...row, conversation_title: this.titleResolver()({ sourceId: row.source_id, accountId: row.account_id, conversationId: row.conversation_id, storedTitle: row.stored_title }) };
    const versions = this.db.prepare('SELECT version,body,attachments,observed_at,source_version,event_type FROM message_versions WHERE message_row_id=? ORDER BY version').all(id)
      .map(v => ({ ...v, attachments: JSON.parse(String(v.attachments)) }));
    const events = this.db.prepare('SELECT event_type,observed_at,source_time,version,evidence FROM message_events WHERE message_row_id=? ORDER BY id').all(id);
    return { message, versions, events };
  }
  diagnostics(): Record<string, unknown> {
    return { schemaVersion: 1, sources: this.db.prepare('SELECT id,fingerprint,last_success_at,last_error,max_sequence FROM sources').all(),
      scans: this.db.prepare('SELECT started_at,finished_at,messages_seen,changes_found,errors,error_codes,duration_ms FROM scan_runs ORDER BY id DESC LIMIT 30').all(),
      stats: this.stats() };
  }
}
