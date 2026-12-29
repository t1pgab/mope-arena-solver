'use strict';

const STEER_MIN_INTERVAL_MS = 16; // потолок 60 Гц (клиент mope.io читает курсор до 60 раз/с)
const ATTACH_RETRY_MS = 3000;
const MAX_QUEUE = 4;
const CDP_TIMEOUT_MS = 1500;
const STEER_STALL_MS = 45;     // дольше не ждём ответа на движение мыши: шлём свежую точку поверх
const STEER_MAX_OUTSTANDING = 4; // но не больше стольких неподтверждённых сразу

const KEYS = {
  Space: { key: ' ', vk: 32 },
  Enter: { key: 'Enter', vk: 13 },
  KeyW: { key: 'w', vk: 87 },
  KeyA: { key: 'a', vk: 65 },
  KeyS: { key: 's', vk: 83 },
  KeyX: { key: 'x', vk: 88 },
  KeyQ: { key: 'q', vk: 81 },
  KeyE: { key: 'e', vk: 69 },
  ...Object.fromEntries([1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => [`Digit${n}`, { key: String(n), vk: 48 + n }]))
};

const tabs = new Map();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function getTab(tabId) {
  let st = tabs.get(tabId);
  if (!st) {
    st = {
      attached: false,
      netOn: false,
      attaching: null,
      retryAt: 0,
      cancelled: false,
      epoch: 0,
      lastSteerAt: 0,
      steerInFlight: false,
      steerSeq: 0,
      steerOutstanding: 0,
      pendingSteer: null,
      pendingWaiters: [],
      steerTimer: 0,
      queue: Promise.resolve(),
      queued: 0,
      held: new Set(),
      stuck: new Set(), // зажаты в игре, но отладчик отпал раньше keyUp
      detaching: null,
      heldButtons: new Set()
    };
    tabs.set(tabId, st);
  }
  return st;
}

function resetInput(st) {
  st.epoch++;
  if (st.steerTimer) {
    clearTimeout(st.steerTimer);
    st.steerTimer = 0;
  }
  st.pendingSteer = null;
  st.steerInFlight = false;
  st.steerSeq++;
  st.steerOutstanding = 0;
  if (st.pendingWaiters.length) {
    const waiters = st.pendingWaiters.splice(0);
    for (const w of waiters) w.resolve({ ok: true, dropped: true, latencyMs: 0 });
  }
  st.held.clear();
  st.heldButtons.clear();
}

chrome.debugger.onDetach.addListener((source, reason) => {
  const st = tabs.get(source?.tabId);
  if (!st) return;
  st.attached = false;
  for (const code of st.held) st.stuck.add(code);
  resetInput(st);
  if (reason === 'canceled_by_user') st.cancelled = true;
});

chrome.tabs.onRemoved.addListener((tabId) => {
  const st = tabs.get(tabId);
  if (st) resetInput(st);
  tabs.delete(tabId);
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  const st = tabs.get(tabId);
  if (st && changeInfo.status === 'loading') {
    resetInput(st);
    st.stuck.clear();
    st.cancelled = false;
    st.retryAt = 0;
  }
});

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (typeof msg?.type !== 'string') return;
  if (msg.type === 'mope:hot-reload') {
    hotReloadMopeTabs(msg.tabId || null)
      .then((res) => reply(res))
      .catch((err) => reply({ ok: false, error: String(err?.message || err) }));
    return true;
  }
  const tabId = sender?.tab?.id;
  if (!tabId) return;
  const run = {
    'mope:attach': () => attach(tabId, msg.force !== false).then(() => ({ ok: true, attached: true })),
    'mope:release': () => release(tabId, msg.detach === true).then(() => ({ ok: true, attached: getTab(tabId).attached })),
    'mope:input': () => dispatchInput(tabId, msg.cmd).then((r) => ({ ...(r && typeof r === 'object' ? r : { ok: true }), attached: getTab(tabId).attached })),
    'mope:status': () => {
      const st = getTab(tabId);
      return Promise.resolve({ ok: true, attached: st.attached, cancelled: st.cancelled, net: Boolean(st.netOn) });
    },
    'mope:net-on': () => setNetCapture(tabId, true).then(() => ({ ok: true, net: true })),
    'mope:net-off': () => setNetCapture(tabId, false).then(() => ({ ok: true, net: false })),
    'mope:capture': () => captureVisible(sender.tab.windowId)
  }[msg.type];
  if (!run) return;
  run()
    .then((res) => reply(res && typeof res === 'object' ? res : { ok: true }))
    .catch((err) => reply({ ok: false, attached: false, error: String(err?.message || err) }));
  return true;
});

// Пересылаем CDP WebSocket-фреймы в контент-скрипт даже без предварительного Network.webSocketCreated (сокет уже был открыт).
chrome.debugger.onEvent.addListener((source, method, params) => {
  const tabId = source?.tabId;
  if (!tabId) return;
  if (method !== 'Network.webSocketFrameReceived' && method !== 'Network.webSocketFrameSent') return;
  const resp = params?.response;
  if (!resp || typeof resp.payloadData !== 'string') return;
  chrome.tabs.sendMessage(tabId, {
    type: 'mope:ws-frame',
    direction: method === 'Network.webSocketFrameReceived' ? 'in' : 'out',
    requestId: params.requestId || '',
    opcode: resp.opcode ?? 2,
    payloadData: resp.payloadData
  }).catch(() => {});
});

async function hotReloadMopeTabs(onlyTabId = null) {
  const manifest = chrome.runtime.getManifest();
  const scripts = Array.isArray(manifest?.content_scripts) ? manifest.content_scripts : [];
  const patterns = ['*://mope.io/*', '*://*.mope.io/*'];
  let targetTabs = [];
  if (onlyTabId) {
    try {
      const t = await chrome.tabs.get(onlyTabId);
      if (t) targetTabs = [t];
    } catch { /* ignore */ }
  } else {
    targetTabs = await chrome.tabs.query({ url: patterns }).catch(() => []);
  }
  const results = [];
  for (const t of targetTabs) {
    if (!t?.id) continue;
    try {
      for (const cs of scripts) {
        if (!Array.isArray(cs.js) || !cs.js.length) continue;
        await chrome.scripting.executeScript({
          target: { tabId: t.id },
          files: cs.js,
          world: cs.world === 'MAIN' ? 'MAIN' : 'ISOLATED'
        });
      }
      // Переподключаем CDP (attach + Network.enable) для живых вкладок, если включено авто/HUD.
      const stData = await chrome.storage.local.get(null).catch(() => ({}));
      const mCfg = stData?.mope_hud_v6;
      const shouldAttach = !mCfg || mCfg.masterEnabled !== false;
      if (shouldAttach) {
        await attach(t.id, true).catch(() => {});
      }
      results.push({ tabId: t.id, ok: true });
    } catch (err) {
      results.push({ tabId: t.id, ok: false, error: String(err?.message || err) });
    }
  }
  return { ok: results.some((r) => r.ok) || results.length === 0, count: results.length, results };
}

chrome.runtime.onInstalled.addListener((details) => {
  if (details?.reason === 'update' || details?.reason === 'install') {
    hotReloadMopeTabs().catch(() => {});
  }
});

function withTimeout(promise) {
  let timer = 0;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('CDP timeout')), CDP_TIMEOUT_MS);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

const send = (tabId, method, params) => withTimeout(chrome.debugger.sendCommand({ tabId }, method, params));

async function captureVisible(windowId) {
  const dataUrl = await chrome.tabs.captureVisibleTab(windowId, { format: 'png' });
  return { ok: true, dataUrl };
}

async function attach(tabId, byUser = false) {
  const st = getTab(tabId);
  if (byUser) {
    st.cancelled = false;
    st.retryAt = 0;
  }
  if (st.detaching) await st.detaching;
  if (st.attached) return;
  if (st.attaching) return st.attaching;
  if (st.cancelled) throw new Error('Отладчик отключён пользователем');
  if (Date.now() < st.retryAt) throw new Error('Пауза перед повторным подключением');

  st.attaching = (async () => {
    try {
      try {
        await chrome.debugger.attach({ tabId }, '1.3');
      } catch (err) {
        if (!/already attached/i.test(String(err?.message || err))) throw err;
      }
      await send(tabId, 'Input.setIgnoreInputEvents', { ignore: false });
      st.attached = true;
      for (const code of [...st.stuck]) {
        st.stuck.delete(code);
        await send(tabId, 'Input.dispatchKeyEvent', keyParams('keyUp', code)).catch(() => {});
      }
    } catch (err) {
      st.retryAt = Date.now() + ATTACH_RETRY_MS;
      throw err;
    } finally {
      st.attaching = null;
    }
  })();
  return st.attaching;
}

async function setNetCapture(tabId, on) {
  const st = getTab(tabId);
  if (on && !st.attached) await attach(tabId, true);
  if (!st.attached) return;
  if (on && !st.netOn) {
    await send(tabId, 'Network.enable', {}).catch(() => {});
    st.netOn = true;
  } else if (!on && st.netOn) {
    await send(tabId, 'Network.disable', {}).catch(() => {});
    st.netOn = false;
  }
}

// Повтор только при отвалившемся отладчике. После таймаута не повторяем: точка мыши уже устарела,
// а нажатие могло дойти и задвоилось бы. Исключение — keyUp: отпустить дважды безвредно.
async function sendCDP(tabId, method, params) {
  await attach(tabId);
  try {
    return await send(tabId, method, params);
  } catch (err) {
    if (params?.type === 'keyUp' && /timeout/i.test(String(err?.message || err))) return send(tabId, method, params);
    if (!/not attached|detached/i.test(String(err?.message || err))) throw err;
    getTab(tabId).attached = false;
    await attach(tabId);
    return send(tabId, method, params);
  }
}

async function release(tabId, detach) {
  const st = tabs.get(tabId);
  if (!st) return;
  const held = [...st.held];
  const heldButtons = [...st.heldButtons];
  resetInput(st);
  if (detach && st.attaching) await st.attaching.catch(() => {});
  if (!st.attached) {
    for (const code of held) st.stuck.add(code);
    return;
  }
  for (const code of held) {
    if (KEYS[code]) await keyEvent(tabId, 'keyUp', code).catch(() => {});
  }
  for (const btn of heldButtons) {
    await mouseEvent(tabId, 'mouseReleased', btn.x, btn.y, { button: btn.button, buttons: 0, clickCount: 1 }).catch(() => {});
  }
  if (detach) {
    st.attached = false;
    st.netOn = false;
    st.detaching = Promise.resolve(chrome.debugger.detach({ tabId })).catch(() => {}).finally(() => { st.detaching = null; });
    await st.detaching;
  }
}

const mouseEvent = (tabId, type, x, y, extra) => sendCDP(tabId, 'Input.dispatchMouseEvent', {
  type, x: Math.round(x), y: Math.round(y), button: 'none', buttons: 0, ...extra
});

const keyParams = (type, code) => ({ type, code, key: KEYS[code].key, windowsVirtualKeyCode: KEYS[code].vk });
const keyEvent = (tabId, type, code) => sendCDP(tabId, 'Input.dispatchKeyEvent', keyParams(type, code));

async function pressKey(tabId, code, holdMs = 40) {
  const st = getTab(tabId);
  if (!KEYS[code] || st.held.has(code)) return { ok: true, skipped: true };
  const epoch = st.epoch;
  const t0 = performance.now();
  st.held.add(code);
  try {
    await keyEvent(tabId, 'keyDown', code);
    const dispatchMs = performance.now() - t0;
    await sleep(Math.max(16, Math.min(4000, holdMs)));
    return { ok: true, latencyMs: Math.round(dispatchMs * 10) / 10 };
  } finally {
    if (st.epoch === epoch) {
      st.held.delete(code);
      await keyEvent(tabId, 'keyUp', code).catch(() => {});
    }
  }
}

async function setKeyState(tabId, code, down) {
  const st = getTab(tabId);
  if (!KEYS[code]) return { ok: true, skipped: true };
  const t0 = performance.now();
  if (down) {
    if (st.held.has(code)) return { ok: true, skipped: true };
    st.held.add(code);
    await keyEvent(tabId, 'keyDown', code);
  } else {
    st.held.delete(code);
    await keyEvent(tabId, 'keyUp', code).catch(() => {});
  }
  return { ok: true, latencyMs: Math.round((performance.now() - t0) * 10) / 10 };
}

// Backpressure без накопления очереди: храним только последнюю точку. Если ответ завис, через STEER_STALL_MS
// отправляем её, не дожидаясь: Chrome обработает точки по порядку, и последняя победит.
function pumpSteer(tabId) {
  const st = getTab(tabId);
  if (st.steerTimer || !st.pendingSteer || st.steerOutstanding >= STEER_MAX_OUTSTANDING) return;
  const wait = (st.steerInFlight ? STEER_STALL_MS : STEER_MIN_INTERVAL_MS) - (performance.now() - st.lastSteerAt);
  if (wait > 0) {
    st.steerTimer = setTimeout(() => {
      st.steerTimer = 0;
      pumpSteer(tabId);
    }, wait);
    return;
  }
  dispatchSteer(tabId, st);
}

// Перед клавишей точка руля уходит сразу: иначе рывок сработает в старую сторону.
function flushSteer(tabId) {
  const st = getTab(tabId);
  if (!st.pendingSteer || st.steerOutstanding >= STEER_MAX_OUTSTANDING) return;
  clearTimeout(st.steerTimer);
  st.steerTimer = 0;
  dispatchSteer(tabId, st);
}

function dispatchSteer(tabId, st) {
  const cmd = st.pendingSteer;
  const waiters = st.pendingWaiters.splice(0);
  const epoch = st.epoch;
  st.pendingSteer = null;
  st.steerInFlight = true;
  st.steerOutstanding++;
  const seq = ++st.steerSeq;
  const t0 = performance.now();
  st.lastSteerAt = t0;

  mouseEvent(tabId, 'mouseMoved', cmd.x, cmd.y)
    .then(() => {
      const latencyMs = Math.round((performance.now() - t0) * 10) / 10;
      if (st.epoch === epoch) {
        for (const w of waiters) w.resolve({ ok: true, latencyMs });
      } else {
        for (const w of waiters) w.resolve({ ok: true, dropped: true, latencyMs });
      }
    })
    .catch((err) => {
      for (const w of waiters) w.reject(err);
    })
    .finally(() => {
      if (st.epoch !== epoch) return;
      st.steerOutstanding--;
      if (seq === st.steerSeq) {
        st.steerInFlight = false;
        clearTimeout(st.steerTimer);
        st.steerTimer = 0;
      }
      if (st.pendingSteer) pumpSteer(tabId);
    });
}

function steer(tabId, cmd) {
  if (!Number.isFinite(cmd.x) || !Number.isFinite(cmd.y)) return Promise.resolve({ ok: true, skipped: true });
  const st = getTab(tabId);
  // Заменяем устаревшую ожидающую точку последней актуальной (zero queue buildup).
  if (st.pendingWaiters.length) {
    const stale = st.pendingWaiters.splice(0);
    for (const w of stale) w.resolve({ ok: true, coalesced: true, latencyMs: 0 });
  }
  st.pendingSteer = { x: cmd.x, y: cmd.y };
  return new Promise((resolve, reject) => {
    st.pendingWaiters.push({ resolve, reject });
    pumpSteer(tabId);
  });
}

function enqueue(tabId, job) {
  const st = getTab(tabId);
  if (st.queued >= MAX_QUEUE) return Promise.resolve({ ok: true, dropped: true });
  const epoch = st.epoch;
  st.queued++;
  const run = st.queue
    .then(() => (st.epoch === epoch ? job() : { ok: true, dropped: true }))
    .finally(() => { st.queued--; });
  st.queue = run.catch(() => {});
  return run;
}

async function dispatchInput(tabId, cmd) {
  if (!cmd) return { ok: true, skipped: true };
  if (cmd.type === 'steer') return steer(tabId, cmd);
  if (cmd.type === 'key' || cmd.type === 'keyDown') flushSteer(tabId);
  if (cmd.type === 'key') return pressKey(tabId, cmd.code, cmd.durationMs);
  if (cmd.type === 'keyDown') return setKeyState(tabId, cmd.code, true);
  if (cmd.type === 'keyUp') return setKeyState(tabId, cmd.code, false);

  if (cmd.type === 'click' && Number.isFinite(cmd.x) && Number.isFinite(cmd.y)) {
    return enqueue(tabId, async () => {
      const st = getTab(tabId);
      const t0 = performance.now();
      const btn = { x: Math.round(cmd.x), y: Math.round(cmd.y), button: 'left' };
      st.heldButtons.add(btn);
      try {
        await mouseEvent(tabId, 'mouseMoved', btn.x, btn.y);
        await mouseEvent(tabId, 'mousePressed', btn.x, btn.y, { button: 'left', buttons: 1, clickCount: 1 });
        await mouseEvent(tabId, 'mouseReleased', btn.x, btn.y, { button: 'left', clickCount: 1 });
      } finally {
        st.heldButtons.delete(btn);
      }
      return { ok: true, latencyMs: Math.round((performance.now() - t0) * 10) / 10 };
    });
  }

  if (cmd.type === 'chat' && typeof cmd.text === 'string' && cmd.text.trim()) {
    if (cmd.chatOpen) return { ok: true, skipped: true };
    return enqueue(tabId, async () => {
      if (!cmd.hasInput) {
        await pressKey(tabId, 'Enter', 25);
        await sleep(45);
      }
      await sendCDP(tabId, 'Input.insertText', { text: cmd.text.trim() });
      await sleep(15);
      await pressKey(tabId, 'Enter', 25);
      return { ok: true };
    });
  }

  return { ok: true, skipped: true };
}
