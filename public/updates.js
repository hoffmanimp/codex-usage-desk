'use strict';
const DeskUpdates = (() => {
  const I18n=typeof DeskI18n==='undefined'?require('./i18n'):DeskI18n;
  function localizedNotes(body,language) {
    const parts=body.replace(/\r\n/g,'\n').trim().split(/(?=^## )/m);
    const chinese=s=>/\p{Script=Han}/u.test(s.split('\n',1)[0]);
    const bilingual=parts.length===2 && !chinese(parts[0]) && chinese(parts[1]);
    const text=bilingual?parts[language==='zh'?1:0]:body;
    return text.replace(/^#{1,6} +/gm,'').replace(/\*\*|`/g,'').trim();
  }
  function message(result) {
    if(result?.error==='rate_limited')return I18n.t('GitHub 暂时限制了查询，请稍后重试。');
    if(result?.error==='invalid_release')return I18n.t('无法确认正式版信息，请查看发布页。');
    if(!result?.latest || !result?.current)return I18n.t('无法连接 GitHub，请检查网络或稍后重试。');
    if(result.available)return I18n.tpl`发现新版本 v${result.latest}`;
    if(result.current===result.latest)return I18n.t('已是最新正式版');
    return I18n.t('本机版本高于当前正式版');
  }
  function init(readData) {
    const $=id=>document.getElementById(id);
    const dialog=$('updateDialog'),open=$('checkUpdate'),retry=$('retryUpdate');
    const status=$('updateStatus'),notes=$('releaseNotes'),link=$('releaseLink');
    let request=null;
    document.addEventListener('desk:ready',()=>{
      $('appVersion').textContent='v'+readData().version;
      open.disabled=false;
    },{once:true});
    function versions(current,latest) {
      $('installedVersion').textContent=I18n.tpl`当前版本 v${current}`;
      $('publishedVersion').textContent=latest?I18n.tpl`最新正式版 v${latest}`:'';
    }
    async function check(){
      if(request)return;
      const {version,nonce}=readData();
      const controller=request=new AbortController();
      status.textContent=I18n.t('正在检查更新…');
      versions(version);
      notes.hidden=true;
      notes.textContent='';
      link.hidden=true;
      retry.disabled=true;
      dialog.setAttribute('aria-busy','true');
      let result;
      try {
        const response=await fetch('/api/update/check',{method:'POST',headers:{'X-Desk-Token':nonce},
          signal:AbortSignal.any([controller.signal,AbortSignal.timeout(13000)])});
        const value=await response.json();
        result=response.ok?value:{error:value.error};
      }catch{result={error:'unavailable'};}
      if(request!==controller)return;
      request=null;
      dialog.setAttribute('aria-busy','false');
      retry.disabled=false;
      versions(version,result.latest);
      status.textContent=message(result);
      link.textContent=result.available?I18n.t('前往 GitHub 下载 ↗'):I18n.t('查看发布页 ↗');
      link.hidden=false;
      // GitHub release notes are untrusted text. Never interpret HTML or follow embedded URLs.
      if(result.notes) {
        notes.textContent=localizedNotes(result.notes,I18n.lang);
        $('updateDialog').querySelector('.dialog-content').scrollTop=0;
        notes.hidden=false;
      }
    }
    open.addEventListener('click',()=>{
      $('activityButton').focus({preventScroll:true});
      dialog.showModal();
      check();
    });
    retry.addEventListener('click',check);
    $('closeUpdateDialog').addEventListener('click',()=>dialog.close());
    dialog.addEventListener('close',()=>{
      request?.abort();
      request=null;
    });
  }
  return {init,message,localizedNotes};
})();
if(typeof module==='object'&&module.exports)module.exports=DeskUpdates;
