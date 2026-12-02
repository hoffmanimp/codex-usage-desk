'use strict';
(() => {

  const dialog = document.getElementById('meaningDialog');
  if (!dialog) return;
  let opener;
  document.addEventListener('click', event => {
    const button = event.target.closest('[data-meaning]');
    if (!button) return;
    opener = button;
    const topic = button.dataset.meaning;
    const content = document.getElementById(`meaning-${topic}`);
    if (!content) return;
    for (const section of dialog.querySelectorAll('[data-meaning-topic]')) section.hidden = section !== content;
    document.getElementById('meaningTitle').textContent = content.dataset.title;
    dialog.showModal();
  });
  document.getElementById('closeMeaning').addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => opener?.focus({preventScroll: true}));
})();
