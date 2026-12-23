'use strict';
const fs=require('node:fs');const path=require('node:path');
const ROOT_FILES=['.gitignore','LICENSE','README.md','README.zh-CN.md','CHANGELOG.md','package.json','package-lock.json','Cargo.toml','Cargo.lock','build.rs','start.cmd','start.ps1','stop.cmd','stop.ps1','setup.cmd','setup.ps1','watch-codex.ps1'];
const DIRECTORIES=['src','public','scripts','test','tests'];
const forbidden=/(^|\/)(?:\.git|\.state|node_modules|dist|artifacts|auth\.json|profile\.json|config\.toml|\.env(?:\..*)?)(?:\/|$)|\.(?:sqlite(?:-wal|-shm)?|db|log|lnk|pem|key)$/i;
const textFile=/\.(?:js|rs|toml|lock|json|md|ps1|cmd|css|html|svg|txt)$/i;
function releaseFiles(root){
  const files=[];
  function add(relative){
    const full=path.join(root,relative),stat=fs.lstatSync(full);
    if(stat.isSymbolicLink())throw Error(`Release source contains a symbolic link: ${relative}`);
    const normalized=relative.split(path.sep).join('/');
    if(forbidden.test(normalized))throw Error(`Private/local file blocked from release: ${normalized}`);
    if(stat.isDirectory()){for(const name of fs.readdirSync(full).sort())add(path.join(relative,name));}
    else if(stat.isFile())files.push(normalized);
  }
  for(const file of ROOT_FILES)if(fs.existsSync(path.join(root,file)))add(file);
  for(const dir of DIRECTORIES)if(fs.existsSync(path.join(root,dir)))add(dir);
  return files.sort();
}
function auditRelease(root,files){
  for(const file of files){
    if(forbidden.test(file))throw Error(`Private/local file blocked from release: ${file}`);
    if(!textFile.test(file))continue;
    const body=fs.readFileSync(path.join(root,file),'utf8');
    if(/\b(?:gh[pousr]_[A-Za-z0-9]{25,}|github_pat_[A-Za-z0-9_]{25,}|sk-proj-[A-Za-z0-9_-]{25,})\b/.test(body)||/-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/.test(body))throw Error(`Potential credential in release source: ${file}`);
    if(/\b[A-Z]:[\\/]+Users[\\/]+[^\\/\r\n"<>|]+[\\/]+/i.test(body))throw Error(`Developer-specific absolute path in release source: ${file}`);
  }
  return {files:files.length};
}
module.exports={releaseFiles,auditRelease};
