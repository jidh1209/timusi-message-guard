import type { ServerResponse } from 'node:http';
import { once } from 'node:events';
import { setImmediate } from 'node:timers/promises';
import type { Archive } from '../db/archive.js';
import type { MessageFilter } from '../db/message-query.js';
import type { Attachment } from '../model.js';

const columns = ['会话名称','发送者','发送时间','正文','当前状态','版本号','已保存版本数','版本记录类型',
  '版本归档时间','版本编辑时间（客户端）','首次归档时间','最近编辑时间（客户端）','删除时间（客户端）',
  '最近删除标记观察时间','附件名称','附件引用','账户ID','会话ID','消息ID','发送者ID','缓存来源ID','来源修订号','归档说明'];
const statusLabels: Record<string, string> = { active:'正常', edited:'已编辑', deleted:'已删除 / 撤回', possibly_missing:'暂时缺失（待确认）', possibly_deleted:'持续缺失（待确认）' };
const eventLabels: Record<string, string> = { captured:'首次保存', edited:'正文编辑', attachment_changed:'附件变化' };

function cell(value: unknown): string {
  let text = value === null || value === undefined ? '' : String(value);
  // CSV quoting alone does not prevent spreadsheet formulas or long-ID precision loss.
  if (/^\s*[=+\-@]/u.test(text) || /^[\t\r\n]/.test(text) || /^\d{16,}$/.test(text) || /^0\d+$/.test(text)) text = `'${text}`;
  return `"${text.replaceAll('"', '""')}"`;
}

export function csvTimeFormatter(timeZone: string): (value: unknown) => string {
  const formatter = new Intl.DateTimeFormat('en-GB', { timeZone, year:'numeric', month:'2-digit', day:'2-digit',
    hour:'2-digit', minute:'2-digit', second:'2-digit', hourCycle:'h23', timeZoneName:'longOffset' });
  return value => {
    if (!value) return '';
    const date = new Date(String(value));
    const p = Object.fromEntries(formatter.formatToParts(date).map(part => [part.type, part.value]));
    const offset = p.timeZoneName === 'GMT' ? '+00:00' : p.timeZoneName!.replace('GMT', '');
    return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}.${String(date.getUTCMilliseconds()).padStart(3,'0')}${offset}`;
  };
}

export async function sendMessageCsv(response: ServerResponse, archive: Archive, filter: MessageFilter, allVersions: boolean, timeZone: string, layout: 'full' | 'compact' = 'full'): Promise<void> {
  const time = csvTimeFormatter(timeZone), rows = archive.exportRows(filter, allVersions);
  const controller = new AbortController();
  const onClose = () => controller.abort();
  response.once('close', onClose);
  const write = async (chunk: string) => {
    controller.signal.throwIfAborted();
    if (!response.write(chunk)) await once(response, 'drain', { signal: controller.signal });
  };
  try {
    let next = rows.next(); // Fail before sending a success header if the query cannot run.
    const filename = `timusi-messages-${layout === 'compact' ? 'compact-' : ''}${allVersions ? 'versions-' : ''}${new Date().toISOString().replace(/[:.]/g,'-')}.csv`;
    response.writeHead(200, { 'Content-Type':'text/csv; charset=utf-8', 'Content-Disposition':`attachment; filename="${filename}"`, 'Cache-Control':'no-store' });
    const headers = layout === 'compact' ? ['发送人','消息','发送时间'] : columns;
    await write('\uFEFF' + headers.map(cell).join(',') + '\r\n');
    let written = 0;
    while (!next.done) {
      const r = next.value, attachments = JSON.parse(String(r.attachments ?? '[]')) as Attachment[];
      const values = layout === 'compact' ? [r.sender_name, r.body ?? '', time(r.sent_at)] : [r.conversation_title, r.sender_name, time(r.sent_at), r.body ?? '', statusLabels[String(r.status)] ?? r.status,
        r.version, r.current_version, eventLabels[String(r.version_event)] ?? r.version_event,
        time(r.version_observed_at), time(r.version_edited_at), time(r.first_seen_at), time(r.edited_at), time(r.deleted_at), time(r.deletion_observed_at),
        attachments.map(a => a.name).join('\n'), attachments.map(a => a.reference).join('\n'), r.account_id, r.conversation_id, r.message_id,
        r.sender_id, r.source_id, r.version_source_revision ?? r.source_version,
        r.current_version === 0 ? '首次归档时已删除，未保存到原文' : ''];
      await write(values.map(cell).join(',') + '\r\n');
      // Yield even on a fast connection so status, search and cancellation stay responsive.
      if (++written % 128 === 0) await setImmediate();
      controller.signal.throwIfAborted();
      next = rows.next();
    }
    response.end();
  } finally { rows.return(undefined); response.off('close', onClose); }
}
