import type { SQLInputValue } from 'node:sqlite';

export interface MessageFilter {
  query?: string; status?: string; sourceId?: string; accountId?: string; conversationId?: string;
  sentFrom?: string; sentBefore?: string;
}
export const escapeLike = (value: string): string => value.replace(/[\\%_]/g, '\\$&');

// Listing and export must select the same messages, including matches in older versions.
export function messageQuery(options: MessageFilter) {
  const where: string[] = [], params: SQLInputValue[] = [];
  if (options.query) {
    const q = `%${escapeLike(options.query)}%`;
    where.push(`(m.sender_name LIKE ? ESCAPE '\\' OR c.title LIKE ? ESCAPE '\\' OR EXISTS(SELECT 1 FROM message_versions sv WHERE sv.message_row_id=m.id AND sv.body LIKE ? ESCAPE '\\'))`);
    params.push(q, q, q);
  }
  if (options.status === 'history') where.push('m.current_version>1');
  else if (options.status === 'uncertain') where.push("m.status IN ('possibly_missing','possibly_deleted')");
  else if (options.status && options.status !== 'all') { where.push('m.status=?'); params.push(options.status); }
  for (const [column, value] of [['source_id', options.sourceId], ['account_id', options.accountId], ['conversation_id', options.conversationId]]) {
    if (value) { where.push(`m.${column}=?`); params.push(value); }
  }
  // Unknown send times stay unknown; an archive observation is not a substitute.
  if (options.sentFrom) { where.push('m.sent_at>=?'); params.push(options.sentFrom); }
  if (options.sentBefore) { where.push('m.sent_at<?'); params.push(options.sentBefore); }
  return {
    filter: where.length ? `WHERE ${where.join(' AND ')}` : '', params,
    join: 'FROM messages m LEFT JOIN conversations c ON c.source_id=m.source_id AND c.account_id=m.account_id AND c.conversation_id=m.conversation_id',
  };
}
