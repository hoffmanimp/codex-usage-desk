'use strict';
const test=require('node:test');const assert=require('node:assert/strict');const fs=require('node:fs');const os=require('node:os');const path=require('node:path');
const {spawn,spawnSync}=require('node:child_process');const {once}=require('node:events');
const windows=process.platform==='win32';const quote=s=>"'"+s.replace(/'/g,"''")+"'";
function fixture(){
  const parent=fs.mkdtempSync(path.join(os.tmpdir(),'desk-launch-')),root=path.join(parent,'Usage Desk 中文 & space');fs.mkdirSync(root,{recursive:true});
  for(const file of ['setup.ps1','watch-codex.ps1','scripts/windows-launch.ps1','start.cmd','stop.cmd','public/logo-start-black.ico','public/logo-stop-red.ico']){const to=path.join(root,file);fs.mkdirSync(path.dirname(to),{recursive:true});fs.copyFileSync(path.resolve(__dirname,'..',file),to);}
  fs.mkdirSync(path.join(root,'bin'));
  for (const file of ['codex-usage-desk.exe','bin/ccusage.exe']) fs.writeFileSync(path.join(root,file),'');
  return {parent,root,desktop:path.join(parent,'desktop'),startup:path.join(parent,'startup'),close(){const real=fs.realpathSync(parent);assert.equal(path.dirname(real).toLowerCase(),fs.realpathSync(os.tmpdir()).toLowerCase());assert.ok(path.basename(real).startsWith('desk-launch-'));fs.rmSync(real,{recursive:true,force:true});}};
}
function ps(args){if(args[0]==='-Command')args=['-Command','[Console]::OutputEncoding = New-Object Text.UTF8Encoding($false); '+args[1]];return spawnSync('powershell.exe',['-NoProfile','-ExecutionPolicy','Bypass',...args],{encoding:'utf8',windowsHide:true,timeout:20000,env:{...process.env,CODEX_DESK_STATE:''}});}
function setup(f,mode,lang='en'){return ps(['-File',path.join(f.root,'setup.ps1'),'-Mode',mode,'-Language',lang,'-DesktopFolder',f.desktop,'-StartupFolder',f.startup,'-NoStart']);}

test('portable launchers contain no installation-specific path',()=>{
  for(const action of ['start','stop']){const s=fs.readFileSync(path.resolve(__dirname,'..',action+'.cmd'),'utf8');assert.ok(s.includes(`%~dp0${action}.ps1`));assert.equal(/C:\\Users\\/i.test(s),false);}
});
test('the installer upgrades its old start.cmd shortcut without switching on the follower',{skip:!windows},()=>{
  const f=fixture();try{
    fs.mkdirSync(f.desktop);
    const link=quote(path.join(f.desktop,'Codex Usage Desk - Start.lnk'));
    const create=ps(['-Command',`$s=New-Object -ComObject WScript.Shell;$l=$s.CreateShortcut(${link});$l.TargetPath=${quote(path.join(f.root,'start.cmd'))};$l.WorkingDirectory=${quote(f.root)};$l.Save()`]);
    assert.equal(create.status,0,create.stderr);
    const result=setup(f,'shortcuts');assert.equal(result.status,0,result.stderr);
    const read=ps(['-Command',`$s=New-Object -ComObject WScript.Shell;$l=$s.CreateShortcut(${link});$l.TargetPath`]);
    assert.equal(read.stdout.trim(),path.join(f.root,'codex-usage-desk.exe'));
    const switched=setup(f,'shortcuts','zh');assert.equal(switched.status,0,switched.stderr);
    assert.deepEqual(fs.readdirSync(f.desktop),['Codex Usage Desk - Start.lnk']);
    assert.equal(fs.existsSync(f.startup),false);
  }finally{f.close();}
});
test('setup creates one opt-in shortcut, persists the selected mode and removes only its own startup entry',{skip:!windows},()=>{
  const f=fixture();try {
    let result=setup(f,'shortcuts');assert.equal(result.status,0,result.stderr);
    assert.equal(fs.readdirSync(f.desktop).length,1);assert.equal(fs.existsSync(f.startup),false);
    let config=JSON.parse(fs.readFileSync(path.join(f.root,'.state/launch.json'),'utf8'));assert.equal(config.mode,'shortcuts');
    const inspect=ps(['-Command',`$s=New-Object -ComObject WScript.Shell; $l=$s.CreateShortcut(${quote(path.join(f.desktop,'Codex Usage Desk - Start.lnk'))}); @{target=$l.TargetPath;icon=$l.IconLocation}|ConvertTo-Json -Compress`]);
    const link=JSON.parse(inspect.stdout);assert.equal(link.target,path.join(f.root,'codex-usage-desk.exe'));assert.ok(link.icon.endsWith('logo-start-black.ico,0'));
    result=setup(f,'codex');assert.equal(result.status,0,result.stderr);const entry=fs.readdirSync(f.startup)[0];assert.ok(entry.endsWith('.lnk'));
    const conflict=path.join(f.desktop,'Codex Usage Desk - Start.lnk');
    const replace=ps(['-Command',`$s=New-Object -ComObject WScript.Shell; $l=$s.CreateShortcut(${quote(conflict)});$l.TargetPath="$env:WINDIR\\notepad.exe";$l.Save()`]);assert.equal(replace.status,0,replace.stderr);
    const bytes=fs.readFileSync(conflict);result=setup(f,'shortcuts');assert.notEqual(result.status,0);assert.deepEqual(fs.readFileSync(conflict),bytes);assert.ok(fs.existsSync(path.join(f.startup,entry)));
    assert.equal(JSON.parse(fs.readFileSync(path.join(f.root,'.state/launch.json'),'utf8')).mode,'codex');
    result=setup(f,'manual');assert.equal(result.status,0,result.stderr);assert.deepEqual(fs.readdirSync(f.startup),[]);assert.equal(fs.readdirSync(f.desktop).length,1);
  }finally{f.close();}
});
test('desktop detection rejects Codex app-server helpers and the legacy ChatGPT app',{skip:!windows},()=>{
  const f=fixture();try {
    const command=`. ${quote(path.join(f.root,'scripts/windows-launch.ps1'))}; @((Test-DeskCodexDesktopPath 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_1_x64__id\\app\\ChatGPT.exe'),(Test-DeskCodexDesktopPath 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_1_x64__id\\app\\resources\\codex.exe'),(Test-DeskCodexDesktopPath 'C:\\Program Files\\WindowsApps\\OpenAI.ChatGPT-Desktop_1\\app\\ChatGPT.exe'))|ConvertTo-Json -Compress`;
    const r=ps(['-Command',command]);assert.equal(r.status,0,r.stderr);assert.deepEqual(JSON.parse(r.stdout),[true,false,false]);
  }finally{f.close();}
});
test('the follower starts once per desktop launch and exits when disabled, without installing anything globally',{skip:!windows},async()=>{
  const f=fixture();let child;try {
    fs.mkdirSync(path.join(f.root,'.state'),{recursive:true});const exe=ps(['-Command','(Get-Command powershell.exe).Source']).stdout.trim();
    const config=path.join(f.root,'.state/launch.json');fs.writeFileSync(config,JSON.stringify({mode:'codex',codexPath:exe}));
    const marker=path.join(f.root,'.state/started');fs.writeFileSync(path.join(f.root,'start.ps1'),"[IO.File]::AppendAllText((Join-Path $PSScriptRoot '.state/started'), 'start'+[Environment]::NewLine)\n");
    child=spawn('powershell.exe',['-NoProfile','-ExecutionPolicy','Bypass','-File',path.join(f.root,'watch-codex.ps1')],{windowsHide:true,stdio:'ignore'});
    for(let i=0;i<50&&!fs.existsSync(marker);i++)await new Promise(r=>setTimeout(r,100));assert.ok(fs.existsSync(marker));
    const second=ps(['-File',path.join(f.root,'watch-codex.ps1'),'-Once']);assert.equal(second.status,0,second.stderr);
    assert.equal(fs.readFileSync(marker,'utf8').trim().split(/\r?\n/).length,1);
    fs.writeFileSync(config,JSON.stringify({mode:'manual'}));
    await Promise.race([once(child,'exit'),new Promise((_,reject)=>setTimeout(()=>reject(Error('Follower did not stop')),8000).unref())]);
    assert.equal(fs.existsSync(f.startup),false);child=null;
  }finally{if(child){child.kill();await once(child,'close');}f.close();}
});
