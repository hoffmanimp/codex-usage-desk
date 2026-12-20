'use strict';

(() => {
  const nav = document.querySelector('.topbar nav');
  const main = document.querySelector('main');
  if (!nav || !main) return;
  const toggle = document.getElementById('activityButton');
  const menu = document.getElementById('activityMenu');
  function expanded(open) {
    menu.hidden = !open;
    toggle.setAttribute('aria-expanded', String(open));
  }
  toggle.addEventListener('click', () => expanded(menu.hidden));
  document.addEventListener('click', e => {
    if (!menu.hidden && !e.target.closest('.activity')) expanded(false);
  });
  document.addEventListener('focusin', e => {
    if (!menu.hidden && !e.target.closest('.activity')) expanded(false);
  });
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape' && !menu.hidden) {
      expanded(false);
      toggle.focus();
    }
  });
  const sections = [...nav.querySelectorAll('a[href^="#"]')].map(link => ({
    link, target: document.getElementById(link.hash.slice(1)), top: 0, navLeft: 0, navWidth: 0,
  })).filter(section => section.target);
  if (!sections.length) return;

  const indicator = document.createElement('span');
  indicator.className = 'nav-indicator';
  indicator.setAttribute('aria-hidden', 'true');
  nav.append(indicator);
  let frame = 0, layoutDirty = true, active = -1, viewportHeight = 0, maxScroll = 0;

  // Layout offsets ignore the temporary entrance transform. #overview is the
  // whole main element, so compare section starts rather than intersection ratios.
  function documentTop(element) {
    let top = 0;
    for (let node = element; node; node = node.offsetParent) top += node.offsetTop;
    return top;
  }

  function update() {
    frame = 0;
    const measured = layoutDirty;
    if (measured) {
      viewportHeight = document.documentElement.clientHeight;
      maxScroll = Math.max(0, document.documentElement.scrollHeight - viewportHeight);
      for (const section of sections) {
        section.top = documentTop(section.target);
        section.navLeft = section.link.offsetLeft;
        section.navWidth = section.link.offsetWidth;
      }
      layoutDirty = false;
    }

    const y = Math.max(0, window.scrollY);
    const readingLine = y + Math.max(120, Math.min(184, viewportHeight * .25));
    let current = 0;
    if (y > 2) {
      for (let i = 1; i < sections.length; i++) {
        if (sections[i].top <= readingLine) current = i;
      }
      // A short final section may never reach the reading line.
      if (maxScroll > 0 && y >= maxScroll - 2) current = sections.length - 1;
    }
    if (current !== active) {
      sections.forEach(({link}, i) => {
        link.classList.toggle('active', i === current);
        if (i === current) link.setAttribute('aria-current', 'location');
        else link.removeAttribute('aria-current');
      });
    }
    if (current !== active || measured) {
      indicator.style.width = `${sections[current].navWidth}px`;
      indicator.style.transform = `translateX(${sections[current].navLeft}px)`;
      nav.classList.add('has-scroll-indicator');
    }
    active = current;
  }

  function schedule() {
    if (!frame) frame = requestAnimationFrame(update);
  }
  function invalidateLayout() {
    layoutDirty = true;
    schedule();
  }
  // No wheel/touch interception or continuous animation loop. Native anchors
  // keep keyboard navigation, URL history and reduced-motion behavior intact.
  window.addEventListener('scroll', schedule, {passive: true});
  window.addEventListener('resize', invalidateLayout);
  window.addEventListener('load', invalidateLayout);
  window.addEventListener('pageshow', invalidateLayout);
  window.addEventListener('hashchange', schedule);
  if ('ResizeObserver' in window) {
    const layoutObserver = new ResizeObserver(invalidateLayout);
    [main, nav, ...document.querySelector('.workspace').children, ...main.children].forEach(element => layoutObserver.observe(element));
  }
  document.fonts?.ready.then(invalidateLayout);
  schedule();

  // The first response can expand the model list above a deep link. Restore
  // that initial destination once, unless the user has already taken control.
  const initialHash = window.location.hash;
  const initialSection = sections.find(({link}) => link.hash === initialHash);
  if (initialSection) {
    let cancelled = false;
    const inputEvents = ['pointerdown', 'touchstart', 'wheel', 'keydown'];
    function stopTrackingInput() {
      inputEvents.forEach(type => window.removeEventListener(type, cancelInitialAnchor));
    }
    function cancelInitialAnchor() {
      cancelled = true;
      stopTrackingInput();
    }
    inputEvents.forEach(type => window.addEventListener(type, cancelInitialAnchor, {passive: true, once: true}));
    document.addEventListener('desk:ready', () => {
      stopTrackingInput();
      if (!cancelled && window.location.hash === initialHash) {
        initialSection.target.scrollIntoView({behavior: 'instant', block: 'start'});
        invalidateLayout();
        configureReveals();
      }
    }, {once: true});
  }

  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
  const cards = [...main.querySelectorAll('.metric-card, .panel')];
  const revealed = new WeakSet();
  let revealObserver;

  function configureReveals() {
    revealObserver?.disconnect();
    cards.forEach(card => card.classList.remove('section-enter'));
    if (reducedMotion.matches || !('IntersectionObserver' in window)) return;

    revealObserver = new IntersectionObserver(entries => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        revealed.add(entry.target);
        revealObserver.unobserve(entry.target);
        // Base styles always show content; an observer failure cannot hide data.
        entry.target.classList.add('section-enter');
      }
    }, {rootMargin: '0px 0px -24px 0px', threshold: 0});

    for (const card of cards) {
      if (revealed.has(card)) continue;
      const box = card.getBoundingClientRect();
      // Leave the initial viewport (including restored/deep-linked views) still.
      if (box.top < window.innerHeight && box.bottom > 0) revealed.add(card);
      else revealObserver.observe(card);
    }
  }
  main.addEventListener('animationend', event => {
    if (event.animationName === 'section-enter') event.target.classList.remove('section-enter');
  });
  reducedMotion.addEventListener('change', configureReveals);
  if (document.readyState === 'complete') configureReveals();
  else window.addEventListener('load', configureReveals, {once: true});
})();
