'use strict';
// Appearance stays in this browser. No extra polling, animation loop or network font.
(()=>{

  const root=document.documentElement;
  const read=(key,fallback)=>{try{return localStorage.getItem(key)??fallback;}catch{return fallback;}};
  const write=(key,value)=>{try{localStorage.setItem(key,value);}catch{}};
  // Set the saved palette before the header can paint.
  root.dataset.theme = read('desk.theme', 'dark') === 'light' ? 'light' : 'dark';
  const scenes=new Set(['auto','moonlit','cloudsea','none']);
  const fonts=new Set(['editorial','clean']);
  let scene=read('desk.scene','auto');if(!scenes.has(scene))scene='auto';
  let font=read('desk.font','clean');if(!fonts.has(font))font='clean';
  let strength=Number(read('desk.sceneStrength','80'));if(!Number.isFinite(strength))strength=80;
  strength=Math.max(0,Math.min(100,strength));
  root.dataset.scene=scene;root.dataset.font=font;
  root.style.setProperty('--scene-strength',String(strength/100));
  document.addEventListener('DOMContentLoaded',()=>{
    const dialog=document.getElementById('appearanceDialog');
    const slider=document.getElementById('sceneStrength');
    const value=document.getElementById('sceneStrengthValue');
    const select=document.getElementById('fontStyle');
    function reflect(){
      dialog.querySelectorAll('[data-scene-choice]').forEach(button=>{
        const active=button.dataset.sceneChoice===scene;button.setAttribute('aria-pressed',String(active));
      });
      slider.value=String(strength);slider.disabled=scene==='none';value.textContent=`${strength}%`;
      select.value=font;
    }
    document.getElementById('appearanceBtn').addEventListener('click',()=>{reflect();dialog.showModal();});
    document.getElementById('closeAppearance').addEventListener('click',()=>dialog.close());
    document.getElementById('appearanceDone').addEventListener('click',()=>dialog.close());
    dialog.addEventListener('click',event=>{
      const button=event.target.closest('[data-scene-choice]');
      if(!button||!scenes.has(button.dataset.sceneChoice))return;
      scene=button.dataset.sceneChoice;root.dataset.scene=scene;write('desk.scene',scene);reflect();
    });
    slider.addEventListener('input',()=>{
      strength=Number(slider.value);root.style.setProperty('--scene-strength',String(strength/100));
      write('desk.sceneStrength',String(strength));value.textContent=`${strength}%`;
    });
    select.addEventListener('change',()=>{font=fonts.has(select.value)?select.value:'clean';root.dataset.font=font;write('desk.font',font);});
    document.getElementById('appearanceReset').addEventListener('click',()=>{
      scene='auto';font='clean';strength=80;root.dataset.scene=scene;root.dataset.font=font;
      root.style.setProperty('--scene-strength','.8');write('desk.scene',scene);write('desk.font',font);write('desk.sceneStrength','80');reflect();
    });
    reflect();
  });
})();

document.addEventListener('DOMContentLoaded', () => {
  const I18n = DeskI18n;
  const themeButton = document.getElementById('themeBtn');
  const motion = matchMedia('(prefers-reduced-motion: reduce)');
  const slots = ['moonlit', 'cloudsea'];
  const urls = new Map();
  const root = document.documentElement;
  const dialog = document.getElementById('appearanceDialog');
  const reset = document.getElementById('appearanceReset');
  const status = document.getElementById('imageStatus');
  let busy = true;
  const images = new Map();
  const loadFailure = I18n.t('背景未能载入，请重新选择图片或重试。');
  let displayedUrl = null;
  let selection = 0;
  let reveal;
  let requested = root.dataset.theme;

  function reflectTheme() {
    const day = requested === 'light';
    themeButton.setAttribute('aria-checked', String(day));
    themeButton.title = day ? I18n.t('切换到深色模式') : I18n.t('切换到浅色模式');
  }

  function changeTheme() {
    themeButton.classList.add('interactive');
    requested = requested === 'light' ? 'dark' : 'light';
    reflectTheme();
    try { localStorage.setItem('desk.theme', requested); } catch { /* Session only. */ }

    // A skipped transition can still invoke its callback. Always use the last
    // requested theme so back-to-back taps cannot restore a stale selection.
    reveal?.skipTransition();
    const apply = () => {
      if (root.dataset.theme !== requested) root.dataset.theme = requested;
    };
    if (motion.matches || !document.startViewTransition || !CSS.registerProperty) {
      apply();
      return;
    }
    const box = themeButton.getBoundingClientRect();
    const x = box.left + box.width / 2, y = box.top + box.height / 2;
    const distance = Math.hypot(Math.max(x, innerWidth-x), Math.max(y, innerHeight-y));
    root.style.setProperty('--reveal-center', `${x}px ${y}px`);
    root.style.setProperty('--reveal-end', `${Math.ceil(distance / .88)}px`);
    const current = document.startViewTransition(apply);
    reveal = current;
    current.ready.catch(() => {}); // Skipping a reveal is normal during rapid input.
    current.finished.then(() => {
      if (reveal === current) reveal = null;
    });
  }
  reflectTheme();
  themeButton.addEventListener('click', changeTheme);
  motion.addEventListener('change', () => { if (motion.matches) reveal?.skipTransition(); });

  function cssImage(property) {
    const value = getComputedStyle(root).getPropertyValue(property).trim();
    return value.match(/^url\(["']?([^"']+)["']?\)$/)?.[1] || null;
  }

  function loadImage(url) {
    if (!images.has(url)) {
      const image = new Image();
      image.src = url;
      const ready = image.decode().then(() => image).catch(error => {
        images.delete(url);
        throw error;
      });
      images.set(url, ready);
    }
    return images.get(url);
  }

  function releaseImage(url) {
    if (!url || !url.startsWith('blob:') || url === displayedUrl || [...urls.values()].includes(url)) return;
    images.delete(url);
    URL.revokeObjectURL(url);
  }

  // CSS chooses the requested slot. Keep painting the previous, decoded image
  // while the next one loads. A late load must never override a newer choice.
  async function syncScene() {
    const current = ++selection;
    const url = cssImage('--scene-image');
    if (status.textContent === loadFailure) status.textContent = '';
    if (url === displayedUrl) return;
    if (url) {
      try {
        await loadImage(url);
      } catch {
        if (current !== selection) return;
        try {
          await loadImage(url);
        } catch {
          if (current === selection) status.textContent = loadFailure;
          return;
        }
      }
    }
    if (current !== selection) return;
    const previous = displayedUrl;
    displayedUrl = url;
    root.style.setProperty('--display-image', url ? 'url("' + url + '")' : 'none');
    releaseImage(previous);
  }

  new MutationObserver(syncScene).observe(root, { attributes: true, attributeFilter: ['data-theme', 'data-scene'] });
  syncScene();

  async function imageTransaction(mode, action) {
    const db = await new Promise((resolve, reject) => {
      const open = indexedDB.open('codex-usage-desk-appearance', 1);
      open.onupgradeneeded = () => open.result.createObjectStore('images', { keyPath: 'slot' });
      open.onsuccess = () => resolve(open.result);
      open.onerror = () => reject(open.error);
    });
    try {
      return await new Promise((resolve, reject) => {
        const tx = db.transaction('images', mode);
        const request = action(tx.objectStore('images'));
        tx.oncomplete = () => resolve(request.result);
        tx.onabort = () => reject(tx.error);
      });
    } finally {
      db.close();
    }
  }

  function showImage(slot, blob) {
    const old = urls.get(slot);
    const prefix = '--' + slot;
    if (blob) {
      const url = URL.createObjectURL(blob);
      urls.set(slot, url);
      root.style.setProperty(prefix + '-image', 'url("' + url + '")');
      root.style.setProperty(prefix + '-align', '50%');
      root.style.setProperty(prefix + '-focus', '50%');
    } else {
      urls.delete(slot);
      for (const suffix of ['-image', '-align', '-focus']) root.style.removeProperty(prefix + suffix);
    }
    syncScene();
    releaseImage(old);
  }

  function setBusy(value) {
    busy = value;
    reset.disabled = value;
    for (const button of dialog.querySelectorAll('[data-image-pick]')) button.disabled = value;
    for (const button of dialog.querySelectorAll('[data-image-restore]')) {
      button.disabled = value || !urls.has(button.dataset.imageRestore);
    }
  }

  async function readImage(file) {
    if (file.size > 25 * 1024 * 1024) throw new Error(I18n.t('请选择不超过 25 MB 的图片。'));
    const header = new Uint8Array(await file.slice(0, 12).arrayBuffer());
    const startsWith = magic => magic.every((byte, i) => header[i] === byte);
    let type;
    if (startsWith([137, 80, 78, 71, 13, 10, 26, 10])) type = 'image/png';
    if (startsWith([255, 216, 255])) type = 'image/jpeg';
    if (startsWith([82, 73, 70, 70]) && String.fromCharCode(...header.slice(8)) === 'WEBP') type = 'image/webp';
    const invalid = I18n.t('请选择可打开的 PNG、JPEG 或 WebP 图片。');
    if (!type) throw new Error(invalid);
    const blob = file.slice(0, file.size, type);
    const url = URL.createObjectURL(blob);
    try {
      const preview = new Image();
      preview.src = url;
      await preview.decode();
      return blob;
    } catch {
      throw new Error(invalid);
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  async function changeImage(slot, file) {
    if (busy) return;
    setBusy(true);
    status.textContent = '';
    try {
      let blob;
      if (file) {
        try {
          blob = await readImage(file);
        } catch (error) {
          status.textContent = error.message;
          return;
        }
      }
      await imageTransaction('readwrite', store => {
        if (blob) return store.put({ slot, blob });
        return slot ? store.delete(slot) : store.clear();
      });
      if (slot) showImage(slot, blob);
      else for (const item of slots) showImage(item, null);
      if (!blob) status.textContent = I18n.t('已恢复内置背景。');
      else if (slot === 'moonlit') status.textContent = I18n.t('已更换深色背景。');
      else status.textContent = I18n.t('已更换浅色背景。');
    } catch {
      status.textContent = I18n.t('浏览器无法保存图片。请检查站点存储空间和权限。');
    } finally {
      setBusy(false);
    }
  }

  for (const slot of slots) {
    const input = document.getElementById('file-' + slot);
    dialog.querySelector('[data-image-pick="' + slot + '"]').addEventListener('click', () => input.click());
    dialog.querySelector('[data-image-restore="' + slot + '"]').addEventListener('click', () => changeImage(slot));
    input.addEventListener('change', () => {
      const file = input.files[0];
      input.value = '';
      if (file) changeImage(slot, file);
    });
  }
  reset.addEventListener('click', () => { if (urls.size) changeImage(null); });
  setBusy(true);
  imageTransaction('readonly', store => store.getAll())
    .then(records => {
      for (const { slot, blob } of records) {
        if (slots.includes(slot) && blob instanceof Blob) showImage(slot, blob);
      }
    })
    .catch(() => { status.textContent = I18n.t('此浏览器无法读取已保存的背景。'); })
    .finally(() => {
      setBusy(false);
      if (root.dataset.scene === 'none') return;
      for (const slot of slots) {
        const url = cssImage('--' + slot + '-image');
        if (url) loadImage(url).catch(() => {});
      }
    });
});
