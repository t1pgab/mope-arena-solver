// HUD (Shadow DOM): меню с разделами слева, свёрнутая полоска,
// приоритет мыши, фоновый heartbeat, таймер фарма, 2D-оверлеи, макросы, Black Box и XP/мин).
(async () => {
  'use strict';

  const HOST_ID = 'mope-hud-host';
  const hud = globalThis.MopeHud;
  const auto = globalThis.MopeAutomation;

  // Синхронный teardown только прежнего экземпляра HUD (не трогаем свежий telemetry.js / adapter.js после MAIN-инжекта).
  try { window.dispatchEvent(new Event('__mope_hud_teardown_hud')); } catch { /* ignore */ }
  if (typeof globalThis.__mopeHudCleanup === 'function') {
    try { globalThis.__mopeHudCleanup(); } catch { /* ignore */ }
  }
  document.getElementById(HOST_ID)?.remove();

  let hotReloaded = false;
  let hotUi = null;
  try {
    if (sessionStorage.getItem('__mope_hud_hot_toast')) {
      hotReloaded = true;
      sessionStorage.removeItem('__mope_hud_hot_toast');
    }
    const rawUi = sessionStorage.getItem('__mope_hud_hot_ui');
    if (rawUi) {
      hotUi = JSON.parse(rawUi);
      sessionStorage.removeItem('__mope_hud_hot_ui');
    }
  } catch { /* ignore */ }

  let cfg = await hud.load().catch(() => hud.normalize(hud.DEFAULTS));
  // Абсолютный приоритет мыши не залипает после перезагрузки вкладки или Hot Reload: включается только вручную в текущей сессии.
  if (cfg.mousePriority) {
    cfg.mousePriority = false;
    try { hud.save(cfg).catch(() => {}); } catch { /* ignore */ }
  }
  if (hotUi && typeof hotUi === 'object') {
    if (typeof hotUi.masterEnabled === 'boolean') cfg.masterEnabled = hotUi.masterEnabled;
    if (typeof hotUi.botMode === 'string' && hud.MODES[hotUi.botMode]) cfg.botMode = hotUi.botMode;
    hotReloaded = true;
  }
  let engineCfg = await hud.loadEngine().catch(() => hud.normalizeEngine(hud.ENGINE_DEFAULTS));
  auto.setEngineConfig?.(engineCfg);

  const mouse = { x: innerWidth / 2, y: innerHeight / 2, userX: innerWidth / 2, userY: innerHeight / 2, inside: false, overHud: false };
  const listeners = [];
  const on = (target, type, fn, opts) => {
    target.addEventListener(type, fn, opts);
    listeners.push([target, type, fn, opts]);
  };

  let rafId = 0;
  let lastRafAt = performance.now();
  let disposed = false;
  let hbWorker = null;
  let hbWorkerUrl = '';
  let hbInterval = 0;

  let clientState = null;
  let net = null;
  let recorderStats = { enabled: true, fights: 0, frames: 0 };
  let dispatchLatencyMs = 0;
  let view = auto.tick(null, cfg, Date.now(), () => {});

  // Состояние ввода / фокус окна (mousePriority — абсолютный переключатель в «Пульте»)
  let windowFocused = document.hasFocus();
  let drag = null;
  let panicHeld = false;
  let panicActiveDive = false;
  let lastFlickAt = 0;
  let lastRareKey = '';
  let rareAudioCtx = null;

  // Таймер фарма и Watchdog смены протокола
  let timerRunning = false;
  let timerEndAt = 0;
  let holeSeekUntil = 0;
  let lastHoleSteerAt = 0;
  let protoBadSince = 0;
  let protoStale = false;

  // Цифры урона, таймер воды/лавы, авто-скрин победы, Black Box и XP/мин
  const dmgNumbers = [];
  const prevHp = new Map();
  let lastWaterVal = NaN;
  let lastWaterAt = 0;
  let waterDrainPerSec = 0;
  let prevArenaKey = '';
  let prevMyWins = -1;
  let prevOppAlive = false;
  let prevOppId = '';

  const BLACKBOX_WINDOW_MS = 8000;
  const blackboxBuf = [];
  let lastDeathBox = null;
  let bbPrevAlive = null;
  let lastBbSampleAt = 0;

  let xpStats = {};
  let xpPrevVal = null;
  let xpPrevTier = null;
  let xpPrevAt = 0;
  let xpSaveAt = 0;
  let xpDirty = false;
  chrome.storage.local.get(hud.STATS_STORAGE_KEY).then((res) => {
    const raw = res?.[hud.STATS_STORAGE_KEY];
    if (raw && typeof raw === 'object') xpStats = raw;
  }).catch(() => {});

  const BIOME_NAMES = { land: 'Суша', arctic: 'Арктика', desert: 'Пустыня', ocean: 'Океан', volcano: 'Вулкан' };

  function getStatsBucket(tier, biome) {
    const k = `${tier || 1}:${biome || 'land'}`;
    if (!xpStats[k]) xpStats[k] = { xp: 0, sec: 0, deaths: 0 };
    return xpStats[k];
  }

  function flushXpStats(force = false) {
    if (!xpDirty) return;
    const now = Date.now();
    if (!force && now - xpSaveAt < 15000) return;
    xpSaveAt = now;
    xpDirty = false;
    try { chrome.storage.local.set({ [hud.STATS_STORAGE_KEY]: xpStats }).catch(() => {}); } catch { /* ignore */ }
  }

  function updateXpHint(tier) {
    const prefix = `${tier || 1}:`;
    let best = null;
    for (const [k, b] of Object.entries(xpStats)) {
      if (!k.startsWith(prefix) || b.sec < 10) continue;
      const xpPerMin = (b.xp / b.sec) * 60;
      const biome = k.slice(prefix.length);
      if (!best || xpPerMin > best.xpPerMin) best = { biome, xpPerMin, deaths: b.deaths || 0 };
    }
    if (typeof bestBiomeVal !== 'undefined' && bestBiomeVal) {
      if (best) {
        bestBiomeVal.textContent = `${BIOME_NAMES[best.biome] || best.biome}: ${Math.round(best.xpPerMin)} XP в минуту`;
        bestBiomeSub.textContent = `На этом тире, смертей: ${best.deaths}`;
      } else {
        bestBiomeVal.textContent = 'Собираю данные';
        bestBiomeSub.textContent = 'Появится через 10 секунд игры';
      }
    }
  }

  function classifyDeath(samples) {
    if (!samples.length) return 'unknown';
    const tail = samples.filter((s) => samples[samples.length - 1].t - s.t <= 1500);
    const last = samples[samples.length - 1];
    if (tail.some((s) => s.inArena && Number.isFinite(s.arenaWallGap) && s.arenaWallGap <= 32)) return 'wall';
    if (tail.some((s) => s.water <= 6)) return 'thirst';
    if (tail.some((s) => s.topThreatDist < 220)) return 'predator';
    if (tail.some((s) => s.shivering || s.sweating || s.burning)) return 'biome';
    const early = samples.find((s) => last.t - s.t <= 2600 && last.t - s.t >= 2000);
    // Большой укус при пустом списке угроз: нападавшего телеметрия не увидела.
    if (tail.some((s, i) => i > 0 && tail[i - 1].hp - s.hp >= 15)) return 'ambush';
    if (early && Math.hypot(last.x - early.x, last.y - early.y) < 25) return 'stuck';
    return 'unknown';
  }

  function trackBlackBoxAndXp(state) {
    const now = Date.now();
    if (!state?.connected) { bbPrevAlive = null; xpPrevVal = null; return; }
    const p = state.player;
    if (state.alive && p) {
      if (now - lastBbSampleAt >= 160) {
        lastBbSampleAt = now;
        const topT = state.threats?.[0];
        const a = state.arena;
        const wallGap = a?.isSelf ? Math.round(a.r - p.radius - Math.hypot(p.x - a.cx, p.y - a.cy)) : null;
        blackboxBuf.push({
          t: now,
          x: Math.round(p.x), y: Math.round(p.y),
          speed: Math.round(Math.hypot(p.vx || 0, p.vy || 0)),
          hp: Math.round(p.hp), water: Math.round(p.water),
          tier: p.tier, biome: state.biome || 'land',
          inArena: Boolean(a?.isSelf), arenaWallGap: wallGap,
          topThreatDist: topT ? Math.round(topT.distance) : 9999,
          topThreatSpecies: topT?.species || '',
          mode: view.plan?.mode || '',
          goal: view.plan?.focus?.label || '',
          near: (state.entities || [])
            .filter((e) => e.kind === 'player' || e.kind === 'predator' || e.kind === 'prey')
            .map((e) => ({ species: e.species, tier: e.tier, kind: e.kind, dist: Math.round(Math.hypot(e.x - p.x, e.y - p.y)) }))
            .sort((a, b) => a.dist - b.dist)
            .slice(0, 3),
          burning: Boolean(p.status?.burning),
          shivering: Boolean(p.status?.shivering),
          sweating: Boolean(p.status?.sweating)
        });
        while (blackboxBuf.length && now - blackboxBuf[0].t > BLACKBOX_WINDOW_MS) blackboxBuf.shift();
      }
      if (xpPrevVal !== null && xpPrevTier === p.tier && xpPrevAt > 0) {
        const dtSec = (now - xpPrevAt) / 1000;
        if (dtSec >= 0.25 && dtSec <= 5) {
          const b = getStatsBucket(p.tier, state.biome || 'land');
          b.sec += dtSec;
          if (p.xp > xpPrevVal) b.xp += (p.xp - xpPrevVal);
          xpDirty = true;
          xpPrevAt = now;
          xpPrevVal = p.xp;
          flushXpStats(false);
        }
      } else {
        xpPrevVal = p.xp;
        xpPrevTier = p.tier;
        xpPrevAt = now;
      }
      updateXpHint(p.tier);
    } else if (bbPrevAlive === true && !state.alive) {
      const cause = classifyDeath(blackboxBuf);
      const last = blackboxBuf[blackboxBuf.length - 1];
      lastDeathBox = {
        schemaVersion: 1,
        diedAt: new Date(now).toISOString(),
        cause,
        tier: last?.tier || xpPrevTier || 1,
        biome: last?.biome || 'land',
        samples: blackboxBuf.slice()
      };
      const b = getStatsBucket(lastDeathBox.tier, lastDeathBox.biome);
      b.deaths = (b.deaths || 0) + 1;
      xpDirty = true;
      flushXpStats(true);
      blackboxBuf.length = 0;
      xpPrevVal = null;
      xpPrevAt = 0;
    }
    bbPrevAlive = Boolean(state.alive);
  }

  // ---------------------------------------------------------------- Shadow DOM UI
  const host = document.createElement('div');
  host.id = HOST_ID;
  host.style.cssText = 'position:fixed;inset:0;z-index:2147483647;pointer-events:none;';
  const root = host.attachShadow({ mode: 'open' });
  const pageStyle = document.createElement('style');

  root.innerHTML = `
    <style>
      #mope-hud-root, #mope-hud-root * { box-sizing: border-box; margin: 0; padding: 0; }
      #mope-hud-root {
        position: fixed; inset: 0; pointer-events: none;
        font-family: 'Segoe UI Variable Text', 'Segoe UI', Inter, system-ui, sans-serif;
        font-size: 12.5px; line-height: 1.38; color: var(--text);
        --bg: #070616;
        --glass: rgba(14, 11, 38, 0.78);
        --card: rgba(19, 15, 52, 0.62);
        --rail: rgba(9, 7, 26, 0.84);
        --field: rgba(8, 6, 24, 0.72);
        --line: rgba(139, 92, 246, 0.26);
        --line-hi: rgba(56, 189, 248, 0.48);
        --text: #f3f6ff;
        --muted: #94a3c8;
        --cyan: #38bdf8;
        --violet: #a855f7;
        --pink: #ec4899;
        --leaf: #38bdf8;
        --berry: #fb7185;
        --water: #38bdf8;
        --amber: #f59e0b;
        --ink: #070616;
        --aurora-grad: linear-gradient(90deg, #38bdf8 0%, #a855f7 52%, #ec4899 100%);
      }
      #mope-hud-root [hidden] { display: none !important; }
      #mope-hud-root canvas { position: fixed; inset: 0; width: 100%; height: 100%; pointer-events: none; }
      #mope-hud-root button, #mope-hud-root input, #mope-hud-root select { font: inherit; color: inherit; }
      #mope-hud-root button { cursor: pointer; }
      #mope-hud-root :focus-visible { outline: 2px solid var(--cyan); outline-offset: 1px; }

      /* Компактная Aurora-пилюля в свёрнутом виде */
      #mope-hud-root .pill {
        position: fixed; top: 10px; left: 50%; transform: translateX(-50%); max-width: calc(100vw - 20px);
        display: flex; align-items: center; gap: 8px; padding: 5px 7px 5px 12px; border-radius: 999px;
        background:
          radial-gradient(circle at 12% 50%, rgba(56, 189, 248, 0.24), transparent 45%),
          radial-gradient(circle at 88% 50%, rgba(236, 72, 153, 0.22), transparent 45%),
          rgba(10, 8, 28, 0.90);
        border: 1px solid rgba(139, 92, 246, 0.42);
        box-shadow: 0 8px 28px rgba(0, 0, 0, 0.55), 0 0 18px rgba(139, 92, 246, 0.22);
        backdrop-filter: blur(12px);
        pointer-events: auto; cursor: pointer; user-select: none; white-space: nowrap;
      }
      #mope-hud-root .dot {
        width: 9px; height: 9px; border-radius: 50%; flex: none;
        background: var(--cyan); box-shadow: 0 0 10px rgba(56, 189, 248, 0.85);
      }
      #mope-hud-root .dot.warn { background: var(--amber); box-shadow: 0 0 10px rgba(245, 158, 11, 0.8); }
      #mope-hud-root .dot.off { background: var(--berry); box-shadow: 0 0 10px rgba(251, 113, 133, 0.8); }
      #mope-hud-root .pill-act { font-weight: 700; overflow: hidden; text-overflow: ellipsis; max-width: 240px; }
      #mope-hud-root .pill-meta { color: #c4b5fd; font-size: 11.5px; font-variant-numeric: tabular-nums; }
      #mope-hud-root .chip {
        border: 1px solid rgba(139, 92, 246, 0.34); border-radius: 999px; padding: 4px 10px;
        font-size: 11.5px; font-weight: 700;
        background: rgba(139, 92, 246, 0.16); color: var(--text); transition: background 0.15s, border-color 0.15s;
      }
      #mope-hud-root .chip:hover { background: rgba(139, 92, 246, 0.32); border-color: var(--line-hi); }
      #mope-hud-root .chip.hunt-near { background: rgba(236, 72, 153, 0.20); border-color: rgba(236, 72, 153, 0.45); color: #fbcfe8; }
      #mope-hud-root .chip.hunt-active { background: linear-gradient(90deg, #ec4899, #f43f5e); border-color: transparent; color: #fff; }

      /* Главная Aurora-панель (Nebula Flow) */
      #mope-hud-root .panel {
        position: fixed; width: 448px; max-width: calc(100vw - 16px); display: flex; flex-direction: column; overflow: hidden;
        background:
          radial-gradient(ellipse at 12% 0%, rgba(56, 189, 248, 0.22), transparent 46%),
          radial-gradient(ellipse at 92% 10%, rgba(236, 72, 153, 0.20), transparent 48%),
          radial-gradient(ellipse at 35% 100%, rgba(139, 92, 246, 0.26), transparent 52%),
          rgba(7, 6, 22, 0.94);
        border: 1px solid rgba(139, 92, 246, 0.38);
        border-radius: 18px;
        box-shadow: 0 22px 60px rgba(0, 0, 0, 0.65), 0 0 32px rgba(139, 92, 246, 0.18), inset 0 1px 0 rgba(255, 255, 255, 0.08);
        backdrop-filter: blur(16px);
        pointer-events: auto; user-select: none;
      }
      #mope-hud-root .hdr {
        display: flex; align-items: center; gap: 10px; padding: 11px 12px 11px 15px;
        cursor: move; touch-action: none; border-bottom: 1px solid var(--line);
        background: linear-gradient(180deg, rgba(139, 92, 246, 0.10), transparent);
      }
      #mope-hud-root .hdr-text { flex: 1; min-width: 0; }
      #mope-hud-root .hdr-brand {
        font-size: 10.5px; font-weight: 800; letter-spacing: 0.6px; text-transform: uppercase;
        background: var(--aurora-grad); -webkit-background-clip: text; background-clip: text; color: transparent;
      }
      #mope-hud-root .hdr-act { font-weight: 800; font-size: 13.5px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      #mope-hud-root .hdr-meta { font-size: 11px; color: var(--muted); font-variant-numeric: tabular-nums; }
      #mope-hud-root .hdr.danger .hdr-act { color: #fda4af; }
      #mope-hud-root .hdr.warn .hdr-act { color: #fcd34d; }
      #mope-hud-root .master {
        border: 0; border-radius: 10px; padding: 7px 12px; font-weight: 800; font-size: 11.5px; color: #fff;
        background: var(--aurora-grad); box-shadow: 0 4px 14px rgba(168, 85, 247, 0.45);
        transition: filter 0.15s;
      }
      #mope-hud-root .master:hover { filter: brightness(1.12); }
      #mope-hud-root .master.off {
        background: linear-gradient(90deg, #be123c, #e11d48); box-shadow: 0 4px 14px rgba(225, 29, 72, 0.35);
      }
      #mope-hud-root .fold {
        width: 30px; height: 30px; border: 1px solid var(--line); border-radius: 10px;
        background: rgba(139, 92, 246, 0.14); font-weight: 800; color: #e2e8f0;
      }
      #mope-hud-root .fold:hover { background: rgba(139, 92, 246, 0.30); border-color: var(--line-hi); }

      /* Левая навигационная рейка (4 чистые вкладки) */
      #mope-hud-root .body { display: grid; grid-template-columns: 118px 1fr; min-height: 0; flex: 1; }
      #mope-hud-root .rail {
        background: var(--rail); border-right: 1px solid var(--line);
        padding: 10px 7px; display: flex; flex-direction: column; gap: 5px; overflow-y: auto; scrollbar-width: none;
      }
      #mope-hud-root .rail button {
        display: flex; align-items: center; gap: 9px; padding: 9px 10px; border: 1px solid transparent; border-radius: 11px;
        background: transparent; color: var(--muted); font-size: 12px; font-weight: 700; text-align: left;
        transition: background 0.15s, color 0.15s, border-color 0.15s, box-shadow 0.15s;
      }
      #mope-hud-root .rail button:hover { color: var(--text); background: rgba(139, 92, 246, 0.12); }
      #mope-hud-root .rail button[aria-selected="true"] {
        background: linear-gradient(135deg, rgba(56, 189, 248, 0.18), rgba(168, 85, 247, 0.24), rgba(236, 72, 153, 0.14));
        border-color: rgba(168, 85, 247, 0.52); color: #fff;
        box-shadow: 0 0 16px rgba(139, 92, 246, 0.22);
      }
      #mope-hud-root .rail svg { width: 16px; height: 16px; flex: none; fill: none; stroke: currentColor; stroke-width: 2; stroke-linecap: round; stroke-linejoin: round; }
      #mope-hud-root .rail button[aria-selected="true"] svg { color: var(--cyan); filter: drop-shadow(0 0 6px rgba(56, 189, 248, 0.7)); }

      #mope-hud-root .content {
        height: 452px; max-height: 100%; overflow-y: auto; padding: 12px 13px 16px;
        scrollbar-width: thin; scrollbar-color: rgba(139, 92, 246, 0.35) transparent;
      }
      #mope-hud-root .page { display: flex; flex-direction: column; gap: 11px; }
      #mope-hud-root .group {
        display: flex; flex-direction: column; gap: 9px;
        background: var(--card); border: 1px solid var(--line); border-radius: 14px; padding: 11px 12px;
        box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.05);
      }
      #mope-hud-root .group-title {
        font-size: 12.5px; font-weight: 800; letter-spacing: 0.2px;
        background: linear-gradient(90deg, #e0f2fe, #e9d5ff); -webkit-background-clip: text; background-clip: text; color: transparent;
      }
      #mope-hud-root .note { font-size: 11px; color: var(--muted); line-height: 1.35; }

      /* KPI-плитки в стиле Nebula Flow */
      #mope-hud-root .kpi-grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 7px; }
      #mope-hud-root .kpi {
        background: linear-gradient(145deg, rgba(56, 189, 248, 0.10), rgba(139, 92, 246, 0.14));
        border: 1px solid rgba(139, 92, 246, 0.34); border-radius: 12px; padding: 8px 9px;
      }
      #mope-hud-root .kpi-val {
        font-size: 15px; font-weight: 800; font-variant-numeric: tabular-nums;
        background: var(--aurora-grad); -webkit-background-clip: text; background-clip: text; color: transparent;
        white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
      }
      #mope-hud-root .kpi-lbl { font-size: 10.5px; color: var(--muted); margin-top: 2px; }

      /* Полосы HP/Вода */
      #mope-hud-root .bars { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
      #mope-hud-root .bar-head { display: flex; justify-content: space-between; font-size: 11.5px; font-weight: 700; margin-bottom: 4px; font-variant-numeric: tabular-nums; }
      #mope-hud-root .bar { height: 7px; border-radius: 999px; background: var(--field); border: 1px solid rgba(139, 92, 246, 0.2); overflow: hidden; }
      #mope-hud-root .bar i { display: block; height: 100%; width: 0; border-radius: 999px; background: linear-gradient(90deg, #38bdf8, #a855f7); transition: width 0.25s; }
      #mope-hud-root .bar i.low { background: linear-gradient(90deg, #f43f5e, #fb7185); }
      #mope-hud-root .bar i.water { background: linear-gradient(90deg, #0ea5e9, #38bdf8, #818cf8); }

      /* Сегментированные кнопки */
      #mope-hud-root .seg {
        display: flex; gap: 3px; padding: 3px; border-radius: 11px;
        background: var(--field); border: 1px solid rgba(139, 92, 246, 0.22);
      }
      #mope-hud-root .seg button {
        flex: 1; min-width: 0; border: 0; border-radius: 8px; padding: 6px 4px;
        background: transparent; color: var(--muted); font-size: 11.5px; font-weight: 700; transition: all 0.15s;
      }
      #mope-hud-root .seg button:hover { color: var(--text); }
      #mope-hud-root .seg button[aria-pressed="true"] {
        background: var(--aurora-grad); color: #fff; box-shadow: 0 2px 10px rgba(168, 85, 247, 0.4);
      }
      #mope-hud-root .seg.hunt button[aria-pressed="true"] { background: linear-gradient(90deg, #ec4899, #f43f5e); color: #fff; }
      #mope-hud-root .seg button[data-v="off"][aria-pressed="true"] { background: rgba(148, 163, 184, 0.26); color: #fff; box-shadow: none; }

      /* Переключатели + явные бейджи зависимостей */
      #mope-hud-root .row { display: flex; align-items: center; justify-content: space-between; gap: 10px; min-height: 26px; transition: opacity 0.15s; }
      #mope-hud-root label.row { cursor: pointer; }
      #mope-hud-root .lbl-col { display: flex; flex-direction: column; min-width: 0; }
      #mope-hud-root .dep-badge {
        display: inline-block; width: fit-content; margin-top: 2px; padding: 1px 6px; border-radius: 999px;
        font-size: 10px; font-weight: 700; color: #fbcfe8;
        background: rgba(236, 72, 153, 0.18); border: 1px solid rgba(236, 72, 153, 0.42);
      }
      #mope-hud-root .is-locked { opacity: 0.48; }
      #mope-hud-root .is-locked input, #mope-hud-root .is-locked select, #mope-hud-root .is-locked button { pointer-events: none; }

      #mope-hud-root .sw { position: relative; width: 38px; height: 22px; flex: none; }
      #mope-hud-root .sw input { position: absolute; inset: 0; width: 100%; height: 100%; opacity: 0; cursor: pointer; }
      #mope-hud-root .sw span {
        position: absolute; inset: 0; border-radius: 999px;
        background: rgba(148, 163, 184, 0.2); border: 1px solid rgba(139, 92, 246, 0.28);
        transition: background 0.18s, box-shadow 0.18s; pointer-events: none;
      }
      #mope-hud-root .sw span::after {
        content: ''; position: absolute; top: 2px; left: 2px; width: 16px; height: 16px;
        border-radius: 50%; background: #e2e8f0; transition: transform 0.18s;
      }
      #mope-hud-root .sw input:checked + span {
        background: var(--aurora-grad); border-color: transparent; box-shadow: 0 0 12px rgba(168, 85, 247, 0.55);
      }
      #mope-hud-root .sw input:checked + span::after { transform: translateX(16px); background: #fff; }

      #mope-hud-root .field { display: flex; flex-direction: column; gap: 5px; transition: opacity 0.15s; }
      #mope-hud-root .field-head { display: flex; justify-content: space-between; gap: 8px; }
      #mope-hud-root .field-head b { font-variant-numeric: tabular-nums; color: #7dd3fc; }
      #mope-hud-root .ends { display: flex; justify-content: space-between; font-size: 10.5px; color: var(--muted); }
      #mope-hud-root input[type="range"] { width: 100%; height: 18px; accent-color: #a855f7; cursor: pointer; background: transparent; }
      #mope-hud-root input[type="text"], #mope-hud-root input[type="number"], #mope-hud-root select {
        width: 100%; padding: 7px 10px; border-radius: 10px;
        border: 1px solid var(--line); background: var(--field); color: var(--text); font-size: 12px;
      }
      #mope-hud-root input:focus, #mope-hud-root select:focus { border-color: var(--line-hi); outline: none; }
      #mope-hud-root select option { background: #0c0a24; color: #f3f6ff; }
      #mope-hud-root input[type="color"] { width: 38px; height: 32px; padding: 3px; border-radius: 10px; border: 1px solid var(--line); background: var(--field); cursor: pointer; flex: none; }
      #mope-hud-root ::placeholder { color: #64748b; }

      #mope-hud-root .btns { display: grid; grid-template-columns: 1fr 1fr; gap: 7px; }
      #mope-hud-root .btn {
        border: 1px solid rgba(139, 92, 246, 0.36); border-radius: 10px; padding: 8px 10px;
        font-size: 12px; font-weight: 700; color: #f3f6ff;
        background: linear-gradient(135deg, rgba(56, 189, 248, 0.18), rgba(139, 92, 246, 0.24));
        transition: filter 0.15s, border-color 0.15s;
      }
      #mope-hud-root .btn:hover { filter: brightness(1.15); border-color: var(--line-hi); }
      #mope-hud-root .btn.stop { background: rgba(244, 63, 94, 0.24); border-color: rgba(244, 63, 94, 0.48); color: #fecdd3; }
      #mope-hud-root .clock { font-size: 19px; font-weight: 800; font-variant-numeric: tabular-nums; color: #7dd3fc; }

      #mope-hud-root .keys { display: grid; grid-template-columns: auto 1fr; gap: 6px 10px; align-items: center; font-size: 12px; }
      #mope-hud-root kbd {
        font: inherit; font-weight: 800; font-size: 11px; padding: 2px 8px; border-radius: 7px;
        background: rgba(139, 92, 246, 0.22); border: 1px solid rgba(139, 92, 246, 0.4); color: #e9d5ff; text-align: center;
      }
      #mope-hud-root .kv { display: flex; justify-content: space-between; gap: 10px; font-size: 11.5px; color: var(--muted); font-variant-numeric: tabular-nums; }
      #mope-hud-root .kv span:last-child { color: var(--text); text-align: right; overflow-wrap: anywhere; }
      #mope-hud-root .opp-list { display: flex; flex-direction: column; gap: 5px; max-height: 150px; overflow-y: auto; }
      #mope-hud-root .opp-item {
        display: flex; justify-content: space-between; align-items: center; gap: 8px;
        padding: 6px 8px; border-radius: 9px; background: rgba(8, 6, 24, 0.65); border: 1px solid rgba(139, 92, 246, 0.2);
        font-size: 11.5px;
      }
      #mope-hud-root .opp-tag {
        font-size: 10px; font-weight: 700; padding: 2px 6px; border-radius: 999px;
        background: rgba(56, 189, 248, 0.16); color: #7dd3fc;
      }
      #mope-hud-root .opp-tag.passive { background: rgba(236, 72, 153, 0.20); color: #fbcfe8; }

      #mope-hud-root .toast {
        position: fixed; left: 50%; bottom: 84px; transform: translate(-50%, 8px); opacity: 0; transition: opacity 0.16s, transform 0.16s;
        padding: 10px 18px; border-radius: 14px;
        background: rgba(10, 8, 28, 0.94); border: 1px solid rgba(168, 85, 247, 0.5);
        box-shadow: 0 10px 30px rgba(0, 0, 0, 0.55), 0 0 20px rgba(168, 85, 247, 0.25);
        font-size: 14px; font-weight: 800;
      }
      #mope-hud-root .toast.on { opacity: 1; transform: translate(-50%, 0); }
      #mope-hud-root.weak .panel, #mope-hud-root.weak .pill { box-shadow: none; backdrop-filter: none; }
      #mope-hud-root.weak * { transition: none !important; }
      @media (prefers-reduced-motion: reduce) { #mope-hud-root * { transition: none !important; } }
      @media (max-width: 460px) { #mope-hud-root .body { grid-template-columns: 48px 1fr; } #mope-hud-root .rail button span { display: none; } }
    </style>

    <div id="mope-hud-root">
      <canvas></canvas>

      <div class="pill" data-el="pill" title="Клик — открыть меню (Insert)">
        <span class="dot" data-el="pillDot"></span>
        <span class="pill-act" data-el="pillAct">–</span>
        <span class="pill-meta" data-el="pillMeta"></span>
        <button class="chip" type="button" data-act="pill-hunt" title="Охота на мелких"></button>
        <button class="chip" type="button" data-act="pill-master">F8</button>
      </div>

      <section class="panel" data-el="panel" aria-label="Mope HUD">
        <div class="hdr" data-el="hdr">
          <span class="dot" data-el="dot"></span>
          <div class="hdr-text">
            <div class="hdr-brand">Mope Aurora · v8.4</div>
            <div class="hdr-act" data-el="act">Жду данные</div>
            <div class="hdr-meta" data-el="meta"></div>
          </div>
          <button class="master" type="button" data-act="master"></button>
          <button class="fold" type="button" data-act="collapse" title="Свернуть (Insert)" aria-label="Свернуть меню">–</button>
        </div>
        <div class="body">
          <div class="rail" data-el="rail" role="tablist" aria-orientation="vertical" aria-label="Разделы"></div>
          <div class="content" data-el="content"></div>
        </div>
      </section>
      <div class="toast" data-el="toast" role="status"></div>
    </div>
  `;

  const $ = (sel) => root.querySelector(sel);
  const rootWrap = root.getElementById('mope-hud-root');
  const canvas = $('canvas');
  const ctx = canvas.getContext('2d');
  const pillEl = $('[data-el="pill"]');
  const pillDot = $('[data-el="pillDot"]');
  const pillAct = $('[data-el="pillAct"]');
  const pillMeta = $('[data-el="pillMeta"]');
  const pillHunt = $('[data-act="pill-hunt"]');
  const pillMaster = $('[data-act="pill-master"]');
  const panelEl = $('[data-el="panel"]');
  const dragHdr = $('[data-el="hdr"]');
  const connDot = $('[data-el="dot"]');
  const statusAct = $('[data-el="act"]');
  const statusMeta = $('[data-el="meta"]');
  const masterBtn = $('[data-act="master"]');
  const railEl = $('[data-el="rail"]');
  const contentEl = $('[data-el="content"]');
  const toastEl = $('[data-el="toast"]');

  // ---------------------------------------------------------------- Элементы меню, привязанные к ключам настроек
  const toggles = {};
  const sliders = {};
  const textInputs = {};
  const selects = {};
  const segs = [];
  const pages = {};
  const railButtons = {};
  const ctrlWraps = {};
  function registerCtrlWrap(key, wrap, badge) {
    if (!key) return;
    if (!ctrlWraps[key]) ctrlWraps[key] = [];
    ctrlWraps[key].push({ wrap, badge });
  }
  function setCtrlLock(key, locked, reason) {
    const list = ctrlWraps[key];
    if (!list) return;
    for (const item of list) {
      item.wrap.classList.toggle('is-locked', Boolean(locked));
      if (item.badge) {
        item.badge.hidden = !locked || !reason;
        if (reason) item.badge.textContent = reason;
      }
      for (const el of item.wrap.querySelectorAll('input, select, button')) el.disabled = Boolean(locked);
    }
  }

  function mk(tag, cls, text) {
    const el = document.createElement(tag);
    if (cls) el.className = cls;
    if (text !== undefined) el.textContent = text;
    return el;
  }

  function mkBtn(text, onClick, cls = 'btn') {
    const b = mk('button', cls, text);
    b.type = 'button';
    b.addEventListener('click', () => { onClick(); b.blur(); });
    return b;
  }

  function addGroup(page, title, note) {
    const g = mk('div', 'group');
    if (title) g.append(mk('div', 'group-title', title));
    if (note) g.append(mk('div', 'note', note));
    page.append(g);
    return g;
  }

  function addToggle(parent, key, label, onChange) {
    const row = mk('label', 'row');
    const lblCol = mk('span', 'lbl-col');
    const badge = mk('span', 'dep-badge');
    badge.hidden = true;
    lblCol.append(mk('span', '', label), badge);
    const sw = mk('span', 'sw');
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.addEventListener('change', () => {
      update({ [key]: input.checked });
      onChange?.(input.checked);
    });
    sw.append(input, mk('span'));
    row.append(lblCol, sw);
    parent.append(row);
    toggles[key] = input;
    registerCtrlWrap(key, row, badge);
  }

  function addSlider(parent, key, label, min, max, unit, ends) {
    const box = mk('label', 'field');
    const head = mk('div', 'field-head');
    const valEl = mk('b');
    head.append(mk('span', '', label), valEl);
    const input = document.createElement('input');
    input.type = 'range';
    input.min = String(min);
    input.max = String(max);
    input.addEventListener('input', () => update({ [key]: Number(input.value) }));
    input.addEventListener('change', () => input.blur());
    box.append(head, input);
    if (ends) {
      const e = mk('div', 'ends');
      e.append(mk('span', '', ends[0]), mk('span', '', ends[1]));
      box.append(e);
    }
    const badge = mk('span', 'dep-badge');
    badge.hidden = true;
    box.append(badge);
    parent.append(box);
    sliders[key] = { input, valEl, unit };
    registerCtrlWrap(key, box, badge);
  }

  function addText(parent, key, label, placeholder, maxLen = 160) {
    const box = mk('label', 'field');
    box.append(mk('span', '', label));
    const input = document.createElement('input');
    input.type = 'text';
    input.maxLength = maxLen;
    input.placeholder = placeholder;
    input.addEventListener('input', () => update({ [key]: input.value }));
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') input.blur(); });
    box.append(input);
    parent.append(box);
    textInputs[key] = input;
  }

  function addSelect(parent, key, label, options, toPatch) {
    const box = mk('label', 'field');
    if (label) box.append(mk('span', '', label));
    const sel = document.createElement('select');
    for (const [id, text] of options) sel.add(new Option(text, id));
    sel.addEventListener('change', () => {
      update(toPatch ? toPatch(sel.value) : { [key]: sel.value });
      sel.blur();
    });
    box.append(sel);
    const badge = mk('span', 'dep-badge');
    badge.hidden = true;
    box.append(badge);
    parent.append(box);
    selects[key] = sel;
    registerCtrlWrap(key, box, badge);
  }

  function addSeg(parent, key, options, opts = {}) {
    const seg = mk('div', `seg${opts.cls ? ` ${opts.cls}` : ''}`);
    seg.setAttribute('role', 'group');
    if (opts.label) seg.setAttribute('aria-label', opts.label);
    const buttons = new Map();
    for (const [value, text] of options) {
      const b = mkBtn(text, () => (opts.onPick ? opts.onPick(value) : update({ [key]: value })), '');
      b.dataset.v = String(value);
      seg.append(b);
      buttons.set(value, b);
    }
    parent.append(seg);
    segs.push({ key, buttons });
  }

  function addKv(parent, label) {
    const row = mk('div', 'kv');
    const v = mk('span', '', '–');
    row.append(mk('span', '', label), v);
    parent.append(row);
    return v;
  }

  function addBar(parent, cls) {
    const box = mk('div');
    const head = mk('div', 'bar-head');
    const name = mk('span');
    const value = mk('span');
    head.append(name, value);
    const bar = mk('div', 'bar');
    const fill = mk('i', cls);
    bar.append(fill);
    box.append(head, bar);
    parent.append(box);
    return { name, value, fill };
  }

  // 4 логичных раздела вместо 9 разрозненных вкладок
  const SECTIONS = [
    ['home', '1v1 и Бой', '<path d="M4 4l12 12M20 4L8 16"/><path d="M4 20l4-4M20 20l-4-4"/>'],
    ['world', 'Фарм и Мир', '<path d="M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z"/><path d="M9 12l2 2 4-4"/>'],
    ['learn', 'Обучение', '<path d="M12 2a7 7 0 0 0-4 12.7V18h8v-3.3A7 7 0 0 0 12 2z"/><path d="M9 21h6"/>'],
    ['system', 'Система', '<path d="M4 7h9M19 7h1M4 17h1M11 17h9"/><circle cx="16" cy="7" r="3"/><circle cx="8" cy="17" r="3"/>']
  ];
  for (const [id, label, icon] of SECTIONS) {
    const b = mk('button');
    b.type = 'button';
    b.setAttribute('role', 'tab');
    b.title = label;
    b.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true">${icon}</svg><span>${label}</span>`;
    b.addEventListener('click', () => { update({ panelTab: id }); contentEl.scrollTop = 0; b.blur(); });
    railEl.append(b);
    railButtons[id] = b;
    const page = mk('div', 'page');
    page.setAttribute('role', 'tabpanel');
    page.setAttribute('aria-label', label);
    contentEl.append(page);
    pages[id] = page;
  }

  const HUNT_LABELS = { off: 'Не трогать', near: 'Попутно', active: 'Активно' };
  const HUNT_OPTIONS = Object.entries(HUNT_LABELS);
  const HUNT_NOTES = {
    off: 'Бот ест только еду и живность без игрока: уток, лягушек, пчёл.',
    near: 'Кусает мелких не дальше 300 px, если это выгоднее ближайшей кучи еды.',
    active: 'Преследует всех, кто меньше, в радиусе охоты. Еда на втором месте.'
  };
  const huntNotes = [];

  // ---- Вкладка 1: 1v1 и Бой (Пульт + Арена + 1v1 мир)
  {
    const gKpi = addGroup(pages.home, 'Телеметрия боя');
    const kpiGrid = mk('div', 'kpi-grid');
    const mkKpi = (lbl) => {
      const box = mk('div', 'kpi');
      const v = mk('div', 'kpi-val', '–');
      box.append(v, mk('div', 'kpi-lbl', lbl));
      kpiGrid.append(box);
      return v;
    };
    var kpiMacro = mkKpi('Макро-фаза');
    var kpiOpp = mkKpi('Стиль врага');
    var kpiDelay = mkKpi('Лаг / Lead');
    gKpi.append(kpiGrid);
    const bars = mk('div', 'bars');
    gKpi.append(bars);
    var hpBar = addBar(bars, '');
    var waterBar = addBar(bars, 'water');

    const gm = addGroup(pages.home, 'Главный режим');
    addSeg(gm, 'botMode', Object.entries(hud.MODES), {
      label: 'Режим бота',
      onPick: (id) => {
        holeSeekUntil = 0;
        if (id === 'off') releaseInput(true);
        update({ botMode: id });
      }
    });
    addToggle(gm, 'mousePriority', 'Приоритет мыши (ручной контроль)', (on) => {
      if (on) {
        holeSeekUntil = 0;
        endPanicHole();
        releaseInput(false);
      }
    });
    gm.append(mk('div', 'note', 'Приоритет мыши полностью глушит авто-руль во всех режимах (включая 1v1 арену).'));

    const ga = addGroup(pages.home, '1v1 Арена (Решатель v8.4)');
    addToggle(ga, 'arenaSolverEnabled', 'Бот дерётся в 1v1 сам');
    addSeg(ga, 'arenaStyle', [['auto', 'Авто'], ['aggressive', 'Атака'], ['balanced', 'Баланс'], ['defensive', 'Защита']], { label: 'Стиль боя' });
    addSeg(ga, 'powerMode', [['legit', 'Человек'], ['rage', 'Бог']], { label: 'Мощность' });
    addToggle(ga, 'arenaAssistOverlay', 'Зона укуса и хвост врага');
    addToggle(ga, 'arenaCleanMask', 'Затемнять всё вне арены');
    addToggle(ga, 'arenaDamageNumbers', 'Цифры урона');
    addToggle(ga, 'arenaAutoScreenshot', 'Снимок экрана при победе');
    addToggle(ga, 'autoGl', 'Писать gl в начале');
    addToggle(ga, 'autoGg', 'Писать gg в конце');
    const boxWins = mk('label', 'field');
    boxWins.append(mk('span', '', 'Отказывать, если побед больше (0 = всем)'));
    var maxWinsInput = document.createElement('input');
    maxWinsInput.type = 'number';
    maxWinsInput.min = '0';
    maxWinsInput.max = '9999';
    maxWinsInput.addEventListener('change', () => {
      update({ arenaMaxWins: Number(maxWinsInput.value) || 0 });
      maxWinsInput.blur();
    });
    boxWins.append(maxWinsInput);
    ga.append(boxWins);
    addText(ga, 'arenaBlacklist', 'Чёрный список вызовов', 'Ники через запятую');

    const gw1 = addGroup(pages.home, '1v1 в открытом мире (Open PvP)');
    addToggle(gw1, 'selfDefensePvp', 'Самооборона в режиме Фарм');
    addToggle(gw1, 'worldAutoDive', 'Защитный нырок (X)');
    addSeg(gw1, 'worldTrick', [['off', 'Выкл'], ['moonwalk', 'Мунволк'], ['spin', 'Спин'], ['feint', 'Финт'], ['zigzag', 'Зигзаг']], { label: 'Трюк' });
    const tBtns = mk('div', 'btns');
    tBtns.append(mkBtn('Сбросить цель (R)', () => { auto.setManualLock?.(''); toast('Захват цели снят'); }));
    gw1.append(tBtns);
  }

  // ---- Вкладка 2: Фарм и Мир (База + Фарм уток + 2 режима автоэволюции)
  {
    const gf = addGroup(pages.world, 'Фарм Turbo (База и Утки)');
    addToggle(gf, 'duckFarm', 'Фарм уток (только это озеро)');
    addToggle(gf, 'useBoost', 'Рывок к жирной еде и в бою (Space)');
    addToggle(gf, 'combatAutoAbility', 'Фарм-абилки и атака (W)');
    addSeg(gf, 'huntSmaller', HUNT_OPTIONS, { cls: 'hunt', label: 'Охота на мелких' });
    huntNotes.push(gf.appendChild(mk('div', 'note')));
    addText(gf, 'friendsList', 'Друзья (не трогать)', 'Ники через запятую', 140);

    const gs = addGroup(pages.world, 'Защита и вода');
    addSlider(gs, 'evadeDist', 'Убегать от хищника ближе', 150, 600, ' px');
    addToggle(gs, 'useHoles', 'Прятаться в норах');
    addToggle(gs, 'useDive', 'Нырять (X)');
    addSlider(gs, 'waterSeek', 'Идти пить, если меньше', 25, 75, '%');

    const ge = addGroup(pages.world, 'Авто-эволюция и респавн');
    addToggle(ge, 'autoEvolve', 'Авто-эволюция');
    addSeg(ge, 'evolutionPath', [
      ['own_biome', 'Свой биом'],
      ['adaptive', 'Адаптивный']
    ], {
      label: 'Режим развития',
      onPick: (path) => update({ evolutionPath: path === 'adaptive' ? 'adaptive' : 'own_biome', targetBiome: 'auto' })
    });
    ge.append(mk('div', 'note', 'Свой биом — эволюция только здесь. Адаптивный — самый быстрый набор XP на текущем тире, без перегона в пустыню.'));
    addToggle(ge, 'autoEvolveRare', 'Брать редкую форму первой');
    addToggle(ge, 'rareAlertSound', 'Звук при редкой форме');
    addToggle(ge, 'autoRespawn', 'Авто-респавн после смерти');
  }

  // ---- Вкладка 3: Обучение и Записи (Recorder v2 + Память соперников)
  {
    const gl = addGroup(pages.learn, 'Кросс-матчевая память соперников');
    const lGrid = mk('div', 'kpi-grid');
    const mkLKpi = (lbl) => {
      const box = mk('div', 'kpi');
      const v = mk('div', 'kpi-val', '0');
      box.append(v, mk('div', 'kpi-lbl', lbl));
      lGrid.append(box);
      return v;
    };
    var learnOppsVal = mkLKpi('Врагов в базе');
    var learnFightsVal = mkLKpi('Боёв учтено');
    var learnWlVal = mkLKpi('W / L');
    gl.append(lGrid);
    var oppListEl = mk('div', 'opp-list');
    oppListEl.append(mk('div', 'note', 'После первого боя здесь появятся профили соперников (пассивный/агрессивный).'));
    gl.append(oppListEl);

    const gr = addGroup(pages.learn, 'Рекордер боёв v2 (для самообучения)');
    addToggle(gr, 'arenaRecorderEnabled', 'Записывать бои с телеметрией v2');
    var recCounter = mk('div', 'note', '0 боёв, 0 кадров');
    const rBtns = mk('div', 'btns');
    rBtns.append(
      mkBtn('Скачать fights.json', () => document.dispatchEvent(new CustomEvent('mope-hud:recorder-export'))),
      mkBtn('Очистить записи', () => {
        document.dispatchEvent(new CustomEvent('mope-hud:recorder-clear'));
        recorderStats = { ...recorderStats, fights: 0, frames: 0 };
        recCounter.textContent = '0 боёв, 0 кадров';
      }, 'btn stop')
    );
    gr.append(recCounter, rBtns, mk('div', 'note', 'Для дообучения на свежих записях запусти: node mope-solver/self-learn.js --file fights.json'));
    var switchesRow = addKv(gr, 'Смен цели за минуту');
  }

  // ---- Вкладка 4: Экран и Система (View + System)
  const VIEW_KEYS = ['showFarmPath', 'threatOverlay', 'threatShowArrows', 'threatShowBanner', 'threatShowLines', 'drawTopFood', 'showWorldBounds', 'waterTimer', 'dangerVignette'];
  const VIEW_PRESETS = {
    clean: ['showFarmPath', 'threatShowBanner', 'dangerVignette'],
    normal: ['showFarmPath', 'threatOverlay', 'threatShowArrows', 'threatShowBanner', 'waterTimer', 'dangerVignette'],
    all: VIEW_KEYS
  };
  const currentViewPreset = () => Object.keys(VIEW_PRESETS)
    .find((id) => VIEW_KEYS.every((k) => Boolean(cfg[k]) === VIEW_PRESETS[id].includes(k))) || '';
  {
    const gv = addGroup(pages.system, 'Подсказки поверх игры');
    addSeg(gv, () => currentViewPreset(), [['clean', 'Минимум'], ['normal', 'Обычно'], ['all', 'Всё']], {
      label: 'Набор подсказок',
      onPick: (id) => update(Object.fromEntries(VIEW_KEYS.map((k) => [k, VIEW_PRESETS[id].includes(k)])))
    });
    addToggle(gv, 'showFarmPath', 'Маршрут к цели');
    addToggle(gv, 'threatOverlay', 'Подсветка хищников');
    addToggle(gv, 'threatShowArrows', 'Стрелки на хищников за экраном');
    addToggle(gv, 'threatShowBanner', 'Надпись об угрозе');
    addToggle(gv, 'threatShowLines', 'Линии к хищникам');
    addToggle(gv, 'drawTopFood', 'Самая ценная еда');
    addToggle(gv, 'showWorldBounds', 'Границы биомов');
    addToggle(gv, 'waterTimer', 'Таймер воды');
    addToggle(gv, 'dangerVignette', 'Виньетка при низком HP');
    addText(gv, 'watchlist', 'Радар игроков (стрелка + звук)', 'Ники или теги через запятую');

    const gc = addGroup(pages.system, 'Прицел и внешний вид');
    addSeg(gc, 'crosshairStyle', [['off', 'Нет'], ['dot', 'Точка'], ['cross', 'Крест']], {
      label: 'Прицел', onPick: (v) => update({ crosshairStyle: v, crosshair: v !== 'off' })
    });
    const rowC = mk('label', 'row');
    var crossColor = document.createElement('input');
    crossColor.type = 'color';
    crossColor.addEventListener('input', () => update({ crosshairColor: crossColor.value }));
    rowC.append(mk('span', '', 'Цвет прицела'), crossColor);
    gc.append(rowC);
    addSlider(gc, 'crosshairSize', 'Размер прицела', 6, 28, ' px');
    addSlider(gc, 'panelOpacity', 'Непрозрачность панели', 45, 100, '%');
    addToggle(gc, 'weakPcMode', 'Режим слабого ПК (без blur)');

    const gSys = addGroup(pages.system, 'Фон и горячие клавиши');
    addToggle(gSys, 'backgroundFarm', 'Работать в неактивной вкладке');
    addToggle(gSys, 'autoReconnect', 'Переподключаться в фоне');
    const keys = mk('div', 'keys');
    for (const [k, text] of [
      ['F8', 'Master Вкл / Выкл'], ['Insert', 'свернуть меню'], ['H', 'переключить охоту'],
      ['Q', 'резкий разворот 180°'], ['E', 'держать: в нору / нырнуть'], ['C', 'держать: мунволк-отход'],
      ['R', 'захват цели в 1v1 мир'], ['Y / N', 'принять / отклонить вызов'], ['1–4', 'выбрать эволюцию']
    ]) keys.append(mk('kbd', '', k), mk('span', '', text));
    gSys.append(keys);

    const gb = addGroup(pages.system, 'Экспорт / сброс');
    const impCfgInput = document.createElement('input');
    impCfgInput.type = 'file';
    impCfgInput.accept = '.json,application/json';
    impCfgInput.hidden = true;
    impCfgInput.addEventListener('change', () => {
      const f = impCfgInput.files?.[0];
      if (!f) return;
      f.text().then((text) => {
        const parsed = JSON.parse(text);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not a config');
        update(parsed);
        toast('Настройки загружены');
      }).catch(() => toast('Это не файл настроек'));
      impCfgInput.value = '';
    });
    const btns = mk('div', 'btns');
    btns.append(
      mkBtn('Чёрный ящик', () => document.dispatchEvent(new CustomEvent('mope-hud:blackbox-export'))),
      mkBtn('Сохранить конфиг', () => downloadJson(`mope-hud-config-${Date.now()}.json`, cfg)),
      mkBtn('Загрузить конфиг', () => impCfgInput.click()),
      mkBtn('Сбросить всё', () => {
        stopFarmTimer();
        update({ ...hud.DEFAULTS, panelTab: 'system', panelPos: { ...cfg.panelPos } });
        toast('Настройки сброшены');
      }, 'btn stop')
    );
    gb.append(btns, impCfgInput);

    const gd = addGroup(pages.system, 'Диагностика');
    var dbg = {
      pos: addKv(gd, 'Место'),
      bridge: addKv(gd, 'Связь с игрой'),
      host: addKv(gd, 'Сервер, задержка'),
      rate: addKv(gd, 'Пакеты вх / исх'),
      inOps: addKv(gd, 'Последние вх'),
      outOps: addKv(gd, 'Последние исх'),
      parseErr: addKv(gd, 'Ошибки разбора'),
      input: addKv(gd, 'Задержка ввода'),
      solver: addKv(gd, 'Расчёт арены'),
      heartbeat: addKv(gd, 'Фоновый таймер'),
      canvas: addKv(gd, 'Экран игры')
    };
  }

  let toastTimer = 0;
  function toast(text) {
    toastEl.textContent = text;
    toastEl.classList.add('on');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl.classList.remove('on'), 1500);
  }

  function cycleHunt() {
    const list = hud.HUNT_LEVELS;
    const next = list[(list.indexOf(cfg.huntSmaller) + 1) % list.length];
    update({ huntSmaller: next });
    toast(`Охота на мелких: ${HUNT_LABELS[next].toLowerCase()}`);
  }

  // ---------------------------------------------------------------- Утилиты
  function fmtTimerMs(ms) {
    const sec = Math.max(0, Math.ceil(ms / 1000));
    const m = Math.floor(sec / 60);
    const s = String(sec % 60).padStart(2, '0');
    return `${String(m).padStart(2, '0')}:${s}`;
  }

  function startFarmTimer(mins) {
    const m = Math.max(0, Math.round(Number(mins) || 0));
    holeSeekUntil = 0;
    if (m <= 0) {
      timerRunning = false;
      timerEndAt = 0;
      return;
    }
    timerRunning = true;
    timerEndAt = Date.now() + m * 60000;
  }

  function stopFarmTimer() {
    timerRunning = false;
    timerEndAt = 0;
    holeSeekUntil = 0;
  }

  function findNearestHole(state) {
    const p = state?.player;
    if (!state?.alive || !p) return null;
    const holes = (state.terrain || [])
      .filter((t) => t.type === 'hole' && p.radius * 1.8 <= (t.w || t.radius * 2))
      .map((t) => ({ t, d: Math.hypot(t.x - p.x, t.y - p.y) }))
      .sort((a, b) => a.d - b.d);
    return holes[0] || null;
  }

  function tickFarmTimer(nowMs) {
    if (holeSeekUntil > 0) {
      const left = holeSeekUntil - nowMs;
      const inHole = Boolean(clientState?.player?.holeId);
      if (inHole || left <= 0) {
        holeSeekUntil = 0;
        releaseInput(true);
        update({ botMode: 'off' });
        return;
      }
      if (nowMs - lastHoleSteerAt >= 120) {
        lastHoleSteerAt = nowMs;
        const h = findNearestHole(clientState);
        if (h) {
          emitMacro({ type: 'attach' });
          emitMacro({ type: 'steer', angle: Math.atan2(h.t.y - clientState.player.y, h.t.x - clientState.player.x) });
        }
      }
      return;
    }
    if (!timerRunning || timerEndAt <= 0) return;
    if (nowMs >= timerEndAt) {
      timerRunning = false;
      timerEndAt = 0;
      if (cfg.farmTimerAction === 'hole_off' && clientState?.alive && !clientState?.player?.holeId && findNearestHole(clientState)) {
        holeSeekUntil = nowMs + 4500;
        lastHoleSteerAt = 0;
      } else {
        releaseInput(true);
        update({ botMode: 'off' });
      }
    }
  }

  function downloadJson(filename, payload) {
    try {
      const text = typeof payload === 'string' ? payload : JSON.stringify(payload, null, 2);
      const blob = new Blob([text], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.append(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch { /* ignore */ }
  }

  function downloadDataUrl(filename, dataUrl) {
    try {
      const a = document.createElement('a');
      a.href = dataUrl;
      a.download = filename;
      document.body.append(a);
      a.click();
      a.remove();
    } catch { /* ignore */ }
  }

  function playRareChime() {
    if (!cfg.rareAlertSound || !navigator.userActivation?.hasBeenActive) return;
    try {
      rareAudioCtx ??= new AudioContext();
      if (rareAudioCtx.state === 'suspended') rareAudioCtx.resume().catch(() => {});
      const t = rareAudioCtx.currentTime;
      for (const [offset, freq] of [[0, 659.25], [0.09, 880], [0.18, 1174.66]]) {
        const osc = rareAudioCtx.createOscillator();
        const g = rareAudioCtx.createGain();
        osc.type = 'triangle';
        osc.frequency.value = freq;
        g.gain.setValueAtTime(0.001, t + offset);
        g.gain.exponentialRampToValueAtTime(0.08, t + offset + 0.015);
        g.gain.exponentialRampToValueAtTime(0.001, t + offset + 0.16);
        osc.connect(g).connect(rareAudioCtx.destination);
        osc.start(t + offset);
        osc.stop(t + offset + 0.18);
      }
    } catch { /* ignore */ }
  }

  function emitClientCommand(cmd) {
    document.dispatchEvent(new CustomEvent('mope-hud:client-cmd', { detail: JSON.stringify(cmd) }));
  }

  function emitMacro(cmd) {
    if (!cfg.enabled || cfg.masterEnabled === false) return;
    document.dispatchEvent(new CustomEvent('mope-hud:macro', { detail: JSON.stringify(cmd) }));
  }

  const releaseInput = (detach = false) => document.dispatchEvent(new CustomEvent('mope-hud:release', {
    detail: JSON.stringify({ detach })
  }));

  // ---------------------------------------------------------------- Настройки и позиция
  let saveTimer = 0;
  let lastSaved = '';
  function update(patch, immediate = false) {
    const nextPatch = { ...patch };
    if (nextPatch.panelPos) {
      nextPatch.menuX = nextPatch.panelPos.x;
      nextPatch.menuY = nextPatch.panelPos.y;
    } else if (Number.isFinite(nextPatch.menuX) && Number.isFinite(nextPatch.menuY)) {
      nextPatch.panelPos = { x: Math.round(nextPatch.menuX), y: Math.round(nextPatch.menuY) };
    }
    cfg = hud.normalize({ ...cfg, ...nextPatch });
    apply();
    clearTimeout(saveTimer);
    const persist = () => {
      saveTimer = 0;
      lastSaved = JSON.stringify(cfg);
      try { hud.save(cfg).catch(() => {}); } catch { /* ignore */ }
    };
    if (immediate || Object.prototype.hasOwnProperty.call(nextPatch, 'mousePriority')) persist();
    else saveTimer = setTimeout(persist, 150);
  }

  const onStorageChanged = (changes, area) => {
    if (area !== 'local') return;
    if (changes[hud.ENGINE_STORAGE_KEY]?.newValue) {
      engineCfg = hud.normalizeEngine(changes[hud.ENGINE_STORAGE_KEY].newValue);
      auto.setEngineConfig?.(engineCfg);
    }
    if (!changes[hud.STORAGE_KEY]) return;
    if (saveTimer) return;
    const next = hud.normalize(changes[hud.STORAGE_KEY].newValue);
    if (JSON.stringify(next) === lastSaved) return;
    lastSaved = '';
    cfg = next;
    apply();
  };
  chrome.storage.onChanged.addListener(onStorageChanged);

  const onRuntimeMsg = (msg, _sender, reply) => {
    if (msg === 'mope-hud:ping') reply('ok');
  };
  chrome.runtime.onMessage.addListener(onRuntimeMsg);

  function clampPanelPos(x, y) {
    const w = panelEl.offsetWidth || 404;
    const maxX = Math.max(8, innerWidth - w - 8);
    const maxY = Math.max(8, innerHeight - 60);
    return { x: Math.max(8, Math.min(Math.round(x), maxX)), y: Math.max(8, Math.min(Math.round(y), maxY)) };
  }

  function placePanel() {
    const pos = clampPanelPos(cfg.panelPos?.x ?? cfg.menuX ?? 20, cfg.panelPos?.y ?? cfg.menuY ?? 72);
    panelEl.style.left = `${pos.x}px`;
    panelEl.style.top = `${pos.y}px`;
    panelEl.style.maxHeight = `${Math.max(120, innerHeight - pos.y - 12)}px`;
  }

  function isOverlayVisible() {
    if (!cfg.enabled) return false;
    if (cfg.masterEnabled === false && cfg.cleanScreenOnOff) return false;
    return true;
  }

  function toggleMaster() {
    const next = cfg.masterEnabled === false;
    if (!next) {
      endPanicHole();
      holeSeekUntil = 0;
      releaseInput(true);
    }
    update({ masterEnabled: next });
  }

  function apply() {
    host.hidden = !cfg.enabled;
    host.style.display = cfg.enabled ? 'block' : 'none';
    const overlaysOn = isOverlayVisible();
    canvas.hidden = !overlaysOn;
    rootWrap.classList.toggle('weak', Boolean(cfg.weakPcMode));

    const expanded = cfg.menuOpen && !cfg.panelCollapsed;
    panelEl.hidden = !expanded;
    pillEl.hidden = expanded;
    panelEl.style.opacity = String(cfg.panelOpacity / 100);
    if (!expanded) mouse.overHud = false;

    const masterOn = cfg.masterEnabled !== false;
    const masterKey = cfg.masterKey || 'F8';
    masterBtn.textContent = `${masterOn ? 'Вкл' : 'Выкл'} · ${masterKey}`;
    masterBtn.classList.toggle('off', !masterOn);
    masterBtn.setAttribute('aria-pressed', String(masterOn));
    pillMaster.textContent = `${masterOn ? 'Вкл' : 'Выкл'} · ${masterKey}`;
    pillHunt.textContent = `Охота: ${HUNT_LABELS[cfg.huntSmaller].toLowerCase()}`;
    pillHunt.className = `chip hunt-${cfg.huntSmaller}`;
    for (const n of huntNotes) n.textContent = HUNT_NOTES[cfg.huntSmaller];

    for (const { key, buttons } of segs) {
      const value = typeof key === 'function' ? key() : cfg[key];
      for (const [v, b] of buttons) b.setAttribute('aria-pressed', String(v === value));
    }
    for (const [id, b] of Object.entries(railButtons)) b.setAttribute('aria-selected', String(id === cfg.panelTab));
    for (const [id, page] of Object.entries(pages)) page.hidden = id !== cfg.panelTab;

    for (const [key, inp] of Object.entries(toggles)) inp.checked = Boolean(cfg[key]);
    for (const [key, s] of Object.entries(sliders)) {
      s.input.value = String(cfg[key]);
      s.valEl.textContent = `${cfg[key]}${s.unit}`;
    }
    for (const [key, inp] of Object.entries(textInputs)) {
      if (root.activeElement !== inp) inp.value = cfg[key] ?? '';
    }
    for (const [key, sel] of Object.entries(selects)) sel.value = cfg[key];
    // Явные визуальные зависимости кнопок (больше никаких загадочных неработающих тумблеров).
    const mpLock = Boolean(cfg.mousePriority);
    const botLocked = !masterOn || mpLock;
    const botReason = !masterOn ? 'Master OFF' : 'Приоритет мыши';
    for (const k of ['arenaSolverEnabled', 'selfDefensePvp', 'worldAutoDive', 'duckFarm', 'useBoost', 'useHoles', 'useClimb', 'useDive']) {
      setCtrlLock(k, botLocked, botReason);
    }
    setCtrlLock('combatAutoAbility', botLocked, botReason);
    const evoOff = !cfg.autoEvolve;
    setCtrlLock('evolutionPath', evoOff, 'Авто-эво выкл.');
    setCtrlLock('autoEvolveRare', evoOff, 'Авто-эво выкл.');
    setCtrlLock('threatShowArrows', !cfg.threatOverlay, 'Подсветка выкл.');
    setCtrlLock('threatShowLines', !cfg.threatOverlay, 'Подсветка выкл.');
    setCtrlLock('crosshairSize', cfg.crosshairStyle === 'off', 'Прицел выкл.');
    crossColor.value = cfg.crosshairColor || '#22c55e';
    if (root.activeElement !== maxWinsInput) maxWinsInput.value = String(cfg.arenaMaxWins || 0);

    const rules = [];
    if (overlaysOn && cfg.crosshair && cfg.hideCursor) rules.push('cursor:none!important');
    pageStyle.textContent = rules.length ? `#canvas{${rules.join(';')}}` : '';

    placePanel();
    syncHeartbeat();
    document.dispatchEvent(new CustomEvent('mope-hud:recorder-toggle', { detail: JSON.stringify({ enabled: Boolean(cfg.arenaRecorderEnabled) }) }));
    document.dispatchEvent(new CustomEvent('mope-hud:config', { detail: JSON.stringify(cfg) }));
  }

  // Клики/скролл внутри панели и пилюли не утекают в игру
  for (const type of ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'click', 'wheel', 'contextmenu', 'keydown', 'keyup', 'keypress']) {
    on(host, type, (e) => e.stopPropagation(), { passive: true });
  }

  masterBtn.addEventListener('click', () => { toggleMaster(); masterBtn.blur(); });
  $('[data-act="collapse"]').addEventListener('click', () => { update({ panelCollapsed: true }); });
  pillMaster.addEventListener('click', (e) => { e.stopPropagation(); toggleMaster(); pillMaster.blur(); });
  pillHunt.addEventListener('click', (e) => { e.stopPropagation(); cycleHunt(); pillHunt.blur(); });
  pillEl.addEventListener('click', () => { update({ menuOpen: true, panelCollapsed: false }); });

  // Перетаскивание панели за шапку
  on(dragHdr, 'pointerdown', (e) => {
    if (e.target.closest('button')) return;
    const box = panelEl.getBoundingClientRect();
    drag = { dx: e.clientX - box.left, dy: e.clientY - box.top };
    dragHdr.setPointerCapture(e.pointerId);
  });
  on(dragHdr, 'pointermove', (e) => {
    if (!drag) return;
    const pos = clampPanelPos(e.clientX - drag.dx, e.clientY - drag.dy);
    panelEl.style.left = `${pos.x}px`;
    panelEl.style.top = `${pos.y}px`;
    cfg.panelPos = pos;
    cfg.menuX = pos.x;
    cfg.menuY = pos.y;
  });
  const endDrag = () => {
    if (!drag) return;
    drag = null;
    const pos = clampPanelPos(panelEl.offsetLeft, panelEl.offsetTop);
    update({ panelPos: pos, menuX: pos.x, menuY: pos.y });
  };
  on(dragHdr, 'pointerup', endDrag);
  on(dragHdr, 'pointercancel', endDrag);

  // ---------------------------------------------------------------- События телеметрии
  on(document, 'mope-hud:client-state', (e) => {
    try {
      const next = typeof e.detail === 'string' ? JSON.parse(e.detail) : e.detail;
      clientState = next;
      trackDamageAndMatch(next);
      trackWaterTimer(next);
      trackRareAlert(next);
      trackBlackBoxAndXp(next);
    } catch { /* ignore */ }
  });
  on(document, 'mope-hud:net', (e) => {
    try { net = JSON.parse(e.detail); } catch { net = null; }
  });
  on(document, 'mope-hud:input-stats', (e) => {
    try {
      const s = typeof e.detail === 'string' ? JSON.parse(e.detail) : e.detail;
      if (Number.isFinite(s?.dispatchLatencyMs)) dispatchLatencyMs = s.dispatchLatencyMs;
    } catch { /* ignore */ }
  });
  on(document, 'mope-hud:recorder-status', (e) => {
    try {
      recorderStats = JSON.parse(e.detail) || recorderStats;
      recCounter.textContent = `${recorderStats.fights || 0} боёв, ${recorderStats.frames || 0} кадров`;
    } catch { /* ignore */ }
  });
  on(document, 'mope-hud:recorder-data', (e) => {
    if (typeof e.detail === 'string' && e.detail.length > 2) downloadJson(`fights-${Date.now()}.json`, e.detail);
  });
  on(document, 'mope-hud:blackbox-export', () => {
    const payload = lastDeathBox || {
      schemaVersion: 1,
      exportedAt: new Date().toISOString(),
      cause: 'live_snapshot',
      samples: blackboxBuf.slice()
    };
    downloadJson(`blackbox-${Date.now()}.json`, payload);
  });

  function trackDamageAndMatch(state) {
    if (!state?.connected) { prevHp.clear(); return; }
    const now = performance.now();
    if (cfg.arenaDamageNumbers && state.alive) {
      const watch = [];
      if (state.player?.id) watch.push(state.player);
      if (state.arena?.p1) watch.push(state.arena.p1);
      if (state.arena?.p2) watch.push(state.arena.p2);
      for (const e of watch) {
        if (!e?.id || !Number.isFinite(e.hp)) continue;
        const old = prevHp.get(e.id);
        if (old !== undefined && e.hp < old - 0.5 && dmgNumbers.length < 24) {
          dmgNumbers.push({
            x: e.x + (Math.random() - 0.5) * 18,
            y: e.y - (e.radius || 30) * 0.7,
            text: `-${Math.round(old - e.hp)}`,
            self: e.id === state.player.id,
            at: now
          });
        }
        prevHp.set(e.id, e.hp);
      }
      if (prevHp.size > 24) {
        prevHp.clear();
        for (const e of watch) if (e?.id) prevHp.set(e.id, e.hp);
      }
    }

    const a = state.arena;
    if (a?.isSelf) {
      const isP1 = a.player1Id === state.player.id;
      const myWins = isP1 ? a.wins1 : a.wins2;
      if (prevArenaKey !== a.id && cfg.autoGl) {
        emitClientCommand({ type: 'chat', source: 'autoGl', text: 'gl' });
      }
      if (prevArenaKey === a.id && myWins > prevMyWins && prevMyWins >= 0 && cfg.arenaAutoScreenshot) {
        triggerVictoryScreenshot();
      }
      prevArenaKey = a.id;
      prevMyWins = myWins;
      prevOppAlive = Boolean(a.opponent && a.opponent.hp > 0);
      prevOppId = a.opponent?.id || '';
    } else if (prevArenaKey && prevOppAlive && state.alive) {
      if (cfg.autoGg) emitClientCommand({ type: 'chat', source: 'autoGg', text: 'gg' });
      if (cfg.arenaAutoScreenshot) {
        const oppLeft = (state.entities || []).find((e) => e.id === prevOppId);
        if (!oppLeft || oppLeft.hp <= 0) triggerVictoryScreenshot();
      }
      prevArenaKey = '';
      prevMyWins = -1;
      prevOppAlive = false;
    } else if (!a) {
      if (prevArenaKey && cfg.autoGg) emitClientCommand({ type: 'chat', source: 'autoGg', text: 'gg' });
      prevArenaKey = '';
      prevMyWins = -1;
      prevOppAlive = false;
    }

    // Авто-фильтр 1v1-приглашений (по победам и чёрному списку).
    const req = state.arenaRequest;
    if (req?.visible) {
      const key = `${req.name || ''}:${req.wins || 0}`;
      if (key !== lastInviteKey) {
        lastInviteKey = key;
        const maxW = cfg.arenaMaxWins || 0;
        const blackTokens = String(cfg.arenaBlacklist || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
        const lowName = String(req.name || '').toLowerCase();
        const blocked = (maxW > 0 && (req.wins || 0) > maxW) || blackTokens.some((t) => lowName.includes(t));
        if (blocked) emitMacro({ type: 'arenaReply', accept: false });
      }
    } else {
      lastInviteKey = '';
    }
  }

  function triggerVictoryScreenshot() {
    try {
      chrome.runtime.sendMessage({ type: 'mope:capture' }).then((res) => {
        if (res?.ok && res.dataUrl) downloadDataUrl(`mope-1v1-win-${Date.now()}.png`, res.dataUrl);
      }).catch(() => {});
    } catch { /* ignore */ }
  }

  function trackWaterTimer(state) {
    if (!state?.alive || !state.player) { lastWaterVal = NaN; waterDrainPerSec = 0; return; }
    const now = performance.now();
    const w = state.player.water;
    if (!Number.isFinite(lastWaterVal)) { lastWaterVal = w; lastWaterAt = now; return; }
    const dt = (now - lastWaterAt) / 1000;
    if (dt >= 0.4) {
      const diff = lastWaterVal - w;
      if (diff > 0 && diff < 25) {
        const inst = diff / dt;
        waterDrainPerSec = waterDrainPerSec > 0 ? waterDrainPerSec * 0.72 + inst * 0.28 : inst;
      } else if (diff < -1) {
        waterDrainPerSec *= 0.3;
      }
      lastWaterVal = w;
      lastWaterAt = now;
    }
  }

  function trackRareAlert(state) {
    const choices = state?.evolution?.pending ? (state.evolution.choices || []) : [];
    const rare = choices.find((c) => c.rare || (c.subspecies || 0) > 0);
    if (!rare) { lastRareKey = ''; return; }
    const key = `${state.player?.tier}:${rare.id}`;
    if (key !== lastRareKey) { lastRareKey = key; playRareChime(); }
  }

  // ---------------------------------------------------------------- Ввод, Mouse Priority и макросы
  function isElVisible(el) {
    if (!el) return false;
    const s = getComputedStyle(el);
    if (s.display === 'none' || s.visibility === 'hidden') return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }

  function isPointerOverHud(e) {
    const path = typeof e.composedPath === 'function' ? e.composedPath() : [];
    return path.includes(panelEl) || path.includes(pillEl);
  }

  function isUserTyping() {
    if (isElVisible(document.getElementById('chatInput'))) return true;
    const field = document.activeElement;
    if (field?.matches?.('input, textarea, [contenteditable="true"]') && (field.offsetParent || isElVisible(field))) return true;
    const rf = root?.activeElement;
    if (rf?.matches?.('input, textarea') && (rf.offsetParent || isElVisible(rf))) return true;
    return false;
  }

  function getPauseReason() {
    if (cfg.masterEnabled === false) return 'выключено';
    if (cfg.botMode === 'off') return 'стоп';
    if (cfg.mousePriority) return 'приоритет мыши';
    const inSelfArena = Boolean(clientState?.alive && clientState?.arena?.isSelf && cfg.arenaSolverEnabled !== false);
    if (!cfg.backgroundFarm && (document.hidden || !windowFocused)) return 'нет фокуса';
    // Ввод в чат (Enter) не останавливает бота: руль mouseMoved не сбивает фокус #chatInput,
    // а клавиши Space/W/X глушит adapter.js, пока открыт текстовый ввод.
    if (inSelfArena) return '';
    if (holeSeekUntil > 0) return 'в нору…';
    if (panicHeld) return 'в нору';
    if (isElVisible(document.getElementById('deathScreen'))) return 'смерть';
    if (isElVisible(document.getElementById('upgradeMenu')) && !cfg.autoEvolve) return 'эволюция';
    return '';
  }

  on(document, 'visibilitychange', () => {
    if (document.hidden && !cfg.backgroundFarm) releaseInput(false);
  });
  on(window, 'blur', () => {
    windowFocused = false;
    if (panicHeld) endPanicHole();
    if (!cfg.backgroundFarm) releaseInput(false);
  });
  on(window, 'focus', () => { windowFocused = true; });

  on(window, 'pointermove', (e) => {
    mouse.inside = true;
    const byBot = globalThis.MopeSynthetic?.(e.clientX, e.clientY);
    // Руление само двигает курсор. Если записать эту точку, R хватает зверя у носа, а не под твоей мышью.
    if (byBot) return;
    mouse.x = e.clientX;
    mouse.y = e.clientY;
    mouse.userX = e.clientX;
    mouse.userY = e.clientY;
    mouse.overHud = isPointerOverHud(e);
  }, { passive: true, capture: true });

  on(window, 'pointerdown', (e) => {
    if (isPointerOverHud(e)) return;
    root.activeElement?.blur();
  }, true);
  on(document.documentElement, 'pointerleave', () => { mouse.inside = false; });

  function doFlickMacro() {
    if (!clientState?.alive || !clientState.player) return;
    const now = performance.now();
    if (now - lastFlickAt < 180) return;
    lastFlickAt = now;
    const rad = ((cfg.flickAngleDeg || 180) * Math.PI) / 180;
    const target = Math.atan2(Math.sin(clientState.player.angle + rad), Math.cos(clientState.player.angle + rad));
    emitMacro({ type: 'attach' });
    emitMacro({ type: 'steer', angle: Number(target.toFixed(4)) });
    if (cfg.flickBoost) emitMacro({ type: 'boost', durationMs: 55 });
  }

  function startPanicHole() {
    if (panicHeld || !clientState?.alive || !clientState.player) return;
    panicHeld = true;
    const p = clientState.player;
    emitMacro({ type: 'attach' });
    const h = findNearestHole(clientState);
    if (h && h.d < 520) {
      emitMacro({ type: 'steer', angle: Math.atan2(h.t.y - p.y, h.t.x - p.x) });
    } else if (p.diveReady && !p.diving && (clientState.biome === 'ocean' || clientState.biome === 'volcano')) {
      panicActiveDive = true;
      emitMacro({ type: 'keyDown', code: 'KeyX' });
    }
  }

  let moonHeld = false;
  let lastMoonAt = 0;
  function tickMoonwalkMacro(nowMs) {
    if (!moonHeld || !clientState?.alive || !clientState.player) return;
    if (nowMs - lastMoonAt < 45) return;
    lastMoonAt = nowMs;
    const p = clientState.player;
    const opp = clientState.arena?.opponent || view?.worldCombat?.target;
    if (!opp) return;
    const toOpp = Math.atan2(opp.y - p.y, opp.x - p.x);
    const wave = Math.sin(nowMs / 190) * 0.34;
    emitMacro({ type: 'attach' });
    emitMacro({ type: 'steer', angle: Number((toOpp + wave).toFixed(4)), throttle: 0.22 });
  }

  function endPanicHole() {
    if (!panicHeld) return;
    panicHeld = false;
    if (panicActiveDive) {
      panicActiveDive = false;
      emitMacro({ type: 'keyUp', code: 'KeyX' });
    }
    if (cfg.botMode === 'radar' || cfg.botMode === 'off') releaseInput(false);
  }

  on(window, 'keydown', (e) => {
    if (!cfg.enabled) return;
    const typing = isUserTyping();
    const inHud = e.composedPath().includes(host);

    if (!e.repeat && (e.code === (cfg.masterKey || 'F8') || e.key === (cfg.masterKey || 'F8'))) {
      e.preventDefault();
      toggleMaster();
      return;
    }
    if (!e.repeat && (e.code === (cfg.menuToggleKey || 'Insert') || e.key === (cfg.menuToggleKey || 'Insert'))) {
      e.preventDefault();
      const collapsedNow = !cfg.menuOpen || cfg.panelCollapsed;
      update({ menuOpen: true, panelCollapsed: !collapsedNow });
      return;
    }
    if (cfg.masterEnabled === false || typing || inHud) return;

    if (!e.repeat && e.code === (cfg.flickKey || 'KeyQ')) {
      e.preventDefault();
      doFlickMacro();
      return;
    }
    if (!e.repeat && e.code === (cfg.panicHoleKey || 'KeyE')) {
      e.preventDefault();
      startPanicHole();
      return;
    }
    if (!e.repeat && e.code === (cfg.huntKey || 'KeyH')) {
      e.preventDefault();
      cycleHunt();
      return;
    }
    if (!e.repeat && e.code === (cfg.lockTargetKey || 'KeyR')) {
      e.preventDefault();
      if (clientState?.alive && clientState.camera) {
        const cam = clientState.camera;
        const zoom = Math.max(0.05, cam.zoom || 1);
        const game = document.getElementById('canvas');
        const rect = game?.getBoundingClientRect();
        const cx = rect && rect.width > 0 ? rect.left + rect.width / 2 : innerWidth / 2;
        const cy = rect && rect.height > 0 ? rect.top + rect.height / 2 : innerHeight / 2;
        const ax = Number.isFinite(mouse.userX) ? mouse.userX : mouse.x;
        const ay = Number.isFinite(mouse.userY) ? mouse.userY : mouse.y;
        const curLock = auto.getManualLock?.() || '';
        const list = (clientState.entities || []).filter((ent) => ent && ent.kind !== 'food' && ent.kind !== 'water' && ent.kind !== 'hazard_food'
          && String(ent.id) !== String(clientState.player?.id)
          && Number.isFinite(ent.x) && Number.isFinite(ent.y));
        const pickAt = (z) => {
          let best = null;
          let bestPen = Infinity;
          for (const ent of list) {
            const sx = cx + (ent.x - cam.x) * z;
            const sy = cy + (ent.y - cam.y) * z;
            const rad = Math.max(22, (ent.radius || 18) * z + 14);
            const d = Math.hypot(sx - ax, sy - ay);
            if (d > rad) continue;
            const pen = d / rad;
            if (pen < bestPen) { bestPen = pen; best = ent; }
          }
          return best ? { ent: best, pen: bestPen } : null;
        };
        const primary = pickAt(zoom);
        const dpr = window.devicePixelRatio || 1;
        const alt = dpr > 1.2 ? pickAt(zoom * dpr) : null;
        const cand = !primary ? alt?.ent : !alt ? primary.ent : (primary.pen <= alt.pen ? primary.ent : alt.ent);
        if (cand && String(cand.id) !== curLock) {
          auto.setManualLock?.(cand.id);
          const who = cand.name || globalThis.MopeGameData?.ru?.(cand.species || '') || cand.species || 'цель';
          toast(`Захват: ${who}`);
        } else if (curLock) {
          auto.setManualLock?.('');
          toast('Захват цели снят');
        } else {
          toast('Нет цели под курсором');
        }
      }
      return;
    }
    if (e.code === 'KeyC') {
      moonHeld = true;
      return;
    }
    if (!e.repeat && (e.code === 'KeyY' || e.code === 'KeyN')) {
      emitMacro({ type: 'arenaReply', accept: e.code === 'KeyY' });
      return;
    }
    if (!e.repeat && cfg.evolveHotkeys && /^Digit[1-4]$/.test(e.code)) {
      const idx = Number(e.code.slice(5)) - 1;
      if (clientState?.evolution?.pending && clientState.evolution.choices?.[idx]) {
        e.preventDefault();
        emitMacro({ type: 'evolve', choiceIndex: idx });
      }
    }
  }, true);

  on(window, 'keyup', (e) => {
    if (e.code === (cfg.panicHoleKey || 'KeyE') && panicHeld) {
      e.preventDefault();
      endPanicHole();
    }
    if (e.code === 'KeyC') moonHeld = false;
  }, true);

  // ---------------------------------------------------------------- Фоновый Heartbeat (Worker -> setInterval fallback)
  let hbMode = 'off';
  function stopHeartbeat() {
    if (hbWorker) {
      try { hbWorker.terminate(); } catch { /* ignore */ }
      hbWorker = null;
    }
    if (hbWorkerUrl) {
      try { URL.revokeObjectURL(hbWorkerUrl); } catch { /* ignore */ }
      hbWorkerUrl = '';
    }
    if (hbInterval) {
      clearInterval(hbInterval);
      hbInterval = 0;
    }
    hbMode = 'off';
  }

  function onHeartbeat() {
    if (disposed) return;
    const nowMs = Date.now();
    tickFarmTimer(nowMs);
    if (!cfg.backgroundFarm) return;
    if (performance.now() - lastRafAt > 120) {
      stepBot(nowMs);
      updateLiveTexts();
    }
  }

  function syncHeartbeat() {
    const need = Boolean(cfg.enabled) && (Boolean(cfg.backgroundFarm) || timerRunning || holeSeekUntil > 0);
    if (!need) { stopHeartbeat(); return; }
    if (hbWorker || hbInterval) return;

    if (typeof Worker === 'function' && typeof Blob === 'function') {
      try {
        const blob = new Blob(['setInterval(function(){postMessage(1);},50);'], { type: 'application/javascript' });
        hbWorkerUrl = URL.createObjectURL(blob);
        hbWorker = new Worker(hbWorkerUrl);
        hbWorker.addEventListener('message', onHeartbeat);
        hbWorker.addEventListener('error', () => {
          stopHeartbeat();
          if (!disposed) {
            hbInterval = setInterval(onHeartbeat, 50);
            hbMode = 'interval';
          }
        });
        hbMode = 'worker';
        return;
      } catch {
        stopHeartbeat();
      }
    }
    hbInterval = setInterval(onHeartbeat, 50);
    hbMode = 'interval';
  }

  // ---------------------------------------------------------------- 2D Оверлей поверх игры
  function resize() {
    const dpr = Math.min(2, devicePixelRatio || 1);
    canvas.width = Math.round(innerWidth * dpr);
    canvas.height = Math.round(innerHeight * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    placePanel();
  }
  on(window, 'resize', resize);

  function drawCrosshair() {
    const st = cfg.crosshairStyle || (cfg.crosshair ? 'cross' : 'off');
    if (st === 'off' || !mouse.inside || mouse.overHud) return;
    const { x, y } = mouse;
    const r = cfg.crosshairSize || 12;
    const col = cfg.crosshairColor || '#22c55e';
    ctx.save();
    if (st === 'dot') {
      const dr = Math.max(2, r * 0.25);
      ctx.fillStyle = 'rgba(0,0,0,0.65)';
      ctx.beginPath();
      ctx.arc(x, y, dr + 1.5, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = col;
      ctx.beginPath();
      ctx.arc(x, y, dr, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
      return;
    }
    ctx.lineCap = 'round';
    ctx.strokeStyle = 'rgba(0,0,0,0.65)';
    ctx.lineWidth = 4;
    ctx.beginPath();
    const g = r * 0.35;
    ctx.moveTo(x - r, y); ctx.lineTo(x - g, y);
    ctx.moveTo(x + g, y); ctx.lineTo(x + r, y);
    ctx.moveTo(x, y - r); ctx.lineTo(x, y - g);
    ctx.moveTo(x, y + g); ctx.lineTo(x, y + r);
    ctx.stroke();
    ctx.strokeStyle = col;
    ctx.lineWidth = 2;
    ctx.stroke();
    ctx.restore();
  }

  let lastInviteKey = '';
  const seenWatchIds = new Set();
  // Стрелка только на игроков из списка «Искать игроков». Стрелка RARE убрана: на фарм она не влияла.
  function drawWatchlistArrows() {
    if (!clientState?.connected || !clientState.alive || !clientState.player) return;
    const tokens = String(cfg.watchlist || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
    if (!tokens.length) return;
    const p = clientState.player;
    const ringR = Math.min(innerWidth, innerHeight) * 0.36;
    const cx = innerWidth / 2;
    const cy = innerHeight / 2;
    let soundNow = false;
    for (const e of clientState.entities || []) {
      if (!e || e.id === p.id || e.kind === 'food' || e.kind === 'water') continue;
      const lowName = String(e.name || '').toLowerCase();
      if (!lowName || !tokens.some((tk) => lowName.includes(tk))) continue;
      if (!seenWatchIds.has(e.id)) {
        if (seenWatchIds.size > 64) seenWatchIds.clear();
        seenWatchIds.add(e.id);
        soundNow = true;
      }
      const ang = Math.atan2(e.y - p.y, e.x - p.x);
      const d = Math.round(Math.hypot(e.x - p.x, e.y - p.y));
      const ax = cx + Math.cos(ang) * ringR;
      const ay = cy + Math.sin(ang) * ringR;
      const col = '#e9a6ff';
      const label = `${e.name.slice(0, 14)} · ${d}px`;

      ctx.save();
      ctx.translate(ax, ay);
      ctx.rotate(ang);
      ctx.fillStyle = col;
      ctx.beginPath();
      ctx.moveTo(11, 0); ctx.lineTo(-7, -6); ctx.lineTo(-3, 0); ctx.lineTo(-7, 6); ctx.closePath();
      ctx.fill();
      ctx.restore();

      ctx.save();
      ctx.font = "700 10.5px Inter, system-ui, sans-serif";
      const tw = ctx.measureText(label).width + 12;
      ctx.fillStyle = 'rgba(15, 18, 24, 0.88)';
      ctx.beginPath();
      ctx.roundRect(ax - tw / 2, ay + 10, tw, 17, 5);
      ctx.fill();
      ctx.fillStyle = col;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(label, ax, ay + 18.5);
      ctx.restore();
    }
    if (soundNow) playRareChime();
  }

  function drawDamageNumbers(now) {
    if (!dmgNumbers.length || !clientState?.connected) return;
    const camX = clientState.camera?.x ?? clientState.player?.x ?? 0;
    const camY = clientState.camera?.y ?? clientState.player?.y ?? 0;
    const zoom = clientState.camera?.zoom ?? 1;
    ctx.save();
    ctx.font = "800 15px Inter, system-ui, 'Segoe UI', sans-serif";
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    let write = 0;
    for (let i = 0; i < dmgNumbers.length; i++) {
      const d = dmgNumbers[i];
      const age = (now - d.at) / 900;
      if (age >= 1) continue;
      dmgNumbers[write++] = d;
      const sx = innerWidth / 2 + (d.x - camX) * zoom;
      const sy = innerHeight / 2 + (d.y - camY) * zoom - age * 40;
      ctx.globalAlpha = 1 - age;
      ctx.strokeStyle = 'rgba(0,0,0,0.75)';
      ctx.lineWidth = 3;
      ctx.strokeText(d.text, sx, sy);
      ctx.fillStyle = d.self ? '#ef4444' : '#f59e0b';
      ctx.fillText(d.text, sx, sy);
    }
    dmgNumbers.length = write;
    ctx.restore();
  }

  function drawDangerVignetteAndWater(now) {
    if (!clientState?.alive || !clientState.player) return;
    const p = clientState.player;
    const hpPct = (p.hp / Math.max(1, p.maxHp)) * 100;
    const wPct = (p.water / Math.max(1, p.maxWater)) * 100;

    if (cfg.dangerVignette && (hpPct < 30 || wPct < 22)) {
      const color = hpPct < 30 ? '239, 68, 68' : '56, 189, 248';
      const pulse = 0.24 + 0.12 * Math.sin(now / 180);
      if (cfg.weakPcMode) {
        ctx.save();
        ctx.strokeStyle = `rgba(${color}, ${pulse + 0.25})`;
        ctx.lineWidth = 8;
        ctx.strokeRect(4, 4, innerWidth - 8, innerHeight - 8);
        ctx.restore();
      } else {
        const g = ctx.createRadialGradient(
          innerWidth / 2, innerHeight / 2, Math.min(innerWidth, innerHeight) * 0.28,
          innerWidth / 2, innerHeight / 2, Math.max(innerWidth, innerHeight) * 0.62
        );
        g.addColorStop(0, `rgba(${color}, 0)`);
        g.addColorStop(1, `rgba(${color}, ${pulse})`);
        ctx.save();
        ctx.fillStyle = g;
        ctx.fillRect(0, 0, innerWidth, innerHeight);
        ctx.restore();
      }
    }

    if (cfg.waterTimer && waterDrainPerSec > 0.08) {
      const secLeft = Math.max(0, Math.round(p.water / waterDrainPerSec));
      const m = Math.floor(secLeft / 60);
      const s = String(secLeft % 60).padStart(2, '0');
      const label = `${p.resourceType === 'lava' ? 'ЛАВА' : 'ВОДА'} ${m}:${s}`;
      ctx.save();
      ctx.font = "700 12px Inter, system-ui, 'Segoe UI', sans-serif";
      const tw = ctx.measureText(label).width + 16;
      const bx = innerWidth / 2 - tw / 2;
      const by = innerHeight - 44;
      ctx.fillStyle = wPct < 25 ? 'rgba(127, 29, 29, 0.92)' : 'rgba(15, 18, 24, 0.88)';
      ctx.beginPath();
      ctx.roundRect(bx, by, tw, 22, 6);
      ctx.fill();
      ctx.fillStyle = wPct < 25 ? '#fca5a5' : '#7dd3fc';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(label, innerWidth / 2, by + 11.5);
      ctx.restore();
    }
  }

  function drawRareSlots() {
    const choices = clientState?.evolution?.pending ? (clientState.evolution.choices || []) : [];
    const rare = choices.filter((c) => c.rare || (c.subspecies || 0) > 0);
    if (!rare.length) return;
    ctx.save();
    const text = rare.map((c) => `[${c.index + 1}] ${c.name}${c.chance > 0 ? ` (${(c.chance * 100).toFixed(c.chance < 0.01 ? 2 : 1)}%)` : ''}`).join('  ·  ');
    ctx.font = "700 12.5px Inter, system-ui, 'Segoe UI', sans-serif";
    const w = ctx.measureText(text).width + 24;
    const x = innerWidth / 2 - w / 2;
    const y = 48;
    ctx.fillStyle = 'rgba(69, 43, 8, 0.94)';
    ctx.strokeStyle = '#f59e0b';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.roundRect(x, y, w, 26, 7);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = '#fde68a';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(`РЕДКИЙ: ${text}`, innerWidth / 2, y + 13.5);
    ctx.restore();
  }

  // ---------------------------------------------------------------- Цикл бота и обновление UI
  let reconnectTries = 0;
  let nextReconnectAt = 0;
  function tickAutoReconnect(nowMs) {
    if (!cfg.autoReconnect || !cfg.backgroundFarm || cfg.masterEnabled === false) {
      reconnectTries = 0;
      nextReconnectAt = 0;
      return;
    }
    if (clientState?.connected && clientState?.alive) {
      reconnectTries = 0;
      nextReconnectAt = 0;
      return;
    }
    if (clientState?.connected) return;
    if (reconnectTries >= 5 || nowMs < nextReconnectAt) return;
    const delayMs = 3000 * (2 ** reconnectTries);
    reconnectTries++;
    nextReconnectAt = nowMs + delayMs;
    emitClientCommand({ type: 'reconnect', source: 'autoReconnect', nick: cfg.autoRespawnNick || cfg.nick || '', preferBiome: cfg.autoRespawnBiome });
  }

  function probeRespawnDom() {
    const deathEl = document.getElementById('deathScreen');
    const deathVis = isElVisible(deathEl);
    const playVis = isElVisible(document.getElementById('playButton'));
    const captcha = Boolean(document.querySelector('iframe[src*="challenges.cloudflare.com" i], .cf-turnstile iframe, [data-sitekey] iframe'));
    return { stage: deathVis ? 'summary' : playVis ? 'lobby' : '', captcha };
  }

  function stepBot(nowMs) {
    tickFarmTimer(nowMs);
    tickAutoReconnect(nowMs);
    tickMoonwalkMacro(nowMs);
    const pauseReason = getPauseReason();
    const paused = pauseReason !== '' || holeSeekUntil > 0;
    const domRsp = clientState && !clientState.alive ? probeRespawnDom() : null;
    const tickState = domRsp ? { ...clientState, respawn: { ...(clientState.respawn || {}), ...domRsp } } : clientState;
    view = auto.tick(tickState, cfg, nowMs, emitClientCommand, paused, { pauseReason, dispatchLatencyMs, typing: isUserTyping() });
  }

  let lastFps = 0;
  function updateLiveTexts(fps) {
    const masterOn = cfg.masterEnabled !== false;
    const modeLabel = !masterOn ? 'OFF' : (hud.MODES[cfg.botMode] || cfg.botMode);
    const rtt = Math.round(clientState?.rttMs || 0);
    const pauseReason = getPauseReason();
    const nowMs = Date.now();
    const timerLeftMs = timerRunning ? Math.max(0, timerEndAt - nowMs) : 0;
    const hasTimer = timerRunning || holeSeekUntil > 0;
    const timerText = holeSeekUntil > 0
      ? `нора ${Math.max(0, Math.ceil((holeSeekUntil - nowMs) / 1000))}с`
      : timerRunning ? `⏱ ${fmtTimerMs(timerLeftMs)}` : (cfg.farmTimerMin > 0 ? `${cfg.farmTimerMin}:00` : '∞');

    // Watchdog смены протокола: трафик >= 5/с дольше 6с, но 0 worldUpdate и rttMs === 0.
    const trafficActive = (net?.inRate || 0) >= 5;
    const noDecode = (clientState?.tick || 0) === 0 && rtt === 0;
    if (trafficActive && noDecode) {
      if (!protoBadSince) protoBadSince = nowMs;
      protoStale = nowMs - protoBadSince >= 6000;
    } else {
      protoBadSince = 0;
      protoStale = false;
    }

    const actText = protoStale ? 'Игра обновилась, данные не читаются' : !masterOn ? 'Выключено' : (view.text || modeLabel);
    const warn = protoStale || (masterOn && cfg.botMode !== 'off' && Boolean(pauseReason));
    const danger = masterOn && (view.plan?.mode === 'FLEE' || view.plan?.mode === 'BOUNCE' || view.plan?.mode === 'RECOIL');
    const dotCls = `dot${!masterOn || cfg.botMode === 'off' ? ' off' : warn || !clientState?.connected ? ' warn' : ''}`;

    pillDot.className = dotCls;
    pillAct.textContent = actText;
    pillMeta.textContent = hasTimer ? timerText : `${rtt} мс`;

    connDot.className = dotCls;
    statusAct.textContent = actText;
    statusAct.title = protoStale ? 'Сохраните свежие JS-файлы игры и запустите mope-solver/extract-protocol.js' : actText;
    dragHdr.classList.toggle('danger', danger);
    dragHdr.classList.toggle('warn', warn);
    const p = clientState?.alive ? clientState.player : null;
    const metaParts = p ? [`T${p.tier} ${globalThis.MopeGameData.ru(p.species)}`] : [];
    metaParts.push(`${rtt} мс`);
    if (fps !== undefined) lastFps = fps;
    if (lastFps) metaParts.push(`${lastFps} fps`);
    if (hasTimer) metaParts.push(timerText);
    statusMeta.textContent = metaParts.join(' · ');

    const expanded = cfg.menuOpen && !cfg.panelCollapsed;
    if (!expanded) return;

    if (cfg.panelTab === 'home') {
      const sStats = auto.getSolverStats?.();
      kpiMacro.textContent = sStats?.lastMacroPhase || 'ENGAGE';
      kpiOpp.textContent = sStats?.lastOppStyle || 'balanced';
      kpiDelay.textContent = `${Math.round(sStats?.lastDelayMs || 0)}/${Math.round(sStats?.lastLeadMs || 0)}мс`;
      const hp = p ? Math.round((p.hp / Math.max(1, p.maxHp)) * 100) : 0;
      const water = p ? Math.round((p.water / Math.max(1, p.maxWater)) * 100) : 0;
      hpBar.name.textContent = 'Здоровье';
      hpBar.value.textContent = p ? `${hp}%` : '–';
      hpBar.fill.style.width = `${Math.max(0, Math.min(100, hp))}%`;
      hpBar.fill.classList.toggle('low', hp < 35);
      waterBar.name.textContent = { lava: 'Лава', energy: 'Энергия' }[p?.resourceType] || 'Вода';
      waterBar.value.textContent = p ? `${water}%` : '–';
      waterBar.fill.style.width = `${Math.max(0, Math.min(100, water))}%`;
      waterBar.fill.classList.toggle('low', water < cfg.waterCritical);
    }



    if (cfg.panelTab === 'learn') {
      switchesRow.textContent = view.switches === undefined ? '–' : String(view.switches);
      const ls = globalThis.MopeLearnStore;
      if (ls && ls.opponents) {
        const entries = Object.entries(ls.opponents).sort((a, b) => (b[1].updatedAt || 0) - (a[1].updatedAt || 0));
        learnOppsVal.textContent = String(entries.length);
        learnFightsVal.textContent = String(ls.totalFights || 0);
        learnWlVal.textContent = `${ls.wins || 0} / ${ls.losses || 0}`;
        if (entries.length) {
          oppListEl.innerHTML = '';
          for (const [nick, info] of entries.slice(0, 8)) {
            const item = mk('div', 'opp-item');
            const isPass = (info.passive || 0) >= 0.55;
            const tag = mk('span', `opp-tag${isPass ? ' passive' : ''}`, isPass ? `passive ${Math.round(info.passive * 100)}%` : `aggro ${Math.round((info.aggro || 0) * 100)}%`);
            item.append(mk('span', '', `${nick} (${info.wins || 0}-${info.losses || 0})`), tag);
            oppListEl.append(item);
          }
        }
      }
    }

    if (cfg.panelTab === 'system') {
      const sStats = auto.getSolverStats?.();
      const st = globalThis.MopeInputStats;
      const game = document.getElementById('canvas');
      dbg.pos.textContent = p ? `${BIOME_NAMES[view.biome || clientState.biome] || '?'}, ${Math.round(p.x)}:${Math.round(p.y)}, опасных зон ${view.obsCount || 0}` : '–';
      dbg.bridge.textContent = clientState?.connected ? `есть, объектов ${clientState.entities?.length || 0}` : 'нет';
      dbg.host.textContent = net ? `${net.host}, ${rtt} мс` : '–';
      dbg.rate.textContent = net ? `${Math.round(net.inRate)} / ${Math.round(net.outRate)} в секунду` : '–';
      dbg.inOps.textContent = net?.inOps?.length ? net.inOps.join(' ') : '–';
      dbg.outOps.textContent = net?.outOps?.length ? net.outOps.join(' ') : '–';
      dbg.parseErr.textContent = net?.parseErrCount ? `${net.parseErrCount}: ${net.parseErr}` : 'нет';
      dbg.input.textContent = `${dispatchLatencyMs.toFixed(1)} мс, steer ${st?.steerPerSec || 0}/с, cdp ${st?.attached ? 'ok' : 'нет'}${st?.lastError ? ` (${st.lastError})` : ''}`;
      dbg.solver.textContent = `${sStats?.mode || 'sync'} · lead ${Math.round(sStats?.lastLeadMs || 0)}мс · ${(sStats?.lastSolveMs || 0).toFixed(2)}мс${sStats?.lastError ? ` · ERR: ${sStats.lastError}` : ''}`;
      dbg.heartbeat.textContent = { worker: 'работает', interval: 'работает (запасной)' }[hbMode] || 'не нужен';
      dbg.canvas.textContent = game ? `${game.width}×${game.height}` : '–';
    }
  }

  let lastDraw = 0;
  let fpsFrom = performance.now();
  let frames = 0;
  let dirty = false;

  function frame(now) {
    if (disposed) return;
    rafId = requestAnimationFrame(frame);
    lastRafAt = now;

    stepBot(Date.now());

    frames++;
    if (now - fpsFrom >= 500) {
      const fps = Math.round((frames * 1000) / (now - fpsFrom));
      frames = 0;
      fpsFrom = now;
      updateLiveTexts(fps);
      if (cfg.panelTab === 'learn' && cfg.menuOpen && !cfg.panelCollapsed) {
        document.dispatchEvent(new CustomEvent('mope-hud:recorder-status-req'));
      }
      if (!host.isConnected) document.body.append(host);
      if (!pageStyle.isConnected) document.head.append(pageStyle);
    }

    const drawInterval = cfg.weakPcMode ? 33.3 : 0;
    if (drawInterval && now - lastDraw < drawInterval) return;
    lastDraw = now;

    if (dirty) ctx.clearRect(0, 0, innerWidth, innerHeight);
    const overlaysAllowed = isOverlayVisible();
    const hasArena = Boolean(clientState?.arena && (cfg.arenaAssistOverlay || cfg.arenaCleanMask));
    const hasPvp = Boolean(view.worldCombat?.active || auto.getManualLock?.());
    const hasAny = hasArena || hasPvp || cfg.threatOverlay || cfg.drawTarget || cfg.showWorldBounds !== false || cfg.showFarmPath !== false
      || cfg.drawTopFood || cfg.crosshair || (cfg.crosshairStyle && cfg.crosshairStyle !== 'off') || cfg.waterTimer || cfg.dangerVignette
      || dmgNumbers.length > 0 || Boolean(clientState?.evolution?.pending) || Boolean(cfg.watchlist);
    dirty = overlaysAllowed && hasAny;
    if (dirty) {
      auto.drawArenaOverlays?.(ctx, clientState, view, cfg, innerWidth, innerHeight, auto.getSolverStats?.());
      if (!clientState?.arena?.isSelf || !cfg.arenaCleanMask) {
        auto.drawWorldOverlays(ctx, clientState, view, cfg, innerWidth, innerHeight);
      }
      drawDamageNumbers(now);
      auto.drawHudOverlays(ctx, clientState, view, cfg, innerWidth, innerHeight);
      drawWatchlistArrows();
      drawDangerVignetteAndWater(now);
      drawRareSlots();
      drawCrosshair();
    }
  }

  function cleanup(ev) {
    if (disposed) return;
    disposed = true;
    if (ev?.type === '__mope_hud_teardown' || ev?.type === '__mope_hud_teardown_hud') {
      try {
        sessionStorage.setItem('__mope_hud_hot_ui', JSON.stringify({
          masterEnabled: Boolean(cfg.masterEnabled),
          botMode: String(cfg.botMode || 'radar')
        }));
      } catch { /* ignore */ }
    }
    cancelAnimationFrame(rafId);
    stopHeartbeat();
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = 0;
      try { hud.save(cfg).catch(() => {}); } catch { /* ignore */ }
    }
    clearTimeout(toastTimer);
    holeSeekUntil = 0;
    timerRunning = false;
    drag = null;
    endPanicHole();
    try { auto.dispose?.(); } catch { /* ignore */ }
    if (rareAudioCtx) {
      try { rareAudioCtx.close().catch(() => {}); } catch { /* ignore */ }
      rareAudioCtx = null;
    }
    flushXpStats(true);
    try { chrome.storage.onChanged.removeListener(onStorageChanged); } catch { /* ignore */ }
    try { chrome.runtime.onMessage.removeListener(onRuntimeMsg); } catch { /* ignore */ }
    for (const [target, type, fn, opts] of listeners) {
      try { target.removeEventListener(type, fn, opts); } catch { /* ignore */ }
    }
    listeners.length = 0;
    pageStyle.remove();
    host.remove();
  }
  globalThis.__mopeHudCleanup = cleanup;
  on(window, 'pagehide', cleanup);
  on(window, '__mope_hud_teardown', cleanup);
  on(window, '__mope_hud_teardown_hud', cleanup);

  // ---------------------------------------------------------------- Запуск
  document.body.append(host);
  document.head.append(pageStyle);
  resize();
  apply();
  updateLiveTexts(0);
  if (hotReloaded) {
    try { toast('Hot-Reload OK (без F5)'); } catch { /* ignore */ }
  }
  document.dispatchEvent(new CustomEvent('mope-hud:ready'));
  rafId = requestAnimationFrame(frame);
})();
