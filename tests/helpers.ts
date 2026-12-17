import { readFileSync } from 'node:fs';
import type { MessageObservation, ScanBatch } from '../src/model.js';
import { normalizeMessage } from '../src/parser/teams-schema.js';
export const ACCOUNT_A = 'tenant-a:user-a';
export const ACCOUNT_B = 'tenant-a:user-b';
export const CID = '19:tmg-fixture@thread.v2';
export const CHAIN = '1789453200000';
export function fixture(name = 'original-message'): Record<string, unknown> {
  return JSON.parse(readFileSync(new URL(`../../tests/fixtures/${name}.json`, import.meta.url),'utf8'));
}
export function message(name = 'original-message',override: Record<string, unknown> = {},accountId = ACCOUNT_A): MessageObservation {
  const m = normalizeMessage({ ...fixture(name),...override },{ accountId,conversationId:CID,chainKey:CHAIN,sequence:100 });
  if (!m) throw new Error('fixture_did_not_produce_message');
  return m;
}
export function batch(messages: MessageObservation[],n = 1,override: Partial<ScanBatch> = {}): ScanBatch {
  return { sourceId:'source-a',sourcePath:'C:\\test-fixtures\\teams.indexeddb.leveldb',signature:`signature-${n}`,
    maxSequence:n*100,observedAt:new Date(1789454000000+n*1000).toISOString(),complete:true,issues:[],warnings:[],fingerprint:'test-v1',
    messages,conversations:[{accountId:ACCOUNT_A,conversationId:CID,title:'发布讨论',kind:'chat',lastActivityAt:null}],
    coverage:[{accountId:ACCOUNT_A,conversationId:CID,chainKey:CHAIN,signature:`chain-${n}`,messageIds:messages.filter(m=>m.accountId===ACCOUNT_A).map(m=>m.messageId)}],
    metrics:{copiedBytes:0,reusedTables:0,reusedRecords:0,decodedRecords:1,droppedRecords:0,durationMs:1,accounts:1},...override };
}
