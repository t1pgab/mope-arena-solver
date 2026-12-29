// Мост явной интеграции с управляемым клиентом (world: MAIN).
// Управляемый клиент регистрирует адаптер через window.MopeControlledClient.register(adapter)
// или отправляет события mope-client:register / mope-client:state на document.
(() => {
  'use strict';
  // Не дублируем хуки и слушатели MAIN-world при Hot-Reload.
  if (globalThis.__mopeHudMainHooked) {
    try { document.dispatchEvent(new CustomEvent('mope-client:bridge-ready', { detail: JSON.stringify({ protocolVersion: 1, reused: true }) })); } catch { /* ignore */ }
    return;
  }
  globalThis.__mopeHudMainHooked = true;

  const MAX_ENTITIES = 320;
  const MAX_THREATS = 64;
  const MAX_TERRAIN = 170;
  const MAX_CHOICES = 16;
  const MAX_CHAT = 20;
  // Опрос нужен только как страховка: пока адаптер сам шлёт состояние, лишний раз его не считаем.
  const POLL_MS = 250;
  const PUSH_MIN_MS = 32;

  let adapter = null;
  let pollTimer = 0;
  let lastPushAt = 0;
  let pendingPushTimer = 0;
  let queuedSnapshot = null;
  let latestConfig = null;
  let commandCount = 0;
  let lastCommand = null;
  let lastState = null;

  const commandListeners = new Set();

  const num = (v, fallback = 0) => (Number.isFinite(Number(v)) ? Number(v) : fallback);
  const str = (v, fallback = '') => (typeof v === 'string' ? v : fallback);
  const bool = (v, fallback = false) => (typeof v === 'boolean' ? v : Boolean(v ?? fallback));

  // Минимально-лаговый боевой вектор по двум последним реальным обновлениям координат (alpha=0.85).
  const combatTrack = new Map(); // id -> { x, y, angle, hp, at, vx, vy, lastKbAt }
  function computeCombatVel(id, x, y, angle, hp, rawCvx, rawCvy, nowMs) {
    if (Number.isFinite(Number(rawCvx)) && Number.isFinite(Number(rawCvy))) {
      return { cvx: Number(rawCvx), cvy: Number(rawCvy) };
    }
    const key = String(id || '');
    if (!key) return { cvx: 0, cvy: 0 };
    const prev = combatTrack.get(key);
    if (!prev) {
      combatTrack.set(key, { x, y, angle, hp, at: nowMs, vx: 0, vy: 0, lastKbAt: 0 });
      return { cvx: 0, cvy: 0 };
    }
    const moved = x !== prev.x || y !== prev.y;
    const hpDropped = Number.isFinite(hp) && Number.isFinite(prev.hp) && hp < prev.hp;
    if (hpDropped) prev.lastKbAt = nowMs;
    if (!moved) {
      prev.angle = angle;
      prev.hp = hp;
      return { cvx: prev.vx, cvy: prev.vy };
    }
    const dtSec = Math.max(0.016, Math.min(0.4, (nowMs - prev.at) / 1000));
    const ivx = (x - prev.x) / dtSec;
    const ivy = (y - prev.y) / dtSec;
    const dAng = Math.abs(Math.atan2(Math.sin(angle - prev.angle), Math.cos(angle - prev.angle)));
    const recentKb = (nowMs - prev.lastKbAt) < 350;
    if (Math.hypot(ivx, ivy) < 2500) {
      if (dAng > 0.45 || recentKb || (Math.abs(prev.vx) < 1 && Math.abs(prev.vy) < 1)) {
        prev.vx = ivx;
        prev.vy = ivy;
      } else {
        prev.vx = prev.vx * 0.15 + ivx * 0.85;
        prev.vy = prev.vy * 0.15 + ivy * 0.85;
      }
    }
    prev.x = x;
    prev.y = y;
    prev.angle = angle;
    prev.hp = hp;
    prev.at = nowMs;
    return { cvx: prev.vx, cvy: prev.vy };
  }

  function normalizeEntity(e) {
    if (!e || typeof e !== 'object') return null;
    const x = Number(e.x);
    const y = Number(e.y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
    const angle = num(e.angle, 0);
    const hp = num(e.hp, 100);
    const id = e.id != null ? String(e.id) : '';
    const isAnim = e.kind !== 'food' && e.kind !== 'water' && e.kind !== 'hazard_food';
    const cv = isAnim ? computeCombatVel(id, x, y, angle, hp, e.combatVx, e.combatVy, performance.now()) : { cvx: num(e.vx, 0), cvy: num(e.vy, 0) };
    return {
      id,
      kind: str(e.kind, 'food'),
      name: str(e.name, ''),
      species: str(e.species, ''),
      subspecies: num(e.subspecies, 0),
      tier: num(e.tier, 0),
      x,
      y,
      vx: num(e.vx, 0),
      vy: num(e.vy, 0),
      combatVx: cv.cvx,
      combatVy: cv.cvy,
      angle,
      angularVel: num(e.angularVel, 0),
      radius: Math.max(2, num(e.radius, 16)),
      hp,
      maxHp: Math.max(1, num(e.maxHp, 100)),
      water: Number.isFinite(Number(e.water)) ? num(e.water, 85) : (e.lowResource === true ? 15 : 85),
      xpValue: num(e.xpValue, 0),
      danger: Math.max(0, Math.min(1, num(e.danger, 0))),
      edibility: num(e.edibility, 0),
      edible: e.edible !== false,
      hazard: e.hazard === true,
      bites: e.bites === true,
      flying: e.flying === true,
      inTree: e.inTree === true,
      spawnImmunity: e.spawnImmunity === true,
      usingAbility1: e.usingAbility1 === true,
      boosting: e.boosting === true,
      lowResource: e.lowResource === true,
      wins: num(e.wins, 0),
      rival: e.rival === true,
      seen: e.seen !== false
    };
  }

  function normalizeThreat(t) {
    if (!t || typeof t !== 'object') return null;
    const x = Number(t.x);
    const y = Number(t.y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
    return {
      id: t.id != null ? String(t.id) : '',
      label: str(t.label || t.name, 'Угроза'),
      nick: str(t.nick, ''),
      species: str(t.species, ''),
      tier: num(t.tier, 0),
      vx: num(t.vx, 0),
      vy: num(t.vy, 0),
      angle: num(t.angle, 0),
      level: str(t.level, 'medium'),
      x,
      y,
      radius: Math.max(4, num(t.radius, 24)),
      distance: num(t.distance, 0),
      etaMs: num(t.etaMs, 99999),
      score: Math.max(0, Math.min(1, num(t.score, 0.5))),
      reason: str(t.reason, '')
    };
  }

  function normalizeTerrain(t) {
    if (!t || typeof t !== 'object') return null;
    const x = Number(t.x);
    const y = Number(t.y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
    const radius = Math.max(2, num(t.radius, 20));
    return {
      id: t.id != null ? String(t.id) : '',
      type: str(t.type, ''),
      species: num(t.species, 0),
      x: Math.round(x),
      y: Math.round(y),
      radius,
      w: num(t.w, radius * 2),
      h: num(t.h, radius * 2),
      angle: num(t.angle, 0)
    };
  }

  function normalizeSnapshot(raw) {
    const src = raw && typeof raw === 'object' ? raw : {};
    const p = src.player && typeof src.player === 'object' ? src.player : {};
    const cam = src.camera && typeof src.camera === 'object' ? src.camera : {};
    const evo = src.evolution && typeof src.evolution === 'object' ? src.evolution : {};
    const rsp = src.respawn && typeof src.respawn === 'object' ? src.respawn : {};
    const chat = src.chat && typeof src.chat === 'object' ? src.chat : {};
    const world = src.world && typeof src.world === 'object' ? src.world : {};

    const entities = [];
    if (Array.isArray(src.entities)) {
      for (let i = 0; i < src.entities.length && entities.length < MAX_ENTITIES; i++) {
        const item = normalizeEntity(src.entities[i]);
        if (item) entities.push(item);
      }
    }

    const threats = [];
    if (Array.isArray(src.threats)) {
      for (let i = 0; i < src.threats.length && threats.length < MAX_THREATS; i++) {
        const item = normalizeThreat(src.threats[i]);
        if (item) threats.push(item);
      }
    }

    const terrain = Array.isArray(src.terrain)
      ? src.terrain.slice(0, MAX_TERRAIN).map(normalizeTerrain).filter(Boolean)
      : [];

    const choices = Array.isArray(evo.choices)
      ? evo.choices.slice(0, MAX_CHOICES).map((c, idx) => ({
          id: c?.id != null ? String(c.id) : String(idx),
          index: num(c?.index, idx),
          name: str(c?.name, `Вариант ${idx + 1}`),
          species: str(c?.species, ''),
          subspecies: num(c?.subspecies, 0),
          rare: c?.rare === true,
          chance: num(c?.chance, 1),
          tier: num(c?.tier, 0),
          biome: str(c?.biome, 'land'),
          recommended: bool(c?.recommended, false)
        }))
      : [];

    const recent = Array.isArray(chat.recent)
      ? chat.recent.slice(-MAX_CHAT).map((m) => ({
          sender: str(m?.sender, ''),
          text: str(m?.text, ''),
          ts: num(m?.ts, 0),
          self: bool(m?.self, false)
        }))
      : [];

    const rawArena = src.arena && typeof src.arena === 'object' ? src.arena : null;
    let arena = rawArena;
    if (rawArena) {
      const nowPerf = performance.now();
      const normAP = (ap) => {
        if (!ap || typeof ap !== 'object') return ap;
        const cv = computeCombatVel(`a:${ap.id}`, num(ap.x, 0), num(ap.y, 0), num(ap.angle, 0), num(ap.hp, 100), ap.combatVx, ap.combatVy, nowPerf);
        return { ...ap, combatVx: cv.cvx, combatVy: cv.cvy };
      };
      const np1 = normAP(rawArena.p1);
      const np2 = normAP(rawArena.p2);
      const selfIdStr = p.id != null ? String(p.id) : '';
      const opp = np1 && String(np1.id) === selfIdStr ? np2 : (np2 && String(np2.id) === selfIdStr ? np1 : normAP(rawArena.opponent));
      arena = { ...rawArena, p1: np1, p2: np2, opponent: opp };
    }
    const caps = adapter?.capabilities || src.capabilities || {};
    return {
      connected: src.connected !== false && Boolean(adapter || raw),
      clientId: str(src.clientId || adapter?.clientId, 'controlled-client'),
      version: str(src.version || adapter?.version, '1.0'),
      capabilities: {
        steer: caps.steer !== false,
        ability: caps.ability !== false,
        radar: caps.radar !== false,
        threats: caps.threats !== false,
        respawn: caps.respawn !== false,
        evolve: caps.evolve !== false,
        chat: caps.chat !== false
      },
      ts: num(src.ts, Date.now()),
      tick: num(src.tick, 0),
      rttMs: num(src.rttMs, 0),
      alive: src.alive !== false,
      ready: src.ready !== false,
      stale: src.stale === true,
      biome: str(src.biome, 'land'),
      arena,
      arenaRequest: src.arenaRequest && typeof src.arenaRequest === 'object' ? src.arenaRequest : null,
      world: {
        width: Math.max(0, num(world.width, 0)),
        height: Math.max(0, num(world.height, 0))
      },
      camera: {
        x: Number.isFinite(Number(cam.x)) ? Number(cam.x) : num(p.x, 0),
        y: Number.isFinite(Number(cam.y)) ? Number(cam.y) : num(p.y, 0),
        zoom: Math.max(0.1, Math.min(4, num(cam.zoom, num(p.zoom, 1))))
      },
      player: {
        id: p.id != null ? String(p.id) : '',
        x: num(p.x, 0),
        y: num(p.y, 0),
        vx: num(p.vx, 0),
        vy: num(p.vy, 0),
        combatVx: Number.isFinite(Number(p.combatVx)) ? Number(p.combatVx) : num(p.vx, 0),
        combatVy: Number.isFinite(Number(p.combatVy)) ? Number(p.combatVy) : num(p.vy, 0),
        angle: num(p.angle, 0),
        angularVel: num(p.angularVel, 0),
        radius: Math.max(4, num(p.radius, 22)),
        speed: Math.max(40, num(p.speed, 260)),
        tier: num(p.tier, 1),
        species: str(p.species, ''),
        subspecies: num(p.subspecies, 0),
        name: str(p.name, ''),
        xp: num(p.xp, 0),
        maxXp: Math.max(1, num(p.maxXp, 100)),
        hp: num(p.hp, 100),
        maxHp: Math.max(1, num(p.maxHp, 100)),
        water: num(p.water, 100),
        maxWater: Math.max(1, num(p.maxWater, 100)),
        resourceType: str(p.resourceType, 'water'),
        oxygen: num(p.oxygen, 100),
        holeId: str(p.holeId, ''),
        inTree: p.inTree === true,
        diving: p.diving === true,
        flying: p.flying === true,
        boosting: p.boosting === true,
        status: p.status && typeof p.status === 'object' ? { ...p.status } : {},
        diveReady: bool(p.diveReady, false),
        abilityReady: bool(p.abilityReady, false),
        abilityCooldownMs: Math.max(0, num(p.abilityCooldownMs, 0)),
        boostReady: bool(p.boostReady, false)
      },
      entities,
      threats,
      terrain,
      evolution: {
        pending: bool(evo.pending, false) && choices.length > 0,
        choices
      },
      respawn: {
        canRespawn: bool(rsp.canRespawn, src.alive === false),
        delayMs: Math.max(0, num(rsp.delayMs, 0))
      },
      chat: {
        recent,
        cooldownMs: Math.max(0, num(chat.cooldownMs, 2500))
      },
      bridge: {
        commandCount,
        lastCommand
      }
    };
  }

  function emitState(snapshot) {
    lastState = snapshot;
    document.dispatchEvent(new CustomEvent('mope-hud:client-state', {
      detail: JSON.stringify(snapshot)
    }));
  }

  function flushPush() {
    pendingPushTimer = 0;
    if (!queuedSnapshot) return;
    const raw = queuedSnapshot;
    queuedSnapshot = null;
    lastPushAt = performance.now();
    emitState(normalizeSnapshot(raw));
  }

  function pushState(raw) {
    const now = performance.now();
    queuedSnapshot = raw;
    if (now - lastPushAt >= PUSH_MIN_MS) {
      if (pendingPushTimer) {
        clearTimeout(pendingPushTimer);
        pendingPushTimer = 0;
      }
      flushPush();
      return;
    }
    if (!pendingPushTimer) {
      pendingPushTimer = setTimeout(flushPush, PUSH_MIN_MS - (now - lastPushAt));
    }
  }

  function startPoll() {
    clearInterval(pollTimer);
    if (!adapter || typeof adapter.getState !== 'function') return;
    pollTimer = setInterval(() => {
      if (!adapter || typeof adapter.getState !== 'function') return;
      if (performance.now() - lastPushAt < POLL_MS) return;
      try {
        const snap = adapter.getState();
        if (snap) emitState(normalizeSnapshot(snap));
      } catch {
        // Не ломаем цикл при единичной ошибке чтения состояния клиента.
      }
    }, POLL_MS);
  }

  function unregister() {
    clearInterval(pollTimer);
    clearTimeout(pendingPushTimer);
    pollTimer = 0;
    pendingPushTimer = 0;
    queuedSnapshot = null;
    adapter = null;
    emitState({
      connected: false,
      clientId: '',
      version: '',
      capabilities: {},
      ts: Date.now(),
      tick: 0,
      alive: false,
      biome: '',
      world: { width: 0, height: 0 },
      camera: { x: 0, y: 0, zoom: 1 },
      player: {
        id: '', x: 0, y: 0, vx: 0, vy: 0, angle: 0, radius: 22, speed: 260,
        tier: 1, species: '', name: '', xp: 0, maxXp: 100, hp: 100, maxHp: 100,
        water: 100, maxWater: 100, abilityReady: false, abilityCooldownMs: 0, boostReady: false
      },
      entities: [],
      threats: [],
      terrain: [],
      ready: false,
      stale: true,
      evolution: { pending: false, choices: [] },
      respawn: { canRespawn: false, delayMs: 0 },
      chat: { recent: [], cooldownMs: 2500 },
      bridge: { commandCount, lastCommand }
    });
  }

  function register(nextAdapter) {
    if (!nextAdapter || typeof nextAdapter !== 'object') {
      throw new TypeError('MopeControlledClient.register требует объект адаптера');
    }
    adapter = nextAdapter;
    startPoll();
    if (typeof adapter.getState === 'function') {
      try {
        const snap = adapter.getState();
        if (snap) emitState(normalizeSnapshot(snap));
      } catch { /* ждём следующего тика */ }
    } else {
      emitState(normalizeSnapshot({
        connected: true,
        clientId: adapter.clientId || 'controlled-client',
        version: adapter.version || '1.0',
        capabilities: adapter.capabilities
      }));
    }
    if (latestConfig && typeof adapter.onConfig === 'function') {
      try { adapter.onConfig(latestConfig); } catch { /* ignore */ }
    }
    return {
      pushState,
      disconnect: unregister
    };
  }

  function dispatchCommand(cmd) {
    if (!cmd || typeof cmd !== 'object' || typeof cmd.type !== 'string') return;
    commandCount++;
    lastCommand = { type: cmd.type, source: str(cmd.source, ''), ts: Date.now() };
    if (adapter) {
      const fn = adapter[cmd.type];
      if (typeof fn === 'function') {
        try { fn.call(adapter, cmd); } catch { /* ignore */ }
      }
      if (typeof adapter.onCommand === 'function') {
        try { adapter.onCommand(cmd); } catch { /* ignore */ }
      }
    }
    for (const listener of commandListeners) {
      try { listener(cmd); } catch { /* ignore */ }
    }
    document.dispatchEvent(new CustomEvent('mope-client:command', {
      detail: JSON.stringify(cmd)
    }));
  }

  // Входящие команды от HUD и автоматики (isolated -> MAIN).
  document.addEventListener('mope-hud:client-cmd', (e) => {
    try {
      const cmd = typeof e.detail === 'string' ? JSON.parse(e.detail) : e.detail;
      dispatchCommand(cmd);
    } catch { /* ignore */ }
  });

  document.addEventListener('mope-hud:config', (e) => {
    try {
      latestConfig = typeof e.detail === 'string' ? JSON.parse(e.detail) : e.detail;
      if (adapter && typeof adapter.onConfig === 'function') {
        adapter.onConfig(latestConfig);
      }
    } catch { /* ignore */ }
  });

  document.addEventListener('mope-hud:ready', () => {
    if (lastState) emitState(lastState);
    else unregister();
  });

  // Событийный протокол интеграции для клиентов без прямого вызова JS API.
  document.addEventListener('mope-client:register', (e) => {
    try {
      const meta = typeof e.detail === 'string' ? JSON.parse(e.detail) : e.detail;
      register({
        clientId: meta?.clientId || 'event-client',
        version: meta?.version || '1.0',
        capabilities: meta?.capabilities || {}
      });
    } catch { /* ignore */ }
  });

  document.addEventListener('mope-client:state', (e) => {
    try {
      const raw = typeof e.detail === 'string' ? JSON.parse(e.detail) : e.detail;
      if (raw && typeof raw === 'object') pushState(raw);
    } catch { /* ignore */ }
  });

  document.addEventListener('mope-client:unregister', unregister);

  globalThis.MopeControlledClient = {
    protocolVersion: 1,
    register,
    connect: register,
    unregister,
    disconnect: unregister,
    pushState,
    getState: () => lastState,
    getConfig: () => latestConfig,
    getLastCommand: () => lastCommand,
    onCommand(fn) {
      if (typeof fn !== 'function') return () => {};
      commandListeners.add(fn);
      return () => commandListeners.delete(fn);
    }
  };

  document.dispatchEvent(new CustomEvent('mope-client:bridge-ready', {
    detail: JSON.stringify({ protocolVersion: 1 })
  }));
})();
