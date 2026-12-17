// Teams shards message chains across numbered object stores ("replychains", then
// "replychains-2", ...). New chains can land only in a newer shard, so the reader and the
// parser must share one rule. Observed on Teams 26225.1806.5074.1452 (2026-10-22).
const CHAIN_STORE = /^replychains(?:-[1-9]\d{0,3})?$/;
// Message-like names with an unverified layout. Loading them lets the parser fail the scan,
// so the UI reports "cache format needs checking" instead of archiving a silent subset.
const SUSPICIOUS_STORE = /^(?:replychain|message)/i;

// Bump whenever parsing can produce different messages from identical cache files.
export const PARSER_RULES_VERSION = 'tmg-teams-v2-sharded-replychains';

export type StoreKind = 'chain' | 'conversation' | 'unknown_message_store' | null;
export function classifyStore(dbName: string | null | undefined, storeName: string | null | undefined): StoreKind {
  const db = dbName ?? '', store = storeName ?? '';
  if (db.includes(':replychain-manager:')) {
    if (CHAIN_STORE.test(store)) return 'chain';
    return SUSPICIOUS_STORE.test(store) ? 'unknown_message_store' : null;
  }
  if (db.includes(':conversation-manager:') && store === 'conversations') return 'conversation';
  return null;
}