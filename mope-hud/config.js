// Разделение конфигов: пользовательские настройки UI (chrome.storage.local) и отдельный версионированный слой физики/пресетов решателя.
globalThis.MopeHud = {
  STORAGE_KEY: 'mope_hud_v6',
  LEGACY_STORAGE_KEY: 'mope_hud_v5',

  ENGINE_STORAGE_KEY: 'mope_hud_engine_v8',
  ENGINE_SCHEMA_VERSION: 8,

  // Растёт, когда меняются значения по умолчанию, которые нужно применить и к сохранённым настройкам.
  CFG_VERSION: 11,

  PANEL_TABS: ['home', 'world', 'learn', 'system'],
  HUNT_LEVELS: ['off', 'near', 'active'],

  STATS_STORAGE_KEY: 'mope_hud_stats_v1',

  MODES: {
    off: 'Стоп',
    radar: 'Обзор',
    farm: 'Фарм',
    pvp: 'PVP',
    '1v1': '1v1',
    afk: 'АФК'
  },

  // Веса решателя по стилям. Совпадают с PRESETS в core/arena-solver.js (проверяет test-solver-core.js).
  SOLVER_PRESETS: {
    aggressive: {
      label: 'Aggressive',
      weights: {
        bite: 9.4,
        care: 0.9,
        threat: 5,
        immScale: 0.7,
        worst: 0.3,
        wall: 2.5,
        boost: 0.58,
        keep: 0.25,
        turnCommit: 0.9,
        turnLock: 4.2,
        backExpose: 1.6,
        rearIdle: 3,
        rearFlip: 1.5,
        angleAdv: 0.6,
        center: 0.8,
        waterAdv: 0.008
      }
    },
    balanced: {
      label: 'Balanced',
      weights: {
        bite: 9.4,
        care: 1.15,
        threat: 5,
        immScale: 0.7,
        worst: 0.48,
        wall: 2.5,
        boost: 0.58,
        keep: 0.25,
        turnCommit: 0.9,
        turnLock: 4.2,
        backExpose: 1.6,
        rearIdle: 3,
        rearFlip: 1.5,
        angleAdv: 0.6,
        center: 0.8,
        waterAdv: 0.008
      }
    },
    defensive: {
      label: 'Defensive',
      weights: {
        bite: 9.4,
        care: 1.5,
        threat: 5,
        immScale: 0.7,
        worst: 0.6,
        wall: 2.5,
        boost: 0.58,
        keep: 0.25,
        turnCommit: 0.9,
        turnLock: 4.2,
        backExpose: 1.6,
        rearIdle: 3,
        rearFlip: 1.5,
        angleAdv: 0.6,
        center: 0.8,
        waterAdv: 0.008
      }
    }
  },

  // Версионированный слой измеренной физики и параметров нового 1v1-решателя (core/arena-physics.js, core/arena-solver.js).
  // Пользовательские ползунки UI этот объект не перезаписывают.
  ENGINE_DEFAULTS: {
    schemaVersion: 8,
    calibratedAt: '2026-12-26',
    sourceFights: 45,
    physics: {
      baseSpeed: 57,           // px/s полный ход
      maxTurnRate: 8.6,        // rad/s, потолок поворота
      turnGain: 3.2,           // поворот затухает у цели: omega = err * gain
      turnAccel: 110,          // rad/s^2
      velGain: 9,              // 1/s, подстройка хода под курсор
      boostMul: 2.4,           // ~137 px/s в рывке
      boostDurationSec: 0.16,
      boostCdSec: 1.5,         // минимальный промежуток между рывками
      boostWaterCost: 2,
      waterRegenPerSec: 0,     // в бою вода сама не растёт
      biteWaterGain: 5,
      victimWaterLoss: 2,
      hpRegenPerSec: 0.45,
      knockbackSpeed: 165,     // отлетает укусивший
      victimKnockback: 62,     // укушенного сдвигает слабее
      knockbackDurSec: 0.15,
      tailOffsetRatio: 0.93,
      biteDistRatio: 1.0,
      biteMinDist: 1.5,
      biteMaxDist: 32,
      mouthOffsetRatio: 0.75,
      biteArcRad: 0.75,
      mouthArcRad: 1.0,
      biteDamage: 9.4,
      comboBonusPerStack: 0,
      biteCdSec: 3.0,          // укушенный неуязвим ~3 секунды
      wallDamagePerSec: 1.2,
      wallBurnRatio: 1.0,
      wallShrinkRate: 2.87,
      defaultArenaRadius: 186.5,
      defaultEntityRadius: 43
    },
    solver: {
      holdSec: 0.15,
      horizonSec: 1.05,
      stepDt: 0.05,
      cpuBudgetMs: 6
    },
    weights: {}                // точечные поправки поверх пресета стиля, например { turnLock: 5 }
  },

  // Пользовательские настройки UI (хранятся отдельно в chrome.storage.local).
  DEFAULTS: {
    cfgVersion: 11,
    enabled: true,
    masterEnabled: true,
    masterKey: 'F8',
    menuToggleKey: 'Insert',
    cleanScreenOnOff: true,
    humanOverrideMs: 450,

    menuOpen: true,
    menuX: 20,
    menuY: 90,
    panelCollapsed: false,
    panelOpacity: 94,
    weakPcMode: false,

    // Открытый раздел меню
    panelTab: 'home',

    // Управление приоритетом и фоном
    mousePriority: false,
    backgroundFarm: false,
    autoReconnect: false,
    farmTimerMin: 0,           // 0 = ∞ (без лимита)
    farmTimerAction: 'off',    // 'off' | 'hole_off'
    panelPos: { x: 20, y: 72 },

    // Режим: off | radar | farm | pvp | 1v1
    botMode: 'radar',

    // 1v1 Арена
    arenaSolverEnabled: true,
    arenaStyle: 'balanced',
    powerMode: 'legit',
    arenaAssistOverlay: true,
    arenaCleanMask: false,
    arenaDamageNumbers: true,
    arenaAutoScreenshot: false,
    arenaRecorderEnabled: true,
    arenaMaxWins: 0,
    arenaBlacklist: '',
    autoGl: false,
    autoGg: false,

    // Бой в мире (Open PvP)
    selfDefensePvp: true,
    worldAutoAbility: false,
    worldAutoDive: true,
    worldMoonwalkRetreat: false,
    worldTrick: 'off',           // 'off' | 'moonwalk' | 'spin' | 'feint' | 'zigzag'
    lockTargetKey: 'KeyR',

    // Макросы
    flickKey: 'KeyQ',
    flickAngleDeg: 180,
    flickBoost: false,
    panicHoleKey: 'KeyE',
    evolveHotkeys: true,
    rareAlertSound: true,

    // Карта и защита биомов
    mapPreset: 'moscow',
    biomeMargin: 180,
    targetBiome: 'auto',         // 'auto' | 'arctic' | 'land' | 'ocean' | 'desert'
    rareSameBiomeOnly: true,
    showWorldBounds: false,
    showFarmPath: true,
    evolutionPath: 'own_biome',

    // Фарм и выживание
    farmRadius: 1200,
    farmSafeDist: 320,
    pileBias: 65,              // 0 = ближайшая еда, 100 = самые большие скопления
    drawTarget: true,
    drawTopFood: false,

    // Охота на животных меньше тебя: off | near (попутно) | active
    huntSmaller: 'near',
    huntKey: 'KeyH',
    waterSeek: 45,
    waterCritical: 20,
    evadeDist: 300,
    useHoles: true,
    useClimb: true,
    useBoost: true,
    useDive: true,
    duckFarm: false,
    combatRange: 520,
    combatRetreatHp: 40,
    combatAutoAbility: true,
    combatAbilityRange: 200,

    // Визуал
    waterTimer: true,
    dangerVignette: true,

    threatOverlay: true,
    threatAlertRange: 750,
    threatShowArrows: true,
    threatShowLines: false,
    threatShowBanner: true,

    crosshair: true,
    crosshairStyle: 'cross',
    crosshairColor: '#22c55e',
    crosshairSize: 12,
    hideCursor: false,

    // Автоматизация жизненного цикла
    autoRespawn: false,
    autoRespawnDelay: 1200,
    autoRespawnNick: '',
    autoRespawnBiome: 'auto',

    autoEvolve: false,
    autoEvolveRare: true,
    autoEvolveBiome: 'auto',
    autoEvolvePriority: '',
    autoEvolveDelay: 350,

    // Друзья и watchlist
    friendsList: '',
    watchlist: '',

    // Опциональные декоративные/legacy поля
    nick: ''
  },

  normalize(saved) {
    const cfg = { ...this.DEFAULTS, panelPos: { ...this.DEFAULTS.panelPos } };
    if (saved && typeof saved === 'object') {
      for (const key of Object.keys(cfg)) {
        if (key === 'panelPos') continue;
        if (typeof saved[key] === typeof cfg[key]) {
          if (typeof cfg[key] === 'number' && !Number.isFinite(saved[key])) continue;
          cfg[key] = saved[key];
        }
      }
      if (saved.panelPos && typeof saved.panelPos === 'object') {
        const px = Number(saved.panelPos.x);
        const py = Number(saved.panelPos.y);
        if (Number.isFinite(px) && Number.isFinite(py)) {
          cfg.panelPos = { x: Math.round(px), y: Math.round(py) };
          cfg.menuX = cfg.panelPos.x;
          cfg.menuY = cfg.panelPos.y;
        }
      } else if (Number.isFinite(Number(saved.menuX)) && Number.isFinite(Number(saved.menuY))) {
        cfg.panelPos = { x: Math.round(Number(saved.menuX)), y: Math.round(Number(saved.menuY)) };
      }
      this.migrate(saved, cfg);
    }
    // Прежний режим HUNT — это фарм с активной охотой.
    if (cfg.botMode === 'hunt') {
      cfg.botMode = 'farm';
      cfg.huntSmaller = 'active';
    }
    if (!this.MODES[cfg.botMode]) cfg.botMode = this.DEFAULTS.botMode;
    if (!this.SOLVER_PRESETS[cfg.arenaStyle] && cfg.arenaStyle !== 'auto') cfg.arenaStyle = this.DEFAULTS.arenaStyle;
    if (cfg.powerMode !== 'rage' && cfg.powerMode !== 'legit') cfg.powerMode = 'legit';
    if (!this.PANEL_TABS.includes(cfg.panelTab)) {
      cfg.panelTab = { farm: 'world', hunt: 'world', safe: 'world', evo: 'world', arena: 'home', world1v1: 'home', view: 'system' }[cfg.panelTab] || 'home';
    }
    if (!this.HUNT_LEVELS.includes(cfg.huntSmaller)) cfg.huntSmaller = 'near';
    if (cfg.evolutionPath === 'adaptive') cfg.evolutionPath = 'adaptive';
    else cfg.evolutionPath = 'own_biome';
    cfg.targetBiome = 'auto';
    cfg.pileBias = Math.max(0, Math.min(100, Math.round(cfg.pileBias)));
    cfg.cfgVersion = this.CFG_VERSION;
    if (cfg.farmTimerAction !== 'hole_off') cfg.farmTimerAction = 'off';
    if (!['auto', 'arctic', 'land', 'ocean', 'desert'].includes(cfg.targetBiome)) cfg.targetBiome = 'auto';
    if (cfg.evolutionPath !== 'adaptive') cfg.evolutionPath = 'own_biome';
    if (!['off', 'dot', 'cross'].includes(cfg.crosshairStyle)) cfg.crosshairStyle = 'cross';
    if (!['off', 'moonwalk', 'spin', 'feint', 'zigzag'].includes(cfg.worldTrick)) cfg.worldTrick = 'off';
    cfg.crosshairSize = Math.max(4, Math.min(32, Math.round(Number(cfg.crosshairSize) || 12)));
    cfg.arenaMaxWins = Math.max(0, Math.min(9999, Math.round(Number(cfg.arenaMaxWins) || 0)));
    if (typeof cfg.mapPreset !== 'string' || !cfg.mapPreset.trim()) cfg.mapPreset = 'moscow';
    cfg.mapPreset = cfg.mapPreset.trim().toLowerCase();
    cfg.biomeMargin = Math.max(60, Math.min(450, Math.round(Number(cfg.biomeMargin) || 180)));
    cfg.farmTimerMin = Math.max(0, Math.min(480, Math.round(Number(cfg.farmTimerMin) || 0)));
    cfg.humanOverrideMs = Math.max(150, Math.min(2000, Math.round(cfg.humanOverrideMs)));
    cfg.panelOpacity = Math.max(45, Math.min(100, Math.round(cfg.panelOpacity)));
    cfg.flickAngleDeg = Math.max(120, Math.min(180, Math.round(cfg.flickAngleDeg)));
    if (!cfg.masterKey || typeof cfg.masterKey !== 'string') cfg.masterKey = 'F8';
    if (!cfg.menuToggleKey || typeof cfg.menuToggleKey !== 'string') cfg.menuToggleKey = 'Insert';
    if (!cfg.lockTargetKey || typeof cfg.lockTargetKey !== 'string') cfg.lockTargetKey = 'KeyR';
    return cfg;
  },

  migrate(saved, cfg) {
    // Настройки до 7.0: расширяем обзор еды и убираем с экрана лишние линии.
    if (!(saved.cfgVersion >= 7)) {
      cfg.farmRadius = Math.max(cfg.farmRadius, this.DEFAULTS.farmRadius);
      cfg.drawTopFood = false;
      cfg.showWorldBounds = false;
      cfg.threatShowLines = false;
      cfg.panelTab = { '1v1': 'arena', farm: 'farm', view: 'view' }[saved.panelTab] || 'home';
    }
    if (!(saved.cfgVersion >= 8)) {
      if (saved.selfDefensePvp === undefined) cfg.selfDefensePvp = true;
      if (saved.worldAutoAbility === undefined) cfg.worldAutoAbility = false;
      if (saved.worldAutoDive === undefined) cfg.worldAutoDive = true;
      if (!saved.lockTargetKey) cfg.lockTargetKey = 'KeyR';
    }
    if (!(saved.cfgVersion >= 10)) {
      // Старый mousePriority был временной паузой на 450 мс; после перевода в абсолютный режим сбрасываем его один раз.
      cfg.mousePriority = false;
    }
    if (saved.botMode === 'tailbite') cfg.botMode = '1v1';
    if (saved.botMode === undefined) {
      if (saved.combatEnabled) cfg.botMode = '1v1';
      else if (saved.farmEnabled) cfg.botMode = 'farm';
    }
    if (cfg.autoEvolveBiome === 'any') cfg.autoEvolveBiome = 'auto';
    if (saved.autoEvolveStrategy && saved.autoEvolveStrategy !== 'priority') cfg.autoEvolvePriority = '';
  },

  normalizeEngine(saved) {
    const base = this.ENGINE_DEFAULTS;
    const out = {
      schemaVersion: this.ENGINE_SCHEMA_VERSION,
      calibratedAt: typeof saved?.calibratedAt === 'string' ? saved.calibratedAt : base.calibratedAt,
      sourceFights: Number.isFinite(saved?.sourceFights) ? saved.sourceFights : base.sourceFights,
      physics: { ...base.physics },
      solver: { ...base.solver },
      weights: {}
    };
    if (saved && saved.schemaVersion === this.ENGINE_SCHEMA_VERSION) {
      if (saved.physics && typeof saved.physics === 'object') {
        for (const k of Object.keys(base.physics)) {
          const v = saved.physics[k];
          if (typeof v === 'number' && Number.isFinite(v)) out.physics[k] = v;
        }
      }
      if (saved.solver && typeof saved.solver === 'object') {
        for (const k of Object.keys(base.solver)) {
          const v = saved.solver[k];
          if (typeof v === 'number' && Number.isFinite(v)) out.solver[k] = v;
        }
      }
      if (saved.weights && typeof saved.weights === 'object') {
        for (const k of Object.keys(this.SOLVER_PRESETS.balanced.weights)) {
          const v = saved.weights[k];
          if (typeof v === 'number' && Number.isFinite(v)) out.weights[k] = v;
        }
      }
    }
    return out;
  },

  async load() {
    const res = await chrome.storage.local.get([this.STORAGE_KEY, this.LEGACY_STORAGE_KEY]);
    const raw = res[this.STORAGE_KEY] || res[this.LEGACY_STORAGE_KEY];
    return this.normalize(raw);
  },

  save(cfg) {
    const clean = this.normalize(cfg);
    return chrome.storage.local.set({ [this.STORAGE_KEY]: clean });
  },

  async loadEngine() {
    const res = await chrome.storage.local.get(this.ENGINE_STORAGE_KEY);
    return this.normalizeEngine(res[this.ENGINE_STORAGE_KEY]);
  },

  saveEngine(engineCfg) {
    const clean = this.normalizeEngine(engineCfg);
    return chrome.storage.local.set({ [this.ENGINE_STORAGE_KEY]: clean });
  },

  getPresetWeights(style) {
    const preset = this.SOLVER_PRESETS[style] || this.SOLVER_PRESETS.balanced;
    return { ...preset.weights };
  }
};
