'use strict';
const DeskI18n = (() => {
  const english = typeof DeskEnglish === 'undefined' ? require('./locales/en') : DeskEnglish;
  function create(language) {
    const lang = language === 'en' ? 'en' : 'zh';
    const keys = Object.keys(english).filter(k => /[\u3400-\u9fff]/.test(k) && !k.includes('{')).sort((a,b) => b.length-a.length);
    const escaped = keys.map(k => k.replace(/[.*+?^${}()|[\]\\]/g,'\\$&'));
    const pattern = new RegExp(escaped.join('|'),'g');
    const t = value => {
      const text = String(value ?? '');
      if (lang === 'zh') return text;
      if (Object.hasOwn(english,text)) return english[text];
      // Only authored literals and controlled status messages enter this function.
      // Template substitutions, including user session titles, are never translated.
      return text.replace(pattern, key => english[key]);
    };
    function tpl(parts,...values) {
      const key = parts.map((p,i)=>p+(i<values.length?`{${i}}`:'')).join('');
      if (lang === 'en' && Object.hasOwn(english,key)) return english[key].replace(/\{(\d+)\}/g,(_,i)=>String(values[Number(i)]??''));
      return parts.map((p,i)=>t(p)+(i<values.length?String(values[i]??''):'')).join('');
    }
    return {lang,locale:lang==='en'?'en-US':'zh-CN',t,tpl};
  }
  let language='zh';
  if (typeof document !== 'undefined') {
    try { language=localStorage.getItem('desk.language')||(navigator.language.toLowerCase().startsWith('zh')?'zh':'en'); } catch {}
  }
  const api=create(language);
  if (typeof document !== 'undefined') {
    document.documentElement.lang=api.locale;
    document.addEventListener('DOMContentLoaded',()=>{
      for(const node of document.querySelectorAll('[data-i18n]'))node.textContent=api.t(node.getAttribute('data-i18n'));
      for(const attribute of ['title','aria-label','placeholder','label','alt','data-title','content']) {
        for(const node of document.querySelectorAll(`[data-i18n-${attribute}]`))node.setAttribute(attribute,api.t(node.getAttribute(`data-i18n-${attribute}`)));
      }
      for(const link of document.querySelectorAll('a[href="/readme"]'))link.href=api.lang==='zh'?'/readme.zh':'/readme';
      const select=document.getElementById('languageSelect');
      if(select){select.value=api.lang;select.addEventListener('change',()=>{try{localStorage.setItem('desk.language',select.value);}catch{}location.reload();});}
    });
  }
  return {...api,create};
})();
if(typeof module==='object'&&module.exports)module.exports=DeskI18n;
