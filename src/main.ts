import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Archive } from './db/archive.js';
import { dataDirectory,readSettings,writeSettings,setAutoStart,isAutoStartEnabled } from './config.js';
import { Coordinator,createLogger } from './watcher/coordinator.js';
import { startLocalServer } from './server/local-web.js';
import { seedDemo,applyDemoAction } from './demo.js';

function option(name:string):string|undefined{const index=process.argv.indexOf(name);if(index<0)return undefined;const value=process.argv[index+1];if(!value||value.startsWith('--'))throw new Error(`missing_${name.slice(2).replaceAll('-','_')}`);return value;}
async function main():Promise<void>{
  const demo=process.argv.includes('--demo'),dataDir=dataDirectory(demo,option('--data-dir'));
  const port=Number(option('--port')??0);if(!Number.isInteger(port)||port<0||port>65535)throw new Error('invalid_port');
  const archive=new Archive(path.join(dataDir,'message_history.db'));
  let settings=readSettings(dataDir);settings.autoStart=demo?false:await isAutoStartEnabled();
  if(demo){settings.keepOnline=false;settings.preventSleep=false;}
  const log=createLogger(dataDir),trayPath=option('--tray-path');
  const webDir=option('--web-dir')||fileURLToPath(new URL('../../web/',import.meta.url));
  if(!fs.existsSync(path.join(webDir,'index.html')))throw new Error('web_assets_missing');
  if(demo)seedDemo(archive);
  let coordinator:Coordinator|null=null,closing=false;
  let parentTimer:NodeJS.Timeout|null=null;
  const service=await startLocalServer({archive,webDir,dataDir,demo,
    getStatus:()=>demo?{state:'demo',scanning:false,teamsRunning:false,lastScanAt:null,lastError:null,lastDurationMs:0,sources:[]}:{...coordinator?.status},
    getSettings:()=>settings,
    updateSettings:async next=>{
      if(demo&&(next.keepOnline||next.preventSleep))throw new Error('demo_cannot_enable_keep_alive');
      if(next.autoStart!==settings.autoStart){if(demo)throw new Error('demo_cannot_enable_startup');await setAutoStart(next.autoStart,trayPath);}
      writeSettings(dataDir,next);settings=next;coordinator?.update(settings);
    },refresh:()=>coordinator?.request(true),shutdown:()=>{void shutdown();},demoAction:action=>applyDemoAction(archive,action)
  },port);
  if(!demo)coordinator=new Coordinator(archive.filename,settings,log,option('--source'));
  const session={port:service.port,token:service.token,pid:process.pid,startedAt:new Date().toISOString(),demo};
  // On Windows Node ignores POSIX mode bits; access relies on the per-user %LOCALAPPDATA% directory ACL.
  const sessionFile=path.join(dataDir,'session.json'),sessionTmp=path.join(dataDir,'session.json.new');
  fs.writeFileSync(sessionTmp,JSON.stringify(session),{mode:0o600});
  fs.renameSync(sessionTmp,sessionFile);
  log('started',{state:demo?'demo':'starting'});
  // The tray reads session.json to open the authorized local UI. Tokens never go in logs.
  process.stdout.write(`Timusi Message Guard ready at http://127.0.0.1:${service.port}\n`);
  const parentPid=Number(option('--parent-pid')??0);
  if(parentPid)parentTimer=setInterval(()=>{try{process.kill(parentPid,0);}catch{void shutdown();}},5000);
  async function shutdown():Promise<void>{
    if(closing)return;closing=true;if(parentTimer)clearInterval(parentTimer);
    await service.close();await coordinator?.close();archive.close();
    try{const current=JSON.parse(fs.readFileSync(sessionFile,'utf8')) as {pid?:unknown};if(current.pid===process.pid)fs.unlinkSync(sessionFile);}catch{}
    log('stopped',{});process.exitCode=0;
  }
  process.on('SIGINT',()=>{void shutdown();});process.on('SIGTERM',()=>{void shutdown();});
}
main().catch(error=>{
  const code=(error as NodeJS.ErrnoException).code;
  process.stderr.write(code==='EADDRINUSE'?'Message Guard port is in use. Open the existing tray instance, or choose --port.\n':`Message Guard could not start: ${/^[a-z_]{3,90}$/.test(String(error?.message))?error.message:'local_startup_error'}\n`);
  process.exitCode=1;
});
