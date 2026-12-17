import { createHash } from 'node:crypto';
import { decodeHTML } from 'entities';
import type { Attachment } from '../model.js';

export function sha256(value: string): string { return createHash('sha256').update(value).digest('hex'); }
export function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}
export function text(value: unknown): string { return typeof value === 'string' ? value : ''; }
export function timestamp(value: unknown): string | null {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') return null;
  const ms = typeof value === 'number' || (typeof value === 'string' && /^\d{10,16}$/.test(value))
    ? Number(value) : typeof value === 'string' ? Date.parse(value) : NaN;
  // Teams stores Unix milliseconds. Reject zero/sentinels and out-of-range dates.
  return Number.isFinite(ms) && ms >= 946684800000 && ms < 7258118400000 ? new Date(ms).toISOString() : null;
}
export function normalizeBody(value: string, isHtml: boolean): string {
  let body = value.replace(/\r\n?/g, '\n');
  if (isHtml) {
    body = body.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '')
      .replace(/<!--[^]*?-->/g, '')
      .replace(/<img\b[^>]*>/gi, tag => {
        const alt = /\balt\s*=\s*(["'])([^]*?)\1/i.exec(tag)?.[2];
        return alt ? ` ${alt} ` : ' [图片] ';
      })
      .replace(/<(?:br\b[^>]*|\/\s*(?:p|div|li|tr|h[1-6]|blockquote|pre)\s*)>/gi, '\n')
      .replace(/<\/\s*(?:td|th)\s*>/gi, '\t')
      .replace(/<[^>]*>/g, '');
    body = decodeHTML(body).replace(/\u00a0/g, ' ').replace(/[ \t]+/g, ' ');
  }
  // Keep line breaks and plain-text indentation (code and tables can be meaningful).
  return body.normalize('NFC').replace(/[ \t]+$/gm, '').replace(/^\n+|\n+$/g, '').replace(/\n{3,}/g, '\n\n');
}
function metadataArray(value: unknown, field: string): unknown[] {
  if (value === undefined || value === null || value === '') return [];
  if (typeof value === 'string') {
    try { value = JSON.parse(value); } catch { throw new Error(`invalid_${field}_json`); }
  }
  if (!Array.isArray(value)) throw new Error(`invalid_${field}_shape`);
  return value;
}
export function safeReference(value: unknown): string {
  const s = text(value);
  if (!s) return '';
  // URL references are stored as metadata only. Drop ephemeral auth/tracking queries.
  if (/^https?:\/\//i.test(s)) {
    try { const u = new URL(s); u.search = ''; u.hash = ''; u.username = ''; u.password = ''; return u.href; } catch { return ''; }
  }
  return /^[\w:/.@{}-]{1,1024}$/.test(s) ? s : '';
}
export function normalizeAttachments(properties: Record<string, unknown>, html: string): Attachment[] {
  const attachments: Attachment[] = [];
  for (const value of metadataArray(properties.files, 'files')) {
    const f = record(value);
    if (!f) throw new Error('invalid_file_entry');
    const info = record(f.fileInfo);
    attachments.push({ id: text(f.id) || text(f.itemid), name: text(f.fileName) || text(f.title) || '附件',
      type: text(f.fileType) || text(f.type) || 'file', reference: safeReference(f.objectUrl || info?.fileUrl || f.itemid) });
  }
  for (const tag of html.match(/<img\b[^>]*>/gi) ?? []) {
    const src = /\b(?:src|itemid)\s*=\s*(["'])([^]*?)\1/i.exec(tag)?.[2] ?? '';
    const alt = decodeHTML(/\balt\s*=\s*(["'])([^]*?)\1/i.exec(tag)?.[2] ?? '图片');
    // Emoticons are text, not downloaded images or file attachments.
    if (/itemtype=["'][^"']*Emoji/i.test(tag)) continue;
    const reference = safeReference(decodeHTML(src));
    attachments.push({ id: sha256(reference || alt).slice(0, 20), name: alt, type: 'image', reference });
  }
  const cards = metadataArray(properties.cards, 'cards');
  for (const v of cards) {
    const card = record(v);
    if (!card) throw new Error('invalid_card_entry');
    attachments.push({ id: text(card.id) || text(card.cardId), name: text(card.title) || '卡片',
      type: 'card', reference: safeReference(card.url) });
  }
  return [...new Map(attachments.map(a => [JSON.stringify(a), a])).values()]
    .sort((a,b) => JSON.stringify(a).localeCompare(JSON.stringify(b), 'en'));
}
export function compareRevision(a: string, b: string): number | null {
  if (a === b) return 0;
  if (/^\d+$/.test(a) && /^\d+$/.test(b)) return BigInt(a) > BigInt(b) ? 1 : -1;
  return null;
}
