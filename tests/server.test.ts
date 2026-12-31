import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createHmac } from 'node:crypto';
import http from 'node:http';
import { Archive } from '../src/db/archive.js';
import { HistoryEngine } from '../src/history/history-engine.js';
import { startLocalServer } from '../src/server/local-web.js';
import { DEFAULT_SETTINGS } from '../src/model.js';
import { validateSettings,dataDirectory } from '../src/config.js';
import { batch,message } from './helpers.js';

test('real HTTP API returns archived business content and rejects unauthenticated/cross-site access',async t=>{
  const archive=new Archive(':memory:');new HistoryEngine(archive).ingest(batch([message()]));
  new HistoryEngine(archive).ingest(batch([message('edited-message')],2));
  let settings={...DEFAULT_SETTINGS};
  const server=await startLocalServer({archive,webDir:fileURLToPath(new URL('../../web/',import.meta.url)),dataDir:process.env.LOCALAPPDATA?`${process.env.LOCALAPPDATA}\\TimusiMessageGuard-test`:'test-only',demo:false,
    getStatus:()=>({state:'guarding',sources:[{sourceId:'src-1',path:'C:\\Users\\secret\\cache',state:'ok'}]}),getSettings:()=>settings,updateSettings:async value=>{settings=value;},refresh:()=>{},shutdown:()=>{}},0);
  t.after(async()=>{await server.close();archive.close();});
  const base=`http://127.0.0.1:${server.port}`,auth={Authorization:`Bearer ${server.token}`};
  assert.equal((await fetch(`${base}/api/messages`)).status,401);
  assert.equal((await fetch(`${base}/api/messages`,{headers:{Authorization:server.token}})).status,401);
  assert.equal((await fetch(`${base}/api/messages`,{headers:{...auth,Origin:'https://untrusted.example'}})).status,403);
  // Node's fetch rewrites Host, so use the actual HTTP transport for this probe.
  const hostStatus=await new Promise<number|undefined>((resolve,reject)=>{
    const req=http.get(`${base}/api/messages`,{headers:{...auth,Host:'evil.example'}},res=>{res.resume();resolve(res.statusCode);});req.on('error',reject);
  });
  assert.equal(hostStatus,403);
  const nonce='0123456789abcdef0123456789abcdef';
  const proofRes=await fetch(`${base}/api/status`,{headers:{...auth,'X-TMG-Nonce':nonce}});
  assert.equal(proofRes.status,200);
  assert.equal(proofRes.headers.get('x-tmg-proof'),createHmac('sha256',server.token).update(nonce).digest('hex'));
  const statusJson=await proofRes.json() as {sources?:{path?:string;sourceId?:string}[]};
  assert.equal(statusJson.sources?.[0]?.sourceId,'src-1');
  assert.equal(statusJson.sources?.[0]?.path,undefined);
  const codeRes=await fetch(`${base}/api/auth/code`,{method:'POST',headers:auth});
  assert.equal(codeRes.status,200);
  const {code}=await codeRes.json() as {code:string};
  assert.match(code,/^[0-9a-f]{64}$/);
  const exchanged=await fetch(`${base}/api/auth/exchange`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({code})});
  assert.equal(exchanged.status,200);
  assert.deepEqual(await exchanged.json(),{token:server.token});
  const replay=await fetch(`${base}/api/auth/exchange`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({code})});
  assert.equal(replay.status,401);
  if(process.env.LOCALAPPDATA){
    const settingsRes=await(await fetch(`${base}/api/settings`,{headers:auth})).json() as {dataDir:string};
    assert.equal(settingsRes.dataDir,'%LOCALAPPDATA%\\TimusiMessageGuard-test');
  }
  const doubleSlash=await new Promise<number|undefined>((resolve,reject)=>{
    const req=http.get(`${base}//evil.example/api/status`,{headers:auth},res=>{res.resume();resolve(res.statusCode);});req.on('error',reject);
  });
  assert.equal(doubleSlash,400);
  assert.equal((await fetch(`${base}/api/conversations?q=${'a'.repeat(501)}`,{headers:auth})).status,400);
  const response=await fetch(`${base}/api/messages?q=${encodeURIComponent('8 点')}`,{headers:auth});assert.equal(response.status,200);
  const found=await response.json() as {total:number;items:{body:string;matchedVersion:number;id:number}[]};
  assert.equal(found.total,1);assert.equal(found.items[0]!.body,'今晚 9 点上线');assert.equal(found.items[0]!.matchedVersion,1);
  const detail=await(await fetch(`${base}/api/messages/${found.items[0]!.id}`,{headers:auth})).json() as {versions:{body:string}[]};
  assert.deepEqual(detail.versions.map(v=>v.body),['今晚 8 点上线','今晚 9 点上线']);
  assert.equal((await fetch(`${base}/api/messages?limit=-1`,{headers:auth})).status,400);
  assert.equal((await fetch(`${base}/api/messages/999999`,{headers:auth})).status,404);
  const invalid=await fetch(`${base}/api/settings`,{method:'PATCH',headers:{...auth,'Content-Type':'application/json'},body:JSON.stringify({scanIntervalMs:1})});
  assert.equal(invalid.status,400);assert.equal(settings.scanIntervalMs,5000);
  const valid=await fetch(`${base}/api/settings`,{method:'PATCH',headers:{...auth,'Content-Type':'application/json'},body:JSON.stringify({scanIntervalMs:10000,paused:true,keepOnline:true,preventSleep:false})});
  assert.equal(valid.status,200);assert.equal(settings.scanIntervalMs,10000);assert.equal(settings.paused,true);assert.equal(settings.keepOnline,true);assert.equal(settings.preventSleep,false);
  const sleepOnly=await fetch(`${base}/api/settings`,{method:'PATCH',headers:{...auth,'Content-Type':'application/json'},body:JSON.stringify({keepOnline:false,preventSleep:true})});
  assert.equal(sleepOnly.status,200);assert.equal(settings.keepOnline,false);assert.equal(settings.preventSleep,true);
  const diagnostics=await(await fetch(`${base}/api/diagnostics`,{headers:auth})).text();
  assert.equal(diagnostics.includes('今晚'),false);assert.equal(diagnostics.includes('测试用户'),false);assert.equal(diagnostics.includes('tenant-a:user-a'),false);
  const homepage=await fetch(base);assert.equal(homepage.status,200);assert.match(homepage.headers.get('content-security-policy')??'',/connect-src 'self'/);
  assert.equal((homepage.headers.get('content-security-policy')??'').includes('data:'),false);
  const body=await homepage.text();assert.equal(body.includes('今晚 9 点上线'),false);assert.equal(body.includes('https://github.com/jidh1209'),true);
  assert.equal(body.includes('id="keep-online"'),true);assert.equal(body.includes('id="prevent-sleep"'),true);
});
test('settings reject unknown keys and attempts to write inside cache data',()=>{
  assert.throws(()=>validateSettings({sourcePath:'C:\\Teams'}),/unknown_setting/);
  assert.throws(()=>validateSettings({autoStart:'yes'}),/boolean/);
  assert.throws(()=>validateSettings({keepOnline:1}),/boolean/);
  assert.throws(()=>validateSettings({preventSleep:'true'}),/boolean/);
  assert.throws(()=>validateSettings({deletionConfirmationScans:1}),/threshold/);
  const legacy=validateSettings({scanIntervalMs:5000,deletionConfirmationScans:3,autoStart:false,paused:false});
  assert.equal(legacy.keepOnline,false);assert.equal(legacy.preventSleep,false);
  assert.throws(()=>dataDirectory(false,'C:\\Users\\test\\MSTeams_123\\IndexedDB'),/inside_cache/);
});
