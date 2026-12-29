(() => {
  'use strict';

  try { window.dispatchEvent(new Event('__mope_hud_teardown_adapter')); } catch { /* ignore */ }

  const CHANNEL = 'mope-hud-bridge-v60';
  const STEER_INTERVAL_MS = 16; // 60 Гц макс. частота отправки
  // Ответ CDP может зависнуть. Ждать его дольше этого нельзя: руль замрёт. Свежая точка уходит поверх старой.
  const STEER_STALL_MS = 45;
  const SYNTHETIC_MS = 2000;
  const LATENCY_WINDOW = 15;
  const KEY_CODES = { boost: 'Space', dive: 'KeyX', secondary: 'KeyA', climb: 'KeyS', drop: 'KeyS', primary: 'KeyW' };

  const BIOME_ANIMALS = {
    land: ['mouse', 'rabbit', 'pig', 'deer'],
    ocean: ['shrimp', 'trout', 'crab', 'sea_horse'],
    arctic: ['chipmunk', 'lemming', 'arctic_hare', 'penguin'],
    desert: ['kangaroo_rat', 'desert_chipmunk', 'meerkat', 'armadillo']
  };

  let active = false;
  let latestCfg = null;
  let latestState = null;
  let lastReattachAt = 0;
  let lastSteerAt = 0;
  let lastSteerX = NaN;
  let lastSteerY = NaN;
  let curMouseX = NaN;
  let curMouseY = NaN;
  let lastSmoothAt = 0;
  let pendingSteer = null;
  let lastHoldAng = 0;
  let steerInFlight = false;
  let steerSentAt = 0;
  let steerSeq = 0;
  let steerTimer = 0;
  const steerTimestamps = [];

  // Скользящая медиана сквозного лага отправки (adapter -> background -> CDP).
  const latencySamples = [];
  const inputStats = {
    dispatchLatencyMs: 0,
    lastCdpMs: 0,
    coalesced: 0,
    sent: 0,
    steerPerSec: 0,
    attached: false,
    lastError: '',
    inFlight: false
  };
  globalThis.MopeInputStats = inputStats;

  function bumpSteerRate() {
    const now = performance.now();
    steerTimestamps.push(now);
    while (steerTimestamps.length && now - steerTimestamps[0] > 1000) steerTimestamps.shift();
    inputStats.steerPerSec = steerTimestamps.length;
  }

  function recordLatency(e2eMs, cdpMs) {
    if (!Number.isFinite(e2eMs) || e2eMs < 0 || e2eMs > 5000) return;
    latencySamples.push(e2eMs);
    if (latencySamples.length > LATENCY_WINDOW) latencySamples.shift();
    const sorted = [...latencySamples].sort((a, b) => a - b);
    const mid = sorted.length >> 1;
    const med = sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
    inputStats.dispatchLatencyMs = Math.round(med * 10) / 10;
    if (Number.isFinite(cdpMs)) inputStats.lastCdpMs = cdpMs;
    document.dispatchEvent(new CustomEvent('mope-hud:input-stats', {
      detail: JSON.stringify(inputStats)
    }));
  }

  let synthetic = [];
  globalThis.MopeSynthetic = (x, y) => {
    const since = performance.now() - SYNTHETIC_MS;
    synthetic = synthetic.filter((p) => p.at > since);
    return synthetic.some((p) => Math.abs(p.x - x) < 4 && Math.abs(p.y - y) < 4);
  };

  function isArenaTakeover(state, cfg) {
    return Boolean(state?.alive && state?.arena?.isSelf && cfg && cfg.enabled !== false && cfg.masterEnabled !== false && cfg.botMode !== 'off' && cfg.arenaSolverEnabled !== false);
  }

  const trackedListeners = [];
  const listen = (target, type, fn, opts) => {
    target.addEventListener(type, fn, opts);
    trackedListeners.push([target, type, fn, opts]);
  };
  const onRuntimeWs = (msg) => {
    if (msg?.type === 'mope:ws-frame' && typeof msg.payloadData === 'string') {
      document.dispatchEvent(new CustomEvent('mope-hud:cdp-ws', { detail: JSON.stringify(msg) }));
    }
  };
  try { chrome.runtime?.onMessage?.addListener?.(onRuntimeWs); } catch { /* ignore */ }

  listen(document, 'mope-hud:cdp-net', (e) => {
    try {
      const d = typeof e.detail === 'string' ? JSON.parse(e.detail) : e.detail;
      toBackground({ type: d?.enable ? 'mope:net-on' : 'mope:net-off' });
    } catch { /* ignore */ }
  });

  listen(document, 'mope-hud:client-state', (e) => {
    try {
      const wasAlive = latestState?.alive === true;
      latestState = typeof e.detail === 'string' ? JSON.parse(e.detail) : e.detail;
      // Смерть: отпускаем всё, что ещё зажато (нырок держит X до 1,4 с).
      if (wasAlive && latestState?.alive === false && active) {
        dropSteer();
        toBackground({ type: 'mope:release', detach: false });
      }
      if (latestCfg && isArenaTakeover(latestState, latestCfg) && !active) {
        setActive(true);
      }
    } catch { /* ignore */ }
  });

  function toBackground(message) {
    try {
      return chrome.runtime.sendMessage(message).catch(() => null);
    } catch {
      return Promise.resolve(null);
    }
  }

  function sendInput(cmd, force = false) {
    const allowed = active || force || isArenaTakeover(latestState, latestCfg);
    if (!allowed) return Promise.resolve(null);
    if (cmd.x !== undefined) synthetic.push({ x: cmd.x, y: cmd.y, at: performance.now() });
    const t0 = performance.now();
    return toBackground({ type: 'mope:input', cmd }).then((res) => {
      if (res) {
        inputStats.attached = res.attached !== false && res.ok !== false;
        if (res.ok) {
          inputStats.lastError = '';
          if (!res.dropped && !res.coalesced && !res.skipped) {
            inputStats.sent++;
            if (cmd.type === 'steer') bumpSteerRate();
            recordLatency(performance.now() - t0, res.latencyMs);
          }
        } else {
          inputStats.lastError = res.error || 'CDP error';
          // Авто-переподключение не чаще раза в 1,5 с. force: false — если отладчик отключил сам пользователь,
          // не навязываем его снова: вернуть можно клавишей F8.
          if (latestCfg?.masterEnabled !== false && performance.now() - lastReattachAt > 1500) {
            lastReattachAt = performance.now();
            toBackground({ type: 'mope:attach', force: false }).then((ar) => {
              if (ar?.ok) { inputStats.attached = true; inputStats.lastError = ''; }
              else if (ar?.error) inputStats.lastError = ar.error;
            });
          }
        }
      }
      return res;
    });
  }
  function isTypingFocused() {
    if (isVisible(document.getElementById('chatInput'))) return true;
    const ae = document.activeElement;
    return Boolean(ae && ae.matches?.('input, textarea, [contenteditable="true"]') && isVisible(ae));
  }

  // Рывок летит туда, куда смотрит курсор, поэтому ожидающая точка руля уходит раньше клавиши.
  // Пока открыт чат или фокус в текстовом поле, клавиши глушим — иначе Space/W/X печатаются в сообщение.
  const sendKey = (code, durationMs, force = false) => {
    if (isTypingFocused()) return Promise.resolve({ ok: true, skipped: true });
    flushSteer();
    return sendInput({ type: 'key', code, durationMs }, force);
  };

  function dropSteer() {
    clearTimeout(steerTimer);
    steerTimer = 0;
    pendingSteer = null;
    steerInFlight = false;
    steerSentAt = 0;
    inputStats.inFlight = false;
    steerSeq++;
    lastSteerX = lastSteerY = curMouseX = curMouseY = NaN;
    lastSmoothAt = 0;
  }

  function setActive(next) {
    if (next === active) return;
    active = next;
    dropSteer();
    if (next) {
      toBackground({ type: 'mope:attach', force: true }).then((res) => {
        inputStats.attached = Boolean(res?.ok);
        inputStats.lastError = res?.ok ? '' : (res?.error || 'CDP attach failed');
      });
    } else {
      inputStats.attached = false;
      toBackground({ type: 'mope:release', detach: true });
    }
  }

  function isAutomationAllowed(cfg) {
    if (!cfg) return false;
    if (cfg.enabled === false || cfg.masterEnabled === false || cfg.botMode === 'off') return false;
    if (isArenaTakeover(latestState, cfg)) return true;
    if (cfg.botMode === 'afk') return true;
    return cfg.botMode !== 'radar';
  }

  listen(document, 'mope-hud:config', (e) => {
    try {
      const cfg = typeof e.detail === 'string' ? JSON.parse(e.detail) : e.detail;
      const wasAbs = Boolean(latestCfg?.mousePriority);
      latestCfg = cfg;
      setActive(isAutomationAllowed(cfg));
      if (!wasAbs && cfg?.mousePriority && active) {
        dropSteer();
        toBackground({ type: 'mope:release', detach: false });
      }
    } catch { /* ignore */ }
  });

  // Мягкий или полный сброс: при detach=true полностью отключаем debugger и отпускаем клавиши/кнопки.
  listen(document, 'mope-hud:release', (e) => {
    let detach = false;
    try {
      const detail = typeof e.detail === 'string' ? JSON.parse(e.detail) : e.detail;
      detach = detail?.detach === true;
    } catch { /* ignore */ }
    dropSteer();
    if (detach) {
      active = false;
      toBackground({ type: 'mope:release', detach: true });
    } else if (active) {
      toBackground({ type: 'mope:release', detach: false });
    }
  });

  listen(window, 'pagehide', () => setActive(false));
  function teardownAdapter() {
    dropSteer();
    // Макросы жмут клавиши и при active === false, поэтому отпускаем всегда.
    toBackground({ type: 'mope:release', detach: false });
    active = false;
    try { chrome.runtime?.onMessage?.removeListener?.(onRuntimeWs); } catch { /* ignore */ }
    for (const [t, type, fn, opts] of trackedListeners) {
      try { t.removeEventListener(type, fn, opts); } catch { /* ignore */ }
    }
    trackedListeners.length = 0;
  }
  listen(window, '__mope_hud_teardown', teardownAdapter);
  listen(window, '__mope_hud_teardown_adapter', teardownAdapter);

  function isVisible(el) {
    if (!el || el.disabled || el.getAttribute('aria-busy') === 'true') return null;
    const style = getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden') return null;
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return null;
    return r;
  }

  function findButtonCenter(selectors) {
    for (const sel of selectors) {
      const list = document.querySelectorAll(sel);
      for (const el of list) {
        const r = isVisible(el);
        if (r) return { el, x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
      }
    }
    return null;
  }

  function findVisibleButtons(selectors) {
    const out = [];
    for (const sel of selectors) {
      const list = document.querySelectorAll(sel);
      if (!list.length) continue;
      for (const el of list) {
        const r = isVisible(el);
        if (r) out.push({ el, rect: r });
      }
      if (out.length) break;
    }
    return out;
  }

  function getCanvasMetrics() {
    const canvas = document.getElementById('canvas');
    if (canvas) {
      const r = canvas.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) {
        return { left: r.left, top: r.top, width: r.width, height: r.height, cx: r.left + r.width / 2, cy: r.top + r.height / 2 };
      }
    }
    return { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight, cx: window.innerWidth / 2, cy: window.innerHeight / 2 };
  }

  // Рабочая шкала курсора mope.io (без Over-Steer): thr=0.35 -> ~55px (управляемый разворот), thr=1.0 -> 130px.
  const MOUSE_DEADZONE_PX = 14;
  const MOUSE_FULL_PX = 130;
  const MOUSE_MAX_PX = 135;

  function computeCursorRadius(throttle, mWidth, mHeight) {
    const thr = Number.isFinite(throttle) ? Math.max(0, Math.min(1, throttle)) : 1.0;
    // Полный ход нужен и в низком окне: ограничиваем только краем холста, а не долей его высоты.
    const capR = Math.max(MOUSE_DEADZONE_PX, Math.min(MOUSE_MAX_PX, mWidth / 2 - 10, mHeight / 2 - 10));
    const fullR = Math.min(MOUSE_FULL_PX, capR);
    if (thr <= 0.02) return MOUSE_DEADZONE_PX;
    if (thr >= 0.99) return fullR;
    return Math.min(capR, MOUSE_DEADZONE_PX + (fullR - MOUSE_DEADZONE_PX) * thr);
  }

  globalThis.MopeSteerMath = { MOUSE_DEADZONE_PX, MOUSE_FULL_PX, MOUSE_MAX_PX, computeCursorRadius };

  function computeSteerPoint(cmd, m) {
    const clampX = (x) => Math.round(Math.max(m.left + 8, Math.min(m.left + m.width - 8, x)));
    const clampY = (y) => Math.round(Math.max(m.top + 8, Math.min(m.top + m.height - 8, y)));
    if (cmd.hold) {
      const cam = latestState?.camera;
      if (!cam || !Number.isFinite(cmd.targetX) || !Number.isFinite(cmd.targetY)) return null;
      let x = m.cx + (cmd.targetX - cam.x) * cam.zoom;
      let y = m.cy + (cmd.targetY - cam.y) * cam.zoom;
      const dx = x - m.cx;
      const dy = y - m.cy;
      const d = Math.hypot(dx, dy);
      // Курсор на собственном теле: зверь встаёт на ягоду и дёргается. Человек целится сквозь неё.
      if (d > 8) lastHoldAng = Math.atan2(dy, dx);
      if (d < 92) {
        x = m.cx + Math.cos(lastHoldAng) * 108;
        y = m.cy + Math.sin(lastHoldAng) * 108;
      }
      return { x: clampX(x), y: clampY(y) };
    }
    const radius = computeCursorRadius(cmd.throttle, m.width, m.height);
    const ca = Math.cos(cmd.angle);
    const sa = Math.sin(cmd.angle);
    const fx = m.cx + ca * radius;
    const fy = m.cy + sa * radius;
    let best = null;
    for (const gx of [Math.floor(fx), Math.ceil(fx)]) {
      for (const gy of [Math.floor(fy), Math.ceil(fy)]) {
        const x = clampX(gx);
        const y = clampY(gy);
        const off = Math.abs((x - m.cx) * sa - (y - m.cy) * ca) + Math.hypot(x - fx, y - fy) * 0.05;
        if (!best || off < best.off) best = { x, y, off };
      }
    }
    return { x: best.x, y: best.y };
  }

  // Одна команда в полёте и одна свежая ожидающая. Зависший ответ не держит руль дольше STEER_STALL_MS.
  function pumpSteer() {
    if (steerTimer || !pendingSteer) return;
    const now = performance.now();
    const wait = Math.max(
      STEER_INTERVAL_MS - (now - lastSteerAt),
      steerInFlight ? STEER_STALL_MS - (now - steerSentAt) : 0
    );
    if (wait > 0) {
      steerTimer = setTimeout(() => {
        steerTimer = 0;
        pumpSteer();
      }, wait);
      return;
    }
    sendPendingSteer(now);
  }

  function flushSteer() {
    if (!pendingSteer) return;
    clearTimeout(steerTimer);
    steerTimer = 0;
    sendPendingSteer(performance.now());
  }

  function sendPendingSteer(now) {
    const pt = pendingSteer;
    pendingSteer = null;
    steerInFlight = true;
    inputStats.inFlight = true;
    lastSteerAt = steerSentAt = now;
    lastSteerX = pt.x;
    lastSteerY = pt.y;
    const seq = ++steerSeq;

    const finishSteer = () => {
      if (seq !== steerSeq) return;
      steerInFlight = false;
      steerSentAt = 0;
      inputStats.inFlight = false;
      if (!pendingSteer) return;
      clearTimeout(steerTimer);
      steerTimer = 0;
      pumpSteer();
    };
    sendInput({ type: 'steer', x: pt.x, y: pt.y }, pt.force === true).then(finishSteer, finishSteer);
  }

  // Разворот идёт дугой вокруг зверя, а не хордой через тело.
  // Хорда роняет скорость посреди поворота — снаружи это прилипание, не лаг.
  function smoothSteerPoint(target, cmd, m) {
    const now = performance.now();
    if (!Number.isFinite(curMouseX) || !Number.isFinite(curMouseY) || now - lastSmoothAt > 280) {
      curMouseX = target.x;
      curMouseY = target.y;
      lastSmoothAt = now;
      return target;
    }
    const dt = Math.max(0.008, Math.min(0.045, (now - lastSmoothAt) / 1000));
    lastSmoothAt = now;
    const cx = m.cx;
    const cy = m.cy;
    const tx = target.x - cx;
    const ty = target.y - cy;
    const tDist = Math.hypot(tx, ty);
    const sx = curMouseX - cx;
    const sy = curMouseY - cy;
    const sDist = Math.hypot(sx, sy);
    const targetAng = Math.atan2(ty, tx);
    let delta = 0;
    if (sDist > 8 && tDist > 8) {
      delta = Math.atan2(ty, tx) - Math.atan2(sy, sx);
      if (delta > Math.PI) delta -= Math.PI * 2;
      if (delta < -Math.PI) delta += Math.PI * 2;
    }
    const arc = !cmd.hold && Math.abs(delta) > 0.28 && tDist > 40;
    let nx;
    let ny;
    if (sDist < 26 && tDist > 64) {
      nx = target.x;
      ny = target.y;
    } else if (arc) {
      const arcSpeed = cmd.urgent === true ? 3600 : 2400;
      const radius = Math.max(48, tDist);
      const maxDAng = (arcSpeed * dt) / radius;
      const step = Math.max(-maxDAng, Math.min(maxDAng, delta));
      const ang = Math.atan2(sy, sx) + step;
      const rGap = tDist - Math.max(sDist, 48);
      const r = Math.max(48, sDist) + Math.max(-radius, Math.min(radius, rGap)) * Math.min(1, dt * 14);
      nx = cx + Math.cos(ang) * r;
      ny = cy + Math.sin(ang) * r;
    } else {
      const dx = target.x - curMouseX;
      const dy = target.y - curMouseY;
      const dist = Math.hypot(dx, dy);
      if (dist < 1.2) return { x: Math.round(target.x), y: Math.round(target.y) };
      const maxStep = (cmd.urgent === true ? 4200 : 2600) * dt;
      const frac = dist <= maxStep ? 1 : maxStep / dist;
      nx = curMouseX + dx * frac;
      ny = curMouseY + dy * frac;
    }
    curMouseX = Math.max(m.left + 8, Math.min(m.left + m.width - 8, nx));
    curMouseY = Math.max(m.top + 8, Math.min(m.top + m.height - 8, ny));
    return { x: Math.round(curMouseX), y: Math.round(curMouseY) };
  }

  function scheduleSteer(cmd) {
    if (!cmd.hold && !Number.isFinite(cmd.angle)) return;
    const m = getCanvasMetrics();
    const rawPt = computeSteerPoint(cmd, m);
    if (!rawPt) return;
    const pt = cmd.noSmooth ? rawPt : smoothSteerPoint(rawPt, cmd, m);
    const minStep = 1;
    pt.force = cmd.force === true;
    if (!pt.force && Math.hypot(pt.x - lastSteerX, pt.y - lastSteerY) < minStep && performance.now() - lastSteerAt < 32) {
      pendingSteer = null;
      return;
    }
    if (pendingSteer) inputStats.coalesced++;
    pendingSteer = pt;
    pumpSteer();
  }

  function clickRect(r) {
    sendInput({ type: 'click', x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) });
  }

  function findButtonByText(roots, regex) {
    for (const root of roots) {
      const scope = root === 'doc' ? document : document.querySelector(root);
      if (!scope) continue;
      const list = scope.querySelectorAll('button, [role="button"]');
      for (const el of list) {
        const r = isVisible(el);
        if (r && regex.test((el.textContent || '').trim())) {
          return { el, x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
        }
      }
    }
    return null;
  }

  function hasActiveCaptcha() {
    return Boolean(document.querySelector('iframe[src*="challenges.cloudflare.com" i], .cf-turnstile iframe, [data-sitekey] iframe'));
  }

  function clickButtonTrusted(pt) {
    if (!pt) return false;
    sendInput({ type: 'click', x: pt.x, y: pt.y }, true).then((res) => {
      if (!res?.ok && pt.el) {
        try { pt.el.click(); } catch { /* ignore */ }
      }
    }).catch(() => {
      if (pt.el) try { pt.el.click(); } catch { /* ignore */ }
    });
    return true;
  }

  function handleRespawn(cmd) {
    const step = cmd.step || '';
    const deathScreen = document.querySelector('#deathScreen');
    const deathVisible = Boolean(deathScreen && isVisible(deathScreen));

    // Шаг 1: экран итогов смерти (Continue / Next / Skip / Play Again / Дальше / Продолжить).
    if (step === 'continue' || (deathVisible && step !== 'start')) {
      const deathBtn = findButtonCenter([
        '#deathScreen button.moBtn--primary.moBtn--lg',
        '#deathScreen button.moBtn--primary',
        '#deathScreen button'
      ]) || findButtonByText(['#deathScreen', 'doc'], /continue|next|skip|play again|дальше|продолжить|пропустить/i);
      if (deathBtn) {
        clickButtonTrusted(deathBtn);
        return;
      }
      if (step === 'continue') return;
    }

    // Меню выбора стартового животного T1 (по targetBiome / preferBiome).
    const spawnBtns = findVisibleButtons(['#upgradeMenu #upgrades button', '#upgrades button']);
    if (spawnBtns.length) {
      let chosen = spawnBtns[0];
      const biome = typeof cmd.preferBiome === 'string' ? cmd.preferBiome.toLowerCase() : 'auto';
      const preferred = BIOME_ANIMALS[biome];
      if (preferred) {
        const match = spawnBtns.find(({ el }) => {
          const txt = (el.textContent || '').toLowerCase();
          return preferred.some((name) => txt.includes(name.replaceAll('_', ' ')));
        });
        if (match) chosen = match;
      }
      clickButtonTrusted({ el: chosen.el, x: Math.round(chosen.rect.left + chosen.rect.width / 2), y: Math.round(chosen.rect.top + chosen.rect.height / 2) });
      return;
    }

    // Шаг 2: кнопка старта в лобби (с проверкой Cloudflare Turnstile).
    if (hasActiveCaptcha()) return;
    const playPt = findButtonCenter([
      '#playButton',
      '#playForm button[type="submit"]',
      'button[class*="play"]',
      'button[data-play]'
    ]) || findButtonByText(['#playForm', 'doc'], /^(play|start|играть|старт)$/i);
    if (!playPt) return;

    if (typeof cmd.nick === 'string' && cmd.nick.trim()) {
      const nameInput = document.querySelector('#playForm #name, #name');
      if (nameInput && !nameInput.disabled && nameInput.value !== cmd.nick.trim()) {
        nameInput.value = cmd.nick.trim();
        nameInput.dispatchEvent(new Event('input', { bubbles: true }));
        nameInput.dispatchEvent(new Event('change', { bubbles: true }));
      }
    }
    clickButtonTrusted(playPt);
  }

  function handleArenaReply(accept) {
    const boxes = [...document.querySelectorAll('[id*="arena" i], [class*="arena" i], [id*="request" i], [class*="request" i]')];
    const words = accept ? /accept|yes|agree|принять|да\b/i : /decline|reject|no\b|cancel|отклон|нет\b/i;
    for (const box of boxes) {
      if (!isVisible(box)) continue;
      const btns = [...box.querySelectorAll('button')];
      const hit = btns.find((b) => isVisible(b) && words.test(b.textContent || ''));
      if (hit) {
        clickRect(hit.getBoundingClientRect());
        return true;
      }
    }
    return false;
  }

  function handleEvolve(cmd) {
    if (!cmd.useClick && cmd.choiceIndex >= 0 && cmd.choiceIndex < 9) {
      sendKey(`Digit${cmd.choiceIndex + 1}`, 40);
      return;
    }
    const btns = [...document.querySelectorAll('#upgradeMenu #upgrades button')];
    const rect = isVisible(btns[cmd.choiceIndex]);
    if (rect) clickRect(rect);
  }

  // Прямой вызов макро-команд (работает даже при radar режиме, если masterEnabled === true).
  listen(document, 'mope-hud:macro', (e) => {
    try {
      const cmd = typeof e.detail === 'string' ? JSON.parse(e.detail) : e.detail;
      if (!cmd) return;
      if (cmd.type === 'attach') {
        toBackground({ type: 'mope:attach' });
        return;
      }
      if (cmd.type === 'steer') {
        scheduleSteer({ ...cmd, urgent: true, force: true });
        return;
      }
      if (cmd.type === 'keyDown' || cmd.type === 'keyUp' || cmd.type === 'key') {
        if (cmd.type !== 'keyUp' && isTypingFocused()) return;
        sendInput(cmd, true);
        return;
      }
      if (cmd.type === 'boost') {
        sendKey('Space', cmd.durationMs ?? 55, true);
        return;
      }
      if (cmd.type === 'arenaReply') {
        handleArenaReply(Boolean(cmd.accept));
        return;
      }
      if (cmd.type === 'evolve') {
        if (isTypingFocused()) return;
        if (cmd.choiceIndex >= 0 && cmd.choiceIndex < 9) {
          sendInput({ type: 'key', code: `Digit${cmd.choiceIndex + 1}`, durationMs: 40 }, true);
        }
      }
    } catch { /* ignore */ }
  });

  listen(window, 'message', (ev) => {
    if (ev.source !== window || !ev.data || ev.data.channel !== CHANNEL) return;
    const { type, cmd } = ev.data;
    if (type !== 'cmd' || !cmd) return;
    if (cmd.force === true && !active) {
      active = true;
      toBackground({ type: 'mope:attach', force: true });
    }
    if (!active && cmd.force !== true && !isArenaTakeover(latestState, latestCfg) && cmd.type !== 'respawn' && cmd.type !== 'reconnect') return;
    if (latestCfg?.mousePriority && cmd.force !== true && cmd.type !== 'respawn' && cmd.type !== 'reconnect' && cmd.type !== 'chat') return;

    if (cmd.type === 'steer') scheduleSteer(cmd);
    else if (cmd.type === 'respawn' || cmd.type === 'reconnect') handleRespawn(cmd);
    else if (cmd.type === 'evolve') { if (!isTypingFocused()) handleEvolve(cmd); }
    else if (cmd.type === 'boost') sendKey('Space', cmd.durationMs ?? 45);
    else if (cmd.type === 'dive') sendKey('KeyX', cmd.durationMs ?? 120);
    else if (cmd.type === 'keyDown' || cmd.type === 'keyUp') {
      if (cmd.type === 'keyDown' && isTypingFocused()) return;
      sendInput(cmd);
    }
    else if (cmd.type === 'ability') sendKey(KEY_CODES[cmd.kind] || 'KeyW', cmd.durationMs ?? 60);
    else if (cmd.type === 'chat') {
      const chatOpen = Boolean(isVisible(document.getElementById('chatInput')));
      if (chatOpen) return;
      sendInput({ type: 'chat', text: cmd.text, hasInput: false, chatOpen: false });
    }
  });
})();
