import http,{type IncomingMessage,type ServerResponse} from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHmac,randomBytes,timingSafeEqual } from 'node:crypto';
import type { Archive } from '../db/archive.js';
import type { GuardSettings } from '../model.js';
import { validateSettings } from '../config.js';
import type { MessageFilter } from '../db/message-query.js';
import { csvTimeFormatter, sendMessageCsv } from './csv-export.js';

interface Services {
  archive:Archive; webDir:string; dataDir:string; demo:boolean;
  getStatus:()=>Record<string,unknown>; getSettings:()=>GuardSettings;
  updateSettings:(settings:GuardSettings)=>Promise<void>;
  refresh:()=>void; shutdown:()=>void; demoAction?:(action:string)=>void;
}
class HttpError extends Error { constructor(readonly status:number,message:string){super(message);} }
const staticFiles:Record<string,[string,string]>={
  '/':['index.html','text/html; charset=utf-8'],
  '/app.js':['app.js','text/javascript; charset=utf-8'],
  '/style.css':['style.css','text/css; charset=utf-8'],
  '/icon.svg':['icon.svg','image/svg+xml']
};
async function readJson(request:IncomingMessage):Promise<unknown>{
  if(!/^application\/json(?:;|$)/i.test(request.headers['content-type']??''))throw new HttpError(415,'json_required');
  const chunks:Buffer[]=[];let length=0;
  for await(const chunk of request){const b=Buffer.from(chunk as Uint8Array);length+=b.length;if(length>16384)throw new HttpError(413,'request_too_large');chunks.push(b);}
  try{return JSON.parse(Buffer.concat(chunks).toString('utf8'));}catch{throw new HttpError(400,'invalid_json');}
}
function json(response:ServerResponse,status:number,value:unknown):void{
  response.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'});response.end(JSON.stringify(value));
}
function integer(value:string|null,fallback:number,min:number,max:number):number{
  if(value===null)return fallback;if(!/^\d+$/.test(value))throw new HttpError(400,'invalid_pagination');
  const n=Number(value);if(!Number.isSafeInteger(n)||n<min||n>max)throw new HttpError(400,'invalid_pagination');return n;
}
function messageFilters(params: URLSearchParams): MessageFilter {
  const query=params.get('q')??'',status=params.get('status')??'all';
  if(query.length>500)throw new HttpError(400,'query_too_long');
  if(!['all','active','edited','deleted','history','uncertain','possibly_missing','possibly_deleted'].includes(status))throw new HttpError(400,'invalid_status_filter');
  function instant(key:string):string|undefined {
    const raw=params.get(key);if(raw===null||raw==='')return undefined;
    const date=new Date(raw);
    if(!Number.isFinite(date.getTime())||date.toISOString()!==raw)throw new HttpError(400,'invalid_date_filter');
    return raw;
  }
  const sentFrom=instant('from'),sentBefore=instant('before');
  if(sentFrom&&sentBefore&&sentFrom>=sentBefore)throw new HttpError(400,'invalid_date_range');
  return {query,status,sourceId:params.get('source')??undefined,accountId:params.get('account')??undefined,
    conversationId:params.get('conversation')??undefined,sentFrom,sentBefore};
}
function maskUserPath(dir:string):string{
  const resolved=path.resolve(dir);
  for(const [envVar,prefix] of [['%LOCALAPPDATA%',process.env.LOCALAPPDATA],['%USERPROFILE%',os.homedir()]] as const){
    if(!prefix)continue;
    const base=path.resolve(prefix);
    if(resolved.toLowerCase()===base.toLowerCase())return envVar;
    if(resolved.toLowerCase().startsWith((base+path.sep).toLowerCase()))return envVar+resolved.slice(base.length);
  }
  return dir;
}
function sanitizeStatus(raw:Record<string,unknown>):Record<string,unknown>{
  const sources=Array.isArray(raw.sources)?raw.sources.map(item=>{
    if(!item||typeof item!=='object')return item;
    const {path:_omitted,...safe}=item as Record<string,unknown>;
    return safe;
  }):raw.sources;
  return {...raw,sources};
}
export async function startLocalServer(services:Services,port=0,token=randomBytes(32).toString('hex')){
  let actualPort=port;
  const exchangeCodes=new Map<string,number>();
  const server=http.createServer((request,response)=>{void handle(request,response);});
  server.requestTimeout=15000;server.headersTimeout=10000;server.keepAliveTimeout=5000;server.maxHeadersCount=50;
  async function handle(request:IncomingMessage,response:ServerResponse):Promise<void>{
    response.setHeader('X-Content-Type-Options','nosniff');
    response.setHeader('Referrer-Policy','no-referrer');
    response.setHeader('Cross-Origin-Resource-Policy','same-origin');
    response.setHeader('X-Frame-Options','DENY');
    response.setHeader('Content-Security-Policy',"default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; font-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'");
    try{
      const origin=`http://127.0.0.1:${actualPort}`;
      if(request.headers.host!==`127.0.0.1:${actualPort}`)throw new HttpError(403,'invalid_host');
      if(request.headers.origin&&request.headers.origin!==origin)throw new HttpError(403,'cross_origin_denied');
      if(request.headers['sec-fetch-site']==='cross-site')throw new HttpError(403,'cross_site_denied');
      const rawUrl=request.url??'/';
      if(!rawUrl.startsWith('/')||rawUrl.startsWith('//'))throw new HttpError(400,'invalid_path');
      const url=new URL(rawUrl,origin),method=request.method??'GET';
      if(url.origin!==origin)throw new HttpError(400,'invalid_path');
      if(url.pathname.startsWith('/api/')){
        if(method==='POST'&&url.pathname==='/api/auth/exchange'){
          const now=Date.now();
          for(const [k,exp] of exchangeCodes)if(exp<=now)exchangeCodes.delete(k);
          const body=await readJson(request) as {code?:unknown};
          const code=typeof body?.code==='string'?body.code:'';
          const expiresAt=exchangeCodes.get(code);
          if(!/^[0-9a-f]{64}$/.test(code)||!expiresAt||expiresAt<=now)throw new HttpError(401,'open_from_tray');
          exchangeCodes.delete(code);
          return json(response,200,{token});
        }
        const auth=request.headers.authorization??'';
        const presented=Buffer.from(auth.startsWith('Bearer ')?auth.slice(7):'');const expected=Buffer.from(token);
        if(presented.length!==expected.length||!timingSafeEqual(presented,expected))throw new HttpError(401,'open_from_tray');
        const nonce=request.headers['x-tmg-nonce'];
        if(typeof nonce==='string'&&/^[0-9a-f]{16,64}$/i.test(nonce))response.setHeader('X-TMG-Proof',createHmac('sha256',token).update(nonce).digest('hex'));
        if(method==='POST'&&url.pathname==='/api/auth/code'){
          const now=Date.now();
          for(const [k,exp] of exchangeCodes)if(exp<=now)exchangeCodes.delete(k);
          if(exchangeCodes.size>=16){const oldest=exchangeCodes.keys().next().value;if(oldest)exchangeCodes.delete(oldest);}
          const code=randomBytes(32).toString('hex');
          exchangeCodes.set(code,now+30000);
          return json(response,200,{code});
        }
        if(method==='GET'&&url.pathname==='/api/status')return json(response,200,{...sanitizeStatus(services.getStatus()),stats:services.archive.stats(),settings:services.getSettings(),demo:services.demo});
        if(method==='GET'&&url.pathname==='/api/messages'){
          return json(response,200,services.archive.search({...messageFilters(url.searchParams),
            limit:integer(url.searchParams.get('limit'),50,1,100),offset:integer(url.searchParams.get('offset'),0,0,10000000)}));
        }
        if(method==='GET'&&url.pathname==='/api/messages/export'){
          const allowed=new Set(['q','status','source','account','conversation','from','before','versions','timeZone','layout']);
          for(const key of url.searchParams.keys())if(!allowed.has(key)||url.searchParams.getAll(key).length!==1)throw new HttpError(400,'invalid_export_parameter');
          const filter=messageFilters(url.searchParams),versions=url.searchParams.get('versions')??'latest',timeZone=url.searchParams.get('timeZone')??'UTC';
          if(!['latest','all'].includes(versions))throw new HttpError(400,'invalid_export_versions');
          const layout=url.searchParams.get('layout')??'full';
          if(layout!=='full'&&layout!=='compact')throw new HttpError(400,'invalid_export_layout');
          if(filter.conversationId&&(!filter.sourceId||!filter.accountId))throw new HttpError(400,'incomplete_conversation_filter');
          try{if(timeZone.length>100)throw new Error();csvTimeFormatter(timeZone);}catch{throw new HttpError(400,'invalid_time_zone');}
          await sendMessageCsv(response,services.archive,filter,versions==='all',timeZone,layout);return;
        }
        if(method==='GET'&&/^\/api\/messages\/\d+$/.test(url.pathname)){
          const id=Number(url.pathname.split('/').at(-1));if(!Number.isSafeInteger(id)||id<1)throw new HttpError(400,'invalid_id');
          const detail=services.archive.detail(id);if(!detail)throw new HttpError(404,'message_not_found');return json(response,200,detail);
        }
        if(method==='GET'&&url.pathname==='/api/conversations'){
          const q=url.searchParams.get('q')??'';if(q.length>500)throw new HttpError(400,'query_too_long');
          return json(response,200,{items:services.archive.listConversations(q)});
        }
        if(method==='GET'&&url.pathname==='/api/accounts')return json(response,200,{items:services.archive.accounts()});
        if(method==='GET'&&url.pathname==='/api/settings')return json(response,200,{...services.getSettings(),dataDir:maskUserPath(services.dataDir),retention:'unlimited',network:'loopback_only'});
        if(method==='GET'&&url.pathname==='/api/diagnostics')return json(response,200,services.archive.diagnostics());
        if(method==='PATCH'&&url.pathname==='/api/settings'){
          let settings:GuardSettings;try{settings=validateSettings(await readJson(request),services.getSettings());}catch(error){if(error instanceof HttpError)throw error;throw new HttpError(400,error instanceof Error?error.message:'invalid_settings');}
          await services.updateSettings(settings);return json(response,200,services.getSettings());
        }
        if(method==='POST'&&url.pathname==='/api/refresh'){services.refresh();return json(response,202,{accepted:true});}
        if(method==='POST'&&url.pathname==='/api/shutdown'){json(response,202,{accepted:true});setTimeout(services.shutdown,100);return;}
        if(method==='POST'&&url.pathname==='/api/demo'&&services.demo&&services.demoAction){
          const body=await readJson(request);const action=(body as {action?:unknown})?.action;
          if(!['edit','delete','restore'].includes(String(action)))throw new HttpError(400,'invalid_demo_action');
          services.demoAction(String(action));return json(response,200,{ok:true});
        }
        throw new HttpError(404,'route_not_found');
      }
      if((method==='GET'||method==='HEAD')&&Object.hasOwn(staticFiles,url.pathname)){
        const [filename,type]=staticFiles[url.pathname]!;const content=await fs.readFile(path.join(services.webDir,filename));
        response.writeHead(200,{'Content-Type':type,'Cache-Control':'no-store'});response.end(method==='HEAD'?undefined:content);return;
      }
      throw new HttpError(404,'route_not_found');
    }catch(error){
      if(!response.headersSent)json(response,error instanceof HttpError?error.status:500,{error:error instanceof HttpError?error.message:'local_service_error'});
      else response.destroy(); // A failed export must not be presented as a complete CSV.
    }
  }
  await new Promise<void>((resolve,reject)=>{server.once('error',reject);server.listen(port,'127.0.0.1',()=>{server.off('error',reject);actualPort=(server.address() as {port:number}).port;resolve();});});
  return {server,port:actualPort,token,url:`http://127.0.0.1:${actualPort}/#token=${token}`,
    close:()=>new Promise<void>((resolve,reject)=>{server.close(error=>error?reject(error):resolve());server.closeIdleConnections();})};
}
