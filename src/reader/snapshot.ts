import fs from 'node:fs/promises';
import path from 'node:path';
import { parseTable } from 'libzaungast/format';
import type { TableReadResult, SnapshotSource } from 'libzaungast/format';
import { loadSnapshotFrom } from 'libzaungast/web';
import { sha256 } from '../parser/normalizer.js';
import { classifyStore } from '../parser/stores.js';

interface FileStamp { name: string; size: number; mtime: number; birth: number; inode: number; }
interface Copy { stamp: string; bytes?: Uint8Array; table?: TableReadResult; catalog?: TableReadResult; maxSequence?: number; }
const isDatabaseFile = (name: string) => /^(?:\d+\.(?:ldb|log)|CURRENT|MANIFEST-\d+)$/.test(name);
const crcTable = Uint32Array.from({ length: 256 }, (_, n) => {
  let c = n; for (let i = 0; i < 8; i++) c = c & 1 ? 0x82f63b78 ^ (c >>> 1) : c >>> 1; return c >>> 0;
});
function crc32c(bytes: Uint8Array, start: number, end: number): number {
  let c = 0xffffffff;
  for (let i = start; i < end; i++) c = (crcTable[(c ^ bytes[i]!) & 255]! ^ (c >>> 8)) >>> 0;
  return (c ^ 0xffffffff) >>> 0;
}
// Upstream intentionally accepts a valid WAL prefix. An archiver must surface partial
// data instead of treating an incomplete batch as a complete cache observation.
export function validateWal(bytes: Uint8Array): boolean {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 0, fragmented = false;
  while (offset < bytes.length) {
    const leftInBlock = 32768 - offset % 32768;
    if (leftInBlock < 7) {
      if (bytes.subarray(offset, Math.min(offset + leftInBlock, bytes.length)).some(b => b !== 0)) return false;
      offset += leftInBlock; continue;
    }
    if (offset + 7 > bytes.length) return !fragmented && bytes.subarray(offset).every(b => b === 0);
    const len = view.getUint16(offset + 4, true), type = bytes[offset + 6]!;
    if (type === 0 && len === 0) {
      if (bytes.subarray(offset, Math.min(offset + leftInBlock, bytes.length)).some(b => b !== 0)) return false;
      offset += leftInBlock; continue;
    }
    if (type < 1 || type > 4 || len + 7 > leftInBlock || offset + 7 + len > bytes.length) return false;
    const stored = view.getUint32(offset, true), unmasked = (stored - 0xa282ead8) >>> 0;
    const expected = ((unmasked >>> 17) | (unmasked << 15)) >>> 0;
    if (expected !== crc32c(bytes, offset + 6, offset + 7 + len)) return false;
    if ((type === 1 || type === 2) && fragmented) return false;
    if ((type === 3 || type === 4) && !fragmented) return false;
    if (type === 2) fragmented = true;
    if (type === 4) fragmented = false;
    offset += 7 + len;
  }
  return !fragmented;
}

export class SnapshotBusyError extends Error { constructor() { super('cache_changed_during_snapshot'); } }
const transientFileError=(error:unknown)=>['ENOENT','EBUSY','EACCES','EPERM'].includes(String((error as NodeJS.ErrnoException)?.code));
export function readerErrorCode(error:unknown):string{
  const raw=error instanceof Error?error.message:'';
  if(/^[a-z_]{3,80}$/.test(raw))return raw;
  const code=String((error as NodeJS.ErrnoException)?.code??'');
  return /^[A-Z]{2,12}$/.test(code)?`filesystem_${code.toLowerCase()}`:'reader_io_error';
}
// Chromium IndexedDB prefix layout, as documented/implemented by libzaungast
// (Apache-2.0). This projection keeps its decoder, while excluding unrelated
// calendar/profile/search-index payloads from the resident table cache.
export function indexedDbPrefix(key:Uint8Array):{databaseId:number;objectStoreId:number;indexId:number}|null{
  if(!key.length)return null;
  const header=key[0]!,widths=[((header>>5)&7)+1,((header>>2)&7)+1,(header&3)+1];
  if(key.length<1+widths.reduce((a,b)=>a+b,0))return null;
  let p=1;const numbers=widths.map(width=>{let value=0;for(let i=0;i<width;i++)value+=key[p++]!*2**(8*i);return value;});
  if(numbers.some(n=>!Number.isSafeInteger(n)))return null;
  return{databaseId:numbers[0]!,objectStoreId:numbers[1]!,indexId:numbers[2]!};
}
function project(table:TableReadResult,keep:(prefix:NonNullable<ReturnType<typeof indexedDbPrefix>>)=>boolean):TableReadResult{
  const entries:TableReadResult['entries']=[];
  for(const [key,value]of table.entries){const prefix=indexedDbPrefix(key);if(!prefix||keep(prefix))entries.push([Buffer.from(key),Buffer.from(value)]);}
  return{entries,lossy:table.lossy};
}
function maxSequence(table:TableReadResult):number{
  let max=0;for(const [key]of table.entries){if(key.length<8)throw new Error('invalid_table_key');let seq=0;for(let i=0;i<7;i++)seq+=key[key.length-7+i]!*2**(8*i);if(!Number.isSafeInteger(seq))throw new Error('unsafe_leveldb_sequence');max=Math.max(max,seq);}return max;
}
export class SnapshotReader {
  private copies = new Map<string, Copy>();
  private lastSignature = '';
  private targetSignature = '';
  constructor(readonly sourcePath: string) {}
  async inventory(): Promise<FileStamp[]> {
    const names = (await fs.readdir(this.sourcePath)).filter(isDatabaseFile).sort();
    if (!names.includes('CURRENT') || !names.some(n => /^MANIFEST-/.test(n))) throw new Error('invalid_leveldb_directory');
    return Promise.all(names.map(async name => {
      const s = await fs.lstat(path.join(this.sourcePath, name));
      if (!s.isFile() || s.isSymbolicLink()) throw new Error('unexpected_cache_file_type');
      return { name, size: s.size, mtime: s.mtimeMs, birth: s.birthtimeMs, inode: s.ino };
    }));
  }
  async capture(force = false): Promise<{ snapshot: ReturnType<typeof loadSnapshotFrom>; signature: string; copiedBytes: number; reusedTables: number; } | null> {
    let copiedBytes = 0;
    for (let attempt = 0; attempt < 4; attempt++) {
      let before:FileStamp[];
      try{before=await this.inventory();}catch(error){if(transientFileError(error))continue;throw error;}
      const signature = sha256(JSON.stringify(before));
      if (!force && signature === this.lastSignature) return null;
      const next = new Map<string, Copy>();
      try {
        for (const entry of before) {
          const stamp = JSON.stringify(entry), cached = this.copies.get(entry.name);
          if (cached?.stamp === stamp && entry.name.endsWith('.ldb')) next.set(entry.name, cached);
          else {
            // Copies are private memory buffers; decoder receives no Teams file handle.
            // No native LevelDB open, file lock, mmap, source write, or temp cache on disk.
            const handle = await fs.open(path.join(this.sourcePath, entry.name), 'r');
            let bytes: Buffer;
            try { bytes = await handle.readFile(); } finally { await handle.close(); }
            if (bytes.length !== entry.size) throw new SnapshotBusyError();
            copiedBytes += bytes.length;
            next.set(entry.name, { stamp, bytes });
          }
        }
        this.copies = next;
        if (JSON.stringify(before) !== JSON.stringify(await this.inventory())) continue;
        const current = Buffer.from(next.get('CURRENT')!.bytes!).toString('utf8').trim();
        if (!/^MANIFEST-\d+$/.test(current) || !next.has(current)) throw new Error('invalid_leveldb_manifest');
        const catalogs = new Map<string, TableReadResult>();
        const source: SnapshotSource = { names: () => [...next.keys()], read: name => {
          const bytes = next.get(name)?.bytes; if (!bytes) throw new Error('missing_snapshot_file'); return bytes;
        } };
        for (const [name, copy] of next) {
          if (name.endsWith('.log') && !validateWal(copy.bytes!)) throw new Error('incomplete_or_corrupt_wal');
          if (name.endsWith('.ldb')) {
            if(!copy.catalog){
              const parsed=parseTable(copy.bytes!);if(parsed.lossy)throw new Error('corrupt_leveldb_table');
              copy.maxSequence=maxSequence(parsed);
              copy.catalog=project(parsed,p=>p.databaseId===0||p.objectStoreId===0);
            }
            catalogs.set(name,copy.catalog);
          }
        }
        const catalogSnapshot=loadSnapshotFrom(source,{parsedTables:catalogs});
        if(catalogSnapshot.lossy)throw new Error('partial_leveldb_catalog');
        const targets=new Set<string>();
        for(const [key,store]of catalogSnapshot.storeNames){
          const dbName=catalogSnapshot.dbNames.get(Number(key.split(':')[0]))??'';
          // Unknown message-like stores are projected too, so the parser can reject the scan.
          if(classifyStore(dbName,store))targets.add(key);
        }
        const targetSignature=[...targets].sort().join('|');
        const tables=new Map<string,TableReadResult>();let reusedTables=0;
        for(const [name,copy]of next){
          if(!name.endsWith('.ldb'))continue;
          if(copy.table&&this.targetSignature===targetSignature)reusedTables++;
          else{
            if(!copy.bytes){copy.bytes=await fs.readFile(path.join(this.sourcePath,name));copiedBytes+=copy.bytes.length;}
            const parsed=parseTable(copy.bytes);if(parsed.lossy)throw new Error('corrupt_leveldb_table');
            copy.table=project(parsed,p=>p.databaseId===0||p.objectStoreId===0||(p.indexId===1&&targets.has(`${p.databaseId}:${p.objectStoreId}`)));
          }
          tables.set(name,copy.table);
          copy.bytes=undefined; // release large raw buffers; only private projected copies survive
        }
        // A target-set change may have required re-reading an old table above.
        if(JSON.stringify(before)!==JSON.stringify(await this.inventory())){this.targetSignature=targetSignature;continue;}
        const snapshot = loadSnapshotFrom(source, { parsedTables: tables });
        if (snapshot.lossy) throw new Error('partial_leveldb_snapshot');
        snapshot.maxSeq=Math.max(snapshot.maxSeq,...[...next.values()].map(c=>c.maxSequence??0));
        this.targetSignature=targetSignature;
        this.lastSignature = signature;
        return { snapshot, signature, copiedBytes, reusedTables };
      } catch (error) {
        if (error instanceof SnapshotBusyError || transientFileError(error)) continue;
        throw error;
      }
    }
    throw new SnapshotBusyError();
  }
  invalidate(): void { this.lastSignature = ''; }
}
