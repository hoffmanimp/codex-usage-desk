'use strict';
const fs=require('node:fs');const os=require('node:os');const path=require('node:path');const crypto=require('node:crypto');const{execFileSync}=require('node:child_process');
const{releaseFiles,auditRelease}=require('./release-files');
const root=path.resolve(__dirname,'..'),pkg=require('../package.json');
if(!/^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/.test(pkg.version))throw Error('Invalid release version');
if(process.platform!=='win32')throw Error('The ZIP packager currently requires Windows PowerShell. Source checkout and npm start work on other platforms.');
const files=releaseFiles(root);auditRelease(root,files);
const name=`codex-usage-desk-${pkg.version}`,output=path.join(root,'dist');fs.mkdirSync(output,{recursive:true});
const temp=fs.mkdtempSync(path.join(os.tmpdir(),'codex-usage-package-'));
try{
  const folder=path.join(temp,name);fs.mkdirSync(folder);
  const manifest={name:pkg.name,version:pkg.version,files:[]};
  for(const file of files){const target=path.join(folder,file);fs.mkdirSync(path.dirname(target),{recursive:true});fs.copyFileSync(path.join(root,file),target);const bytes=fs.readFileSync(target);manifest.files.push({path:file,bytes:bytes.length,sha256:crypto.createHash('sha256').update(bytes).digest('hex')});}
  fs.writeFileSync(path.join(folder,'release-manifest.json'),JSON.stringify(manifest,null,2)+'\n');
  const zip=path.join(output,name+'.zip');
  execFileSync('powershell.exe',['-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',path.join(__dirname,'zip-release.ps1'),'-Source',folder,'-Output',zip],{windowsHide:true,stdio:'pipe'});
  const hash=crypto.createHash('sha256').update(fs.readFileSync(zip)).digest('hex');
  fs.writeFileSync(zip+'.sha256',`${hash}  ${path.basename(zip)}\n`);
  fs.writeFileSync(path.join(output,name+'-manifest.json'),JSON.stringify(manifest,null,2)+'\n');
  console.log(JSON.stringify({archive:zip,files:files.length,bytes:fs.statSync(zip).size,sha256:hash}));
}finally{
  const resolved=fs.realpathSync(temp),parent=fs.realpathSync(os.tmpdir());
  if(path.dirname(resolved).toLowerCase()!==parent.toLowerCase()||!path.basename(resolved).startsWith('codex-usage-package-'))throw Error('Refusing cleanup outside the verified package staging directory');
  fs.rmSync(resolved,{recursive:true,force:true});
}
