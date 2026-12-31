import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { DEFAULT_SETTINGS, type GuardSettings } from './model.js';
const run = promisify(execFile);
const REG_EXE = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'reg.exe');
export function dataDirectory(demo: boolean,override?: string): string {
  const dir=path.resolve(override || path.join(process.env.LOCALAPPDATA || path.join(os.homedir(),'AppData','Local'),demo?'TimusiMessageGuard-demo':'TimusiMessageGuard'));
  if (/[/\\](?:MSTeams[^/\\]*|EBWebView|IndexedDB)(?:[/\\]|$)/i.test(dir)) throw new Error('data_directory_must_not_be_inside_cache');
  fs.mkdirSync(dir,{recursive:true}); return dir;
}
export function validateSettings(value: unknown,base: GuardSettings = DEFAULT_SETTINGS): GuardSettings {
  if (!value || typeof value!=='object' || Array.isArray(value)) throw new Error('invalid_settings');
  const patch=value as Record<string,unknown>;
  if(Object.keys(patch).some(k=>!['scanIntervalMs','deletionConfirmationScans','autoStart','paused','keepOnline','preventSleep'].includes(k))) throw new Error('unknown_setting');
  if(patch.scanIntervalMs!==undefined && (!Number.isInteger(patch.scanIntervalMs)||Number(patch.scanIntervalMs)<1000||Number(patch.scanIntervalMs)>60000))throw new Error('invalid_scan_interval');
  if(patch.deletionConfirmationScans!==undefined && (!Number.isInteger(patch.deletionConfirmationScans)||Number(patch.deletionConfirmationScans)<2||Number(patch.deletionConfirmationScans)>20))throw new Error('invalid_missing_threshold');
  for(const k of ['autoStart','paused','keepOnline','preventSleep'])if(patch[k]!==undefined&&typeof patch[k]!=='boolean')throw new Error('invalid_boolean_setting');
  return {...base,...patch} as GuardSettings;
}
export function readSettings(dataDir:string):GuardSettings {
  const file=path.join(dataDir,'config.json');
  if(!fs.existsSync(file))return {...DEFAULT_SETTINGS};
  return validateSettings(JSON.parse(fs.readFileSync(file,'utf8')));
}
export function writeSettings(dataDir:string,settings:GuardSettings):void {
  // On Windows Node ignores POSIX mode bits; access relies on the per-user %LOCALAPPDATA% directory ACL.
  const temporary=path.join(dataDir,'config.json.new');fs.writeFileSync(temporary,JSON.stringify(settings,null,2),{mode:0o600});
  fs.renameSync(temporary,path.join(dataDir,'config.json'));
}
export async function setAutoStart(enabled:boolean,trayPath:string|undefined):Promise<void> {
  const resolved=trayPath?path.resolve(trayPath):'';
  if(process.platform!=='win32'||!resolved||path.basename(resolved).toLowerCase()!=='timusimessageguard.exe'||!fs.existsSync(resolved))throw new Error('startup_requires_windows_tray');
  const key='HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
  if(enabled)await run(REG_EXE,['add',key,'/v','TimusiMessageGuard','/t','REG_SZ','/d',`"${resolved}" --background`,'/f'],{windowsHide:true});
  else {
    const existing=await run(REG_EXE,['query',key,'/v','TimusiMessageGuard'],{windowsHide:true}).then(()=>true,()=>false);
    if(existing)await run(REG_EXE,['delete',key,'/v','TimusiMessageGuard','/f'],{windowsHide:true});
  }
}
export async function isAutoStartEnabled():Promise<boolean> {
  if(process.platform!=='win32')return false;
  return run(REG_EXE,['query','HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run','/v','TimusiMessageGuard'],{windowsHide:true}).then(r=>/TimusiMessageGuard\.exe/i.test(r.stdout),()=>false);
}
