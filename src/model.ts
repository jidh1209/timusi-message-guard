export type MessageStatus = 'active' | 'edited' | 'possibly_missing' | 'possibly_deleted' | 'deleted';
export type EventType = 'captured' | 'edited' | 'attachment_changed' | 'deleted' | 'possibly_missing' | 'possibly_deleted' | 'reappeared' | 'restored';
export interface Attachment { id: string; name: string; type: string; reference: string; }
export interface MessageObservation {
  accountId: string;
  conversationId: string;
  messageId: string;
  senderId: string;
  senderName: string;
  sentAt: string | null;
  editedAt: string | null;
  deletedAt: string | null;
  sourceVersion: string;
  sourceSequence: number;
  body: string;
  bodyHash: string;
  attachments: Attachment[];
  attachmentHash: string;
  deleted: boolean;
  deletionEvidence: string | null;
  chainKey: string;
}
export interface ConversationObservation {
  accountId: string; conversationId: string; title: string; kind: string; lastActivityAt: string | null;
}
export interface ChainCoverage {
  accountId: string; conversationId: string; chainKey: string;
  signature: string; messageIds: string[];
}
export interface ScanBatch {
  sourceId: string; sourcePath: string; signature: string; maxSequence: number;
  observedAt: string; complete: boolean; issues: string[]; warnings: string[]; fingerprint: string;
  messages: MessageObservation[]; conversations: ConversationObservation[];
  coverage: ChainCoverage[];
  metrics: { copiedBytes: number; reusedTables: number; reusedRecords: number; decodedRecords: number; droppedRecords: number; durationMs: number; accounts: number; };
}
export interface GuardSettings { scanIntervalMs: number; deletionConfirmationScans: number; autoStart: boolean; paused: boolean; keepOnline: boolean; preventSleep: boolean; }
export const DEFAULT_SETTINGS: GuardSettings = { scanIntervalMs: 5000, deletionConfirmationScans: 3, autoStart: false, paused: false, keepOnline: false, preventSleep: false };
export interface ChangeCounts { created: number; edited: number; deleted: number; uncertain: number; restored: number; stale: number; }
export function messageKey(m: Pick<MessageObservation, 'accountId' | 'conversationId' | 'messageId'>): string {
  return JSON.stringify([m.accountId, m.conversationId, m.messageId]);
}
export function coverageKey(c: Pick<ChainCoverage, 'accountId' | 'conversationId' | 'chainKey'>): string {
  return JSON.stringify([c.accountId, c.conversationId, c.chainKey]);
}
