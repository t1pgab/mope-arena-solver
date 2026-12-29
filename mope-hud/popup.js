(async () => {
  'use strict';

  const hud = globalThis.MopeHud;
  const boxes = document.querySelectorAll('input[data-key]');
  const statusEl = document.getElementById('status');
  const hotReloadBtn = document.getElementById('hotReload');
  const action = document.getElementById('action');
  const mode = document.getElementById('mode');

  function syncDeps(cfg) {
    const masterOn = cfg.masterEnabled !== false;
    for (const row of document.querySelectorAll('[data-dep="master"]')) {
      row.classList.toggle('locked', !masterOn);
      const tag = row.querySelector('.lock-tag');
      if (tag) tag.hidden = masterOn;
      const ctrl = row.querySelector('input, select');
      if (ctrl) ctrl.disabled = !masterOn;
    }
  }

  let cfg = await hud.load();
  for (const [value, text] of Object.entries(hud.MODES)) mode.add(new Option(text, value));
  mode.value = cfg.botMode;

  for (const box of boxes) {
    box.checked = Boolean(cfg[box.dataset.key]);
    box.addEventListener('change', async () => {
      cfg = { ...(await hud.load()), [box.dataset.key]: box.checked };
      await hud.save(cfg);
      syncDeps(cfg);
    });
  }

  mode.addEventListener('change', async () => {
    cfg = { ...(await hud.load()), botMode: mode.value };
    await hud.save(cfg);
    syncDeps(cfg);
  });
  syncDeps(cfg);

  function offer(text, label, onClick) {
    statusEl.textContent = text;
    action.textContent = label;
    action.hidden = false;
    action.addEventListener('click', async () => {
      await onClick();
      window.close();
    });
  }

  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const isMopeTab = /^https?:\/\/([^/]+\.)?mope\.io(:\d+)?\//.test(tab?.url || '');
  if (isMopeTab && hotReloadBtn) {
    hotReloadBtn.hidden = false;
    hotReloadBtn.addEventListener('click', async () => {
      statusEl.textContent = 'Перезагружаю Aurora HUD без F5…';
      const res = await chrome.runtime.sendMessage({ type: 'mope:hot-reload', tabId: tab.id }).catch(() => null);
      if (res?.ok) window.close();
      else offer('Не удалось выполнить Hot Reload.', 'Обновить вкладку', () => chrome.tabs.reload(tab.id));
    });
  }
  try {
    await chrome.tabs.sendMessage(tab.id, 'mope-hud:ping');
    statusEl.textContent = 'Активен на этой вкладке';
    statusEl.className = 'ok';
  } catch {
    if (isMopeTab) {
      offer('Вкладка открыта до установки. Нажми Hot Reload.', 'Hot Reload вкладки', () => chrome.runtime.sendMessage({ type: 'mope:hot-reload', tabId: tab.id }));
    } else {
      offer('Открой mope.io или локальный клиент.', 'Открыть mope.io', () => chrome.tabs.create({ url: 'https://mope.io/' }));
    }
  }
})();
