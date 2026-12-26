'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const {execFileSync} = require('node:child_process');
const {releaseFiles, auditRelease} = require('./release-files');
const pkg = require('../package.json');
const root = path.resolve(__dirname, '..');
const exe = 'codex-usage-desk.exe';
const helper = 'node_modules/@ccusage/ccusage-win32-x64/bin/ccusage.exe';
const ccusageHash = 'b39b944b9d5b7c7a4c1f4b6fc08577572d107e2373db89a087d2f331944bc4f8';
const target = 'x86_64-pc-windows-msvc';
const sha256 = b => crypto.createHash('sha256').update(b).digest('hex');
const run = (bin, args, options={}) => execFileSync(bin, args, {
  cwd:root, windowsHide:true, encoding:'utf8', maxBuffer:32*1024*1024, ...options
});
const read = file => fs.readFileSync(path.join(root,file));

if (process.platform!=='win32' || process.arch!=='x64') throw Error('This package targets Windows x64.');
if (!/^\d+\.\d+\.\d+$/.test(pkg.version)) throw Error('Invalid release version');
if (sha256(read(helper))!==ccusageHash) throw Error('Unexpected ccusage binary. Check the lockfile and npm ci.');
if (run(path.resolve(root,helper),['--version']).trim()!=='ccusage '+pkg.dependencies.ccusage) throw Error('Mismatched ccusage offline catalog.');
if (!run('rustc',['-vV']).includes('host: '+target)) throw Error('Use the Windows x64 MSVC toolchain.');
auditRelease(root,releaseFiles(root));

function build() {
  const home = os.homedir();
  const prefixes = [home,home.replaceAll('\\','/')];
  if (!root.toLowerCase().startsWith(home.toLowerCase()+path.sep)) prefixes.unshift(root);
  const flags = prefixes.map(p=>'--remap-path-prefix='+p+'=/build').join('\x1f');
  const env = {...process.env, CARGO_ENCODED_RUSTFLAGS:flags, CARGO_TARGET_DIR:path.join(root,'target')};
  run('cargo',['build','--release','--locked'],{env,stdio:'inherit'});
  const binary = path.join(root,'target','release',exe);
  if (run(binary,['--version']).trim()!=='Codex Usage Desk '+pkg.version) throw Error('Cargo and package versions differ');
  const data = fs.readFileSync(binary);
  for (const prefix of [...prefixes,root,'\\Users\\','/Users/']) {
    for (const encoding of ['utf8','utf16le']) {
      if (data.includes(Buffer.from(prefix,encoding))) throw Error('Private build path in dashboard executable');
    }
  }
  return data;
}

// Keep the original copyright and license notices with the executable.
function notices() {
  const metadata = JSON.parse(run('cargo',['metadata','--locked','--offline','--filter-platform',target,'--format-version','1']));
  const sections = ['Rust dependencies for '+target+'. See bin/ccusage-LICENSE.txt for the standalone ccusage utility.'];
  const bindings = new Set(['webview2-com@0.39.1','webview2-com-macros@0.8.1','webview2-com-sys@0.39.1']);
  for (const p of metadata.packages.filter(p=>p.source)) {
    const base = path.dirname(p.manifest_path);
    // These crates omit the shared workspace license. Both upstream revisions
    // point to the same wravery/webview2-rs LICENSE blob (de9a7e660e17).
    if (bindings.has(p.name+'@'+p.version)) {
      sections.push('==== '+p.name+' '+p.version+' (MIT, see webview2-rs below)');
      if (p.name==='webview2-com-sys') {
        const loader=fs.readFileSync(path.join(base,'x64','WebView2LoaderStatic.lib'));
        if(sha256(loader)!=='89c6b872783b8f6c3cedbff618adb42082d455c615453ae10cfc753f1e8f25d8') throw Error('Check the WebView2 SDK notices against the updated loader.');
      }
      continue;
    }
    // Both crates use the workspace license at leexgone/uiautomation-rs 56173c2ef461.
    if (['uiautomation@0.25.3','uiautomation_derive@0.7.11'].includes(p.name+'@'+p.version)) {
      sections.push('==== '+p.name+' '+p.version+' (Apache-2.0, see uiautomation-rs below)');
      continue;
    }
    const files = fs.readdirSync(base,{withFileTypes:true})
      .filter(f=>f.isFile() && /^(LICEN[CS]E|COPYING|NOTICE)/i.test(f.name)).map(f=>f.name).sort();
    if (!files.length) throw Error('Missing license for '+p.name);
    sections.push('==== '+p.name+' '+p.version+' ('+p.license+') ====');
    for (const file of files) sections.push(fs.readFileSync(path.join(base,file),'utf8').trim());
  }
  sections.push('==== uiautomation-rs',read('scripts/licenses/uiautomation-LICENSE.txt').toString(),
    '==== webview2-rs',read('scripts/licenses/webview2-rs-LICENSE.txt').toString(),
    '==== Microsoft.Web.WebView2 1.0.3800.47 (WebView2LoaderStatic)',
    read('scripts/licenses/webview2-sdk-LICENSE.txt').toString(),read('scripts/licenses/webview2-sdk-NOTICE.txt').toString());
  return Buffer.from(sections.join('\n\n')+'\n');
}

const archiveName = pkg.name+'-'+pkg.version+'-windows-x64';
const files = new Map([
  [exe,build()], ['bin/ccusage.exe',read(helper)], ['bin/ccusage-LICENSE.txt',read('node_modules/ccusage/LICENSE')],
  ['THIRD_PARTY_NOTICES.txt',notices()]
]);
for (const file of [
  'README.md','README.zh-CN.md','CHANGELOG.md','LICENSE',
  'setup.cmd','setup.ps1','start.cmd','start.ps1','stop.cmd','stop.ps1',
  'watch-codex.ps1','scripts/windows-launch.ps1','public/assets/README.md',
  'public/logo-start-black.ico','public/logo-stop-red.ico'
]) files.set(file,read(file));

const output = path.join(root,'dist');
fs.mkdirSync(output,{recursive:true});
const temp = fs.mkdtempSync(path.join(os.tmpdir(),'codex-usage-package-'));
try {
  const folder = path.join(temp,archiveName);
  const manifest = {name:pkg.name,version:pkg.version,target,ccusage:pkg.dependencies.ccusage,files:[]};
  for (const [file,data] of files) {
    const dest = path.join(folder,file);
    fs.mkdirSync(path.dirname(dest),{recursive:true});
    fs.writeFileSync(dest,data);
    manifest.files.push({path:file,bytes:data.length,sha256:sha256(data)});
  }
  auditRelease(folder,Array.from(files.keys()));
  const body = JSON.stringify(manifest,null,2)+'\n';
  fs.writeFileSync(path.join(folder,'release-manifest.json'),body);
  const zip = path.join(output,archiveName+'.zip');
  run('powershell.exe',['-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',path.join(__dirname,'zip-release.ps1'),'-Source',folder,'-Output',zip]);
  const hash = sha256(fs.readFileSync(zip));
  fs.writeFileSync(zip+'.sha256',hash+'  '+path.basename(zip)+'\n');
  fs.writeFileSync(path.join(output,archiveName+'-manifest.json'),body);
  console.log(JSON.stringify({archive:path.basename(zip),files:files.size,bytes:fs.statSync(zip).size,sha256:hash}));
} finally {
  const resolved = fs.realpathSync(temp);
  const parent = fs.realpathSync(os.tmpdir());
  if (path.dirname(resolved).toLowerCase()!==parent.toLowerCase() || !path.basename(resolved).startsWith('codex-usage-package-')) {
    throw Error('Refusing cleanup outside the verified package staging directory');
  }
  fs.rmSync(resolved,{recursive:true,force:true});
}
