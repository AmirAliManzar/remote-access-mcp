import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { ToolContext } from '../core/context.js';
import { assertToolPermitted } from '../core/policy.js';
import { isWindows, isMac, which } from '../core/platform.js';
const exec=promisify(execFile);

export function registerDiagnosticsTools(server:McpServer,ctx:ToolContext):void{
 server.registerTool('system_diagnostics',{
   description:'Collect a structured system diagnostic snapshot: CPU, memory, load, uptime and disk summary.',
   inputSchema:{},
 },async()=>{
   assertToolPermitted({tool:'system_diagnostics',scopes:ctx.token.scopes,readOnly:ctx.readOnly});
   let disk='';
   try {
     if (isWindows()) {
       // wmic is removed on current Windows 11/Server releases; CIM works on Windows PowerShell 5.1+.
       const r=await exec('powershell.exe',['-NoLogo','-NoProfile','-NonInteractive','-Command','Get-CimInstance Win32_LogicalDisk | Select-Object DeviceID,DriveType,Size,FreeSpace | ConvertTo-Json -Compress'],{timeout:15000,windowsHide:true});
       disk=String(r.stdout).trim();
     } else {
       const r=await exec('df',['-h',isMac()?'/':'/'],{timeout:10000});
       disk=String(r.stdout);
     }
   }catch{}
   return{content:[{type:'text',text:JSON.stringify({platform:process.platform,release:os.release(),arch:os.arch(),cpus:os.cpus().length,totalMemory:os.totalmem(),freeMemory:os.freemem(),load:os.loadavg(),uptime:os.uptime(),disk})}]};
 });
 server.registerTool('diagnose_service',{
   description:'Diagnose a service using status and recent logs (systemd journal on Linux, launchd on macOS, Get-Service/Get-WinEvent on Windows).',
   inputSchema:{name:z.string().regex(/^[A-Za-z0-9@._\-]+$/)},
 },async({name})=>{
   assertToolPermitted({tool:'diagnose_service',scopes:ctx.token.scopes,readOnly:ctx.readOnly});
   try {
     if(isWindows()){
       const safe=name.replace(/'/g,'');
       const script=`$ErrorActionPreference='Continue'; Get-Service -Name '${safe}' | Format-List * | Out-String -Width 200; Write-Output '--- recent Application events ---'; Get-WinEvent -LogName Application -MaxEvents 20 -ErrorAction SilentlyContinue | Where-Object { $_.ProviderName -eq '${safe}' -or $_.Message -match '${safe}' } | Select-Object -First 10 TimeCreated,LevelDisplayName,ProviderName,Message | Format-List | Out-String -Width 200`;
       const r=await exec('powershell.exe',['-NoLogo','-NoProfile','-NonInteractive','-Command',script],{timeout:20000,maxBuffer:200000,windowsHide:true});
       return{content:[{type:'text',text:(r.stdout+r.stderr).slice(0,40000)}]};
     }
     if(isMac()){
       const listed=await exec('launchctl',['list']).catch((e:any)=>({stdout:String(e.stdout||''),stderr:String(e.stderr||e.message)}));
       const line=String(listed.stdout).split('\n').filter(l=>l.includes(name)).slice(0,5).join('\n');
       let logs='';
       try{const r=await exec('log',['show','--last','5m','--style','compact','--predicate',`process == "${name}" OR eventMessage CONTAINS[c] "${name}"`],{timeout:15000,maxBuffer:200000});logs=String(r.stdout).slice(-12000);}catch(e:any){logs=String(e.stderr||e.message).slice(-2000);}
       return{content:[{type:'text',text:`${line||'(no launchd job matching '+name+')'}\n\n--- recent unified log ---\n${logs||'(no recent matching log entries)'}`}]};
     }
     if(!which('systemctl'))return{content:[{type:'text',text:'No supported service manager was found.'}],isError:true};
     const status=await exec('systemctl',['status',name,'--no-pager','-n','30'],{maxBuffer:200000});
     return{content:[{type:'text',text:status.stdout+status.stderr}]};
   }catch(e:any){return{content:[{type:'text',text:String(e.stdout||e.stderr||e.message).slice(0,40000)}],isError:true};}
 });
}
