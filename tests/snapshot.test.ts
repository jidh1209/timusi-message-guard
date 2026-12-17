import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {SnapshotReader,SnapshotBusyError,readerErrorCode} from '../src/reader/snapshot.js';
async function source(t:TestContext){
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'tmg-snapshot-'));
  t.after(async()=>{await fs.rm(dir,{recursive:true,force:true});});
  await fs.writeFile(path.join(dir,'CURRENT'),'MANIFEST-000001\n');await fs.writeFile(path.join(dir,'MANIFEST-000001'),'');
  await fs.writeFile(path.join(dir,'000002.log'),Buffer.alloc(0));return dir;
}
test('snapshot only reads allowed files and never creates LOCK or changes source bytes',async t=>{
  const dir=await source(t);await fs.writeFile(path.join(dir,'LOG'),'not input data');
  const before=await Promise.all((await fs.readdir(dir)).map(async n=>[n,(await fs.readFile(path.join(dir,n))).toString('hex')]));
  const reader=new SnapshotReader(dir);const capture=await reader.capture();assert.ok(capture);assert.equal(capture.snapshot.lossy,false);
  assert.equal(await reader.capture(),null);
  const after=await Promise.all((await fs.readdir(dir)).map(async n=>[n,(await fs.readFile(path.join(dir,n))).toString('hex')]));assert.deepEqual(after,before);
});
test('a source file disappearing during initial inventory is retried, not parsed partially',async t=>{
  const reader=new SnapshotReader(await source(t)),original=reader.inventory.bind(reader);let calls=0;
  reader.inventory=async()=>{if(++calls===1)throw Object.assign(new Error('private path'),{code:'ENOENT'});return original();};
  assert.ok(await reader.capture());assert.ok(calls>=3);
});
test('persistent cache file locks stop after bounded retries and errors never expose paths',async t=>{
  const reader=new SnapshotReader(await source(t));let calls=0;
  reader.inventory=async()=>{calls++;throw Object.assign(new Error('C:\\private\\message.log'),{code:'EBUSY'});};
  await assert.rejects(reader.capture(),SnapshotBusyError);assert.equal(calls,4);
  assert.equal(readerErrorCode(Object.assign(new Error('C:\\private\\message.log'),{code:'EIO'})),'filesystem_eio');
});
