// Решения бота: угрозы, выживание, выбор еды и добычи, плавное руление. Отрисовка оверлеев и радара внизу файла.
globalThis.MopeAutomation = (() => {
  'use strict';

  const GD = globalThis.MopeGameData;
  const MAPS = globalThis.MopeMaps;
  const GRID = globalThis.MopeFarmGrid;
  const SG = globalThis.MopeSpatialGuard;
  const BR = globalThis.MopeTargetBrain;
  const WC = globalThis.MopeWorldCombat;

  const TICK_MS = 50;
  const ARENA_TICK_MS = 32;
  const CHAT_MIN_MS = 2500;
  const RESPAWN_RETRY_MS = 1500;
  const EVOLVE_RETRY_MS = 1500;
  const EDGE_MARGIN = 220; // отступ от края карты
  const BORDER_MARGIN = 160; // на столько заходим вглубь безопасного биома
  const FOE_SPEED = 260; // пока скорость хищника не измерена
  const BOOST_MIN_RESOURCE = 25; // рывок тратит воду
  const FLYERS = new Set(['pigeon', 'macaw', 'toucan', 'snowy_owl', 'pelican', 'falcon', 'vulture', 'eagle', 'pterodactyl']);
  const ESCAPE_ABILITIES = new Set([
    ...FLYERS, 'kangaroo_rat', 'mouse', 'rabbit', 'desert_chipmunk', 'meerkat', 'mole', 'gazelle',
    'cheetah', 'zebra', 'donkey', 'giraffe', 'ostrich', 'camel', 'shark', 'orca', 'kraken', 'blue_whale'
  ]);
  const FARM_ABILITIES = new Set(['elephant', 'yeti', 'mammoth', 'cheetah', 'gazelle', 'ostrich', 'zebra', 'camel', 'lion']);
  const PROJECTILE_ABILITIES = new Set([
    'cobra', 'rattle_snake', 'black_widow', 'giant_spider', 'dragon', 'phoenix', 'lava_monster',
    'dino_monster', 'sea_monster', 'black_dragon', 'king_dragon', 'bison', 'snowy_owl', 'eagle', 'pigeon'
  ]);
  const DEFENSIVE_ABILITIES = new Set([
    'armadillo', 'crab', 'king_crab', 'turtle', 'hedgehog', 'pufferfish'
  ]);
  const PROJ_SPEED = 520;
  const WORKER_TIMEOUT_MS = 35;     // дольше не ждём: считаем синхронно
  const WORKER_HANG_MS = 1000;      // столько занятый воркер считается зависшим и пересоздаётся
  const RESULT_MAX_AGE_MS = 80;     // ответ на более старый снимок уже нельзя исполнять
  const WORKER_MAX_FAILS = 3;
  const REMATCH_HP_JUMP = 25;       // в бою здоровье так не растёт: значит, начался новый бой

  // Состояние Arena Solver (новый трекер + Blob Web Worker + синхронный fallback при ошибке/таймауте > 35 мс).
  // Кросс-матчевая память соперников (mope_hud_learn_v1): запоминает стиль оппонента (пассив/агро) для мгновенной адаптации в реванше.
  const LEARN_STORAGE_KEY = 'mope_hud_learn_v1';
  const learnStore = { loaded: false, opponents: {}, totalFights: 0, wins: 0, losses: 0 };
  function normOppKey(name) {
    return String(name || '').toLowerCase().replace(/\s+/g, ' ').trim().slice(0, 32);
  }
  function loadLearnStore() {
    if (learnStore.loaded) return;
    learnStore.loaded = true;
    try {
      if (typeof chrome !== 'undefined' && chrome.storage?.local) {
        chrome.storage.local.get(LEARN_STORAGE_KEY, (res) => {
          const d = res && res[LEARN_STORAGE_KEY];
          if (d && typeof d === 'object') {
            learnStore.opponents = d.opponents && typeof d.opponents === 'object' ? d.opponents : {};
            learnStore.totalFights = Number(d.totalFights) || 0;
            learnStore.wins = Number(d.wins) || 0;
            learnStore.losses = Number(d.losses) || 0;
          }
        });
      }
    } catch { /* ignore */ }
  }
  function saveOppLearning(oppName, profile, myHp, oppHp) {
    const key = normOppKey(oppName);
    if (!key || !profile || (profile.samples || 0) < 15) return;
    const prev = learnStore.opponents[key] || { passive: profile.passive, aggro: profile.aggro, fights: 0, wins: 0, losses: 0 };
    const alpha = prev.fights > 0 ? 0.35 : 1.0;
    const won = Number.isFinite(myHp) && Number.isFinite(oppHp) ? myHp > oppHp : null;
    learnStore.opponents[key] = {
      passive: Math.round((prev.passive + (profile.passive - prev.passive) * alpha) * 100) / 100,
      aggro: Math.round((prev.aggro + (profile.aggro - prev.aggro) * alpha) * 100) / 100,
      fights: (prev.fights || 0) + 1,
      wins: (prev.wins || 0) + (won === true ? 1 : 0),
      losses: (prev.losses || 0) + (won === false ? 1 : 0),
      updatedAt: Date.now()
    };
    learnStore.totalFights++;
    if (won === true) learnStore.wins++;
    else if (won === false) learnStore.losses++;
    // Ограничиваем словарь 100 последними соперниками.
    const keys = Object.keys(learnStore.opponents);
    if (keys.length > 100) {
      keys.sort((a, b) => (learnStore.opponents[a].updatedAt || 0) - (learnStore.opponents[b].updatedAt || 0));
      for (let i = 0; i < keys.length - 100; i++) delete learnStore.opponents[keys[i]];
    }
    try {
      if (typeof chrome !== 'undefined' && chrome.storage?.local) {
        chrome.storage.local.set({ [LEARN_STORAGE_KEY]: { opponents: learnStore.opponents, totalFights: learnStore.totalFights, wins: learnStore.wins, losses: learnStore.losses } });
      }
    } catch { /* ignore */ }
  }
  globalThis.MopeLearnStore = learnStore;

  const solverCtrl = {
    worker: null,
    workerUrl: '',
    initStarted: false,
    workerFailed: false,
    lastError: '',
    seq: 0,
    pendingId: 0,
    pendingAt: 0,
    lastResult: null,
    lastResultId: 0,
    lastResultAt: -Infinity,   // момент снимка, по которому посчитан ответ
    epochFirstId: 1,           // ответы с меньшим номером относятся к прошлому бою
    workerBusyId: 0,           // задача, на которую воркер ещё не ответил (в том числе после таймаута)
    workerBusyAt: 0,
    workerFails: 0,
    fightArenaId: '',
    fightStartedAt: 0,
    fightStartedNow: 0,
    fightMyHp: NaN,
    fightOppHp: NaN,
    lastBoostResultId: -1,
    lastActionId: '',
    lastPhase: 'open',
    lastSolveMs: 0,
    lastLeadMs: 0,
    lastDelayMs: 0,
    lastMyImm: 0,
    lastOppImm: 0,
    lastNow: 0,
    lastBoostAt: -Infinity,
    mode: 'sync',
    oppBoostAt: -Infinity,
    oppLastId: '',
    oppEstWater: 85,
    oppEstWaterAt: 0,
    oppLastCombo: 0,
    oppLastBiteAt: -Infinity,
    oppHist: [],
    lastAngle: NaN,
    lastTurnSign: 0,
    lastTurnLock: 0,
    lastMyWater: NaN,
    lastMyCombo: 0,
    lastPassiveWaterGainAt: 0,
    lastOppTag: '',
    lastOppStyle: 'balanced',
    statusText: '',
    tracker: globalThis.MopeArenaPredictor?.createTracker?.() || null,
    oppProfiler: globalThis.MopeArenaSolver?.createOppProfiler?.() || null,
    lastMacroPhase: 'ENGAGE',
    projBuf: globalThis.MopeArenaPhysics?.createState?.() || null
  };

  function resolveArenaSides(state) {
    const a = state?.arena;
    const p = state?.player;
    if (!a || !p) return null;
    const pid = String(p.id || '');
    const p1Id = String(a.player1Id || a.p1?.id || '');
    const p2Id = String(a.player2Id || a.p2?.id || '');
    const isP1 = Boolean(pid && pid === p1Id);
    const isP2 = Boolean(pid && pid === p2Id);
    if (!a.isSelf && !isP1 && !isP2) return null;
    const mySide = isP2 ? a.p2 : (isP1 ? a.p1 : null);
    const opp = isP2 ? a.p1 : (isP1 ? a.p2 : a.opponent);
    if (!opp) return null;
    return { isP1: !isP2, mySide, opp };
  }

  let cachedEngineCfg = null;
  function loadEngineCfg() {
    if (cachedEngineCfg) return cachedEngineCfg;
    if (globalThis.MopeHud?.ENGINE_DEFAULTS) {
      cachedEngineCfg = globalThis.MopeHud.normalizeEngine(globalThis.MopeHud.ENGINE_DEFAULTS);
      if (typeof globalThis.MopeHud.loadEngine === 'function' && typeof chrome !== 'undefined' && chrome.storage?.local) {
        globalThis.MopeHud.loadEngine().then((e) => { cachedEngineCfg = e; }).catch(() => {});
      }
    }
    return cachedEngineCfg;
  }

  // Ответ не годится: угол больше не исполняем, следующий такт посчитает синхронно.
  function dropWorkerResult(reason, superseded) {
    solverCtrl.lastError = reason;
    if (!superseded) solverCtrl.lastResult = null;
    if (++solverCtrl.workerFails >= WORKER_MAX_FAILS) stopSolverWorker(true);
  }

  function stopSolverWorker(forGood) {
    try { solverCtrl.worker?.terminate(); } catch { /* ignore */ }
    solverCtrl.worker = null;
    solverCtrl.workerBusyId = 0;
    solverCtrl.pendingId = 0;
    solverCtrl.mode = 'sync';
    solverCtrl.workerFailed = Boolean(forGood);
    solverCtrl.initStarted = false;
  }

  try {
    const onSolverTear = () => {
      window.removeEventListener('__mope_hud_teardown', onSolverTear);
      stopSolverWorker(false);
    };
    window.addEventListener('__mope_hud_teardown', onSolverTear);
  } catch { /* ignore */ }

  function onWorkerMessage(msg) {
    if (!msg || (msg.type !== 'result' && msg.type !== 'error')) return;
    const id = msg.id || 0;
    if (id === solverCtrl.workerBusyId) solverCtrl.workerBusyId = 0;
    if (id === solverCtrl.pendingId) solverCtrl.pendingId = 0;
    // Прошлый бой или ответ, который уже обогнал более свежий расчёт.
    const superseded = id < solverCtrl.epochFirstId || id < solverCtrl.lastResultId;
    if (msg.type === 'error' || !Number.isFinite(msg.result?.angle)) {
      dropWorkerResult(msg.type === 'error' ? String(msg.error || 'worker solve error') : 'worker returned invalid angle', superseded);
      return;
    }
    solverCtrl.workerFails = 0;
    if (superseded) return;
    solverCtrl.lastResult = msg.result;
    solverCtrl.lastResultId = id;
    solverCtrl.lastResultAt = (typeof performance !== 'undefined' ? performance.now() : Date.now());
    solverCtrl.lastActionId = msg.result.actionId || '';
    solverCtrl.lastPhase = msg.result.phase || 'open';
    solverCtrl.lastSolveMs = msg.result.elapsedMs || 0;
    if (Number.isFinite(msg.result.leadMs)) solverCtrl.lastLeadMs = msg.result.leadMs;
    solverCtrl.lastError = '';
  }

  function ensureSolverWorker() {
    if (solverCtrl.initStarted || solverCtrl.workerFailed) return;
    if (typeof Worker !== 'function' || typeof Blob !== 'function' || typeof chrome === 'undefined' || !chrome.runtime?.getURL) {
      solverCtrl.workerFailed = true;
      solverCtrl.mode = 'sync';
      return;
    }
    solverCtrl.initStarted = true;
    const files = ['core/arena-physics.js', 'core/predictor.js', 'core/arena-solver.js', 'solver-worker.js'];
    Promise.all(files.map((f) => fetch(chrome.runtime.getURL(f)).then((r) => {
      if (!r.ok) throw new Error(`fetch ${f}`);
      return r.text();
    }))).then((sources) => {
      const code = sources.join('\n;\n');
      const blob = new Blob([code], { type: 'application/javascript' });
      const url = URL.createObjectURL(blob);
      solverCtrl.workerUrl = url;
      const w = new Worker(url);
      let urlRevoked = false;
      const revokeLater = () => {
        if (urlRevoked) return;
        urlRevoked = true;
        try { URL.revokeObjectURL(url); } catch { /* ignore */ }
      };
      setTimeout(revokeLater, 5000);
      w.addEventListener('message', (e) => {
        revokeLater();
        if (solverCtrl.worker === w) onWorkerMessage(e.data);
      });
      w.addEventListener('error', (err) => {
        revokeLater();
        if (solverCtrl.worker !== w) return;
        dropWorkerResult(String(err?.message || 'worker crashed'));
        stopSolverWorker(true);
      });
      solverCtrl.worker = w;
      solverCtrl.mode = 'worker';
    }).catch((err) => {
      solverCtrl.workerFailed = true;
      solverCtrl.mode = 'sync';
      solverCtrl.lastError = String(err?.message || 'worker init failed');
    });
  }

  function buildArenaInput(state, now) {
    const sides = resolveArenaSides(state);
    if (!sides) return null;
    const arena = state.arena;
    const p = state.player;
    const myEnt = sides.mySide || p;
    const opp = sides.opp;
    const isP1 = sides.isP1;
    const myCombo = isP1 ? (arena.combo1 || 0) : (arena.combo2 || 0);
    const oppCombo = isP1 ? (arena.combo2 || 0) : (arena.combo1 || 0);

    // Оценка рывков/воды соперника по новым измеренным правилам (вода в арене сама не растёт, +5 за укус, -2 за рывок).
    const myId = String(myEnt.id || p.id || '');
    const oppId = String(opp.id || '');
    const myHp = Number.isFinite(myEnt.hp) ? myEnt.hp : p.hp;
    const oppHp = Number.isFinite(opp.hp) ? opp.hp : 100;
    const arenaId = String(arena.id || '');
    const startedAt = Number(arena.startedAt) || 0;
    // Реванш с тем же соперником: другая арена, другое время старта или здоровье обоих разом вернулось.
    const rematch = Boolean(
      (arenaId && solverCtrl.fightArenaId && arenaId !== solverCtrl.fightArenaId)
      || (startedAt && solverCtrl.fightStartedAt && startedAt !== solverCtrl.fightStartedAt)
      || myHp - solverCtrl.fightMyHp > REMATCH_HP_JUMP
      || oppHp - solverCtrl.fightOppHp > REMATCH_HP_JUMP
    );
    if (arenaId) solverCtrl.fightArenaId = arenaId;
    if (startedAt) solverCtrl.fightStartedAt = startedAt;
    solverCtrl.fightMyHp = myHp;
    solverCtrl.fightOppHp = oppHp;
    if (solverCtrl.oppLastId !== oppId || rematch) {
      solverCtrl.oppLastId = oppId;
      solverCtrl.epochFirstId = solverCtrl.seq + 1;
      solverCtrl.pendingId = 0;
      solverCtrl.lastResultAt = -Infinity;
      solverCtrl.oppBoostAt = -Infinity;
      solverCtrl.oppEstWater = Number.isFinite(opp.water) ? opp.water : (opp.lowResource ? 15 : 85);
      solverCtrl.oppEstWaterAt = now;
      solverCtrl.oppLastCombo = oppCombo;
      solverCtrl.oppLastBiteAt = -Infinity;
      solverCtrl.oppHist = [];
      solverCtrl.humanEye = null;
      solverCtrl.lastOppTag = '';
      solverCtrl.lastOppStyle = 'balanced';
      solverCtrl.lastBoostAt = -Infinity;
      solverCtrl.lastAngle = NaN;
      solverCtrl.human = null;
      solverCtrl.lastTurnSign = 0;
      solverCtrl.lastTurnLock = 0;
      solverCtrl.lastMyWater = Number.isFinite(p.water) ? p.water : NaN;
      solverCtrl.lastMyCombo = myCombo;
      solverCtrl.lastPassiveWaterGainAt = now;
      solverCtrl.lastResult = null;
      solverCtrl.lastResultId = 0;
      solverCtrl.lastBoostResultId = -1;
      solverCtrl.fightStartedNow = now;
      loadLearnStore();
      if (solverCtrl.oppLastName && solverCtrl.oppProfiler) {
        saveOppLearning(solverCtrl.oppLastName, solverCtrl.oppProfiler.get(), solverCtrl.fightMyHp, solverCtrl.fightOppHp);
      }
      solverCtrl.oppLastName = String(opp.name || opp.nick || '').trim();
      solverCtrl.tracker?.reset?.('');
      const known = learnStore.opponents[normOppKey(solverCtrl.oppLastName)];
      solverCtrl.oppProfiler?.reset?.(known ? { passive: known.passive, aggro: known.aggro } : null);
      solverCtrl.lastMacroPhase = 'ENGAGE';
    }
    if (!solverCtrl.fightStartedNow) solverCtrl.fightStartedNow = now;
    const eng = loadEngineCfg();
    const Phys = globalThis.MopeArenaPhysics;
    const phys = Phys?.mergePhysics ? Phys.mergePhysics(eng?.physics) : (eng?.physics || {});
    const biteWaterGain = Number.isFinite(phys.biteWaterGain) ? phys.biteWaterGain : 5;
    const boostWaterCost = Number.isFinite(phys.boostWaterCost) ? phys.boostWaterCost : 2;
    const waterRegenPerSec = Number.isFinite(phys.waterRegenPerSec) ? phys.waterRegenPerSec : 0;
    const boostCdSec = Number.isFinite(phys.boostCdSec) ? phys.boostCdSec : 1.5;

    if (oppCombo !== solverCtrl.oppLastCombo) {
      if (oppCombo > solverCtrl.oppLastCombo) solverCtrl.oppEstWater = Math.min(100, solverCtrl.oppEstWater + biteWaterGain);
      solverCtrl.oppLastCombo = oppCombo;
      solverCtrl.oppLastBiteAt = now;
    }

    const myVx = Number.isFinite(myEnt.combatVx) ? myEnt.combatVx : (Number.isFinite(p.combatVx) ? p.combatVx : (p.vx || 0));
    const myVy = Number.isFinite(myEnt.combatVy) ? myEnt.combatVy : (Number.isFinite(p.combatVy) ? p.combatVy : (p.vy || 0));
    const oppVx = Number.isFinite(opp.combatVx) ? opp.combatVx : (opp.vx || 0);
    const oppVy = Number.isFinite(opp.combatVy) ? opp.combatVy : (opp.vy || 0);

    const baseSpd = phys.baseSpeed || 57;
    const oppSpd = Math.hypot(oppVx, oppVy);
    const oppFwd = oppVx * Math.cos(opp.angle || 0) + oppVy * Math.sin(opp.angle || 0);
    const recentKb = (now - solverCtrl.oppLastBiteAt) < 450;
    const oppBoosting = Boolean(!recentKb && oppSpd < 280 && (opp.boosting || oppFwd > baseSpd * 1.35 || oppSpd > baseSpd * 1.35));
    const oppBoostGapMs = 900;
    if (Number.isFinite(opp.water) && opp.water < 100) {
      solverCtrl.oppEstWater = opp.water;
      solverCtrl.oppEstWaterAt = now;
    } else {
      const dtW = solverCtrl.oppEstWaterAt > 0 ? Math.max(0, Math.min(0.5, (now - solverCtrl.oppEstWaterAt) / 1000)) : 0;
      if (opp.lowResource) solverCtrl.oppEstWater = Math.min(solverCtrl.oppEstWater, 15);
      else if (oppBoosting && now - solverCtrl.oppBoostAt > oppBoostGapMs) solverCtrl.oppEstWater = Math.max(0, solverCtrl.oppEstWater - boostWaterCost);
      else if (!oppBoosting && dtW > 0 && waterRegenPerSec > 0) solverCtrl.oppEstWater = Math.min(100, solverCtrl.oppEstWater + waterRegenPerSec * dtW);
      solverCtrl.oppEstWaterAt = now;
    }
    if (oppBoosting && now - solverCtrl.oppBoostAt > oppBoostGapMs) {
      solverCtrl.oppBoostAt = now;
    }
    const oppWater = opp.lowResource ? Math.min(15, solverCtrl.oppEstWater) : solverCtrl.oppEstWater;
    solverCtrl.oppHist.push({
      t: now, x: opp.x, y: opp.y, vx: oppVx, vy: oppVy,
      angle: opp.angle || 0, angularVel: opp.angularVel || 0, radius: opp.radius || 43,
      water: oppWater, lowResource: Boolean(opp.lowResource),
      boosting: oppBoosting
    });
    while (solverCtrl.oppHist.length > 40 || (solverCtrl.oppHist.length && now - solverCtrl.oppHist[0].t > 1800)) {
      solverCtrl.oppHist.shift();
    }
    const oppBoostCd = Math.max(0, (boostCdSec * 1000 - (now - solverCtrl.oppBoostAt)) / 1000);
    const myBoostCd = Math.max(0, (boostCdSec * 1000 - (now - solverCtrl.lastBoostAt)) / 1000);
    const myR = Math.max(12, myEnt.radius || p.radius || 43);
    const oppR = Math.max(12, opp.radius || 43);

    return {
      p1: {
        id: myId,
        species: String(myEnt.species || p.species || '').toLowerCase(),
        resourceType: String(p.resourceType || ''),
        x: Number.isFinite(myEnt.x) ? myEnt.x : p.x,
        y: Number.isFinite(myEnt.y) ? myEnt.y : p.y,
        vx: myVx, vy: myVy,
        angle: Number.isFinite(myEnt.angle) ? myEnt.angle : (p.angle || 0),
        angularVel: myEnt.angularVel || p.angularVel || 0,
        radius: myR, hp: Number.isFinite(myEnt.hp) ? myEnt.hp : p.hp, water: Number.isFinite(p.water) ? p.water : 100,
        boosting: Boolean(p.boosting || myEnt.boosting), boostCd: myBoostCd, biteCombo: myCombo
      },
      p2: {
        id: oppId,
        species: String(opp.species || '').toLowerCase(),
        x: opp.x, y: opp.y, vx: oppVx, vy: oppVy,
        angle: opp.angle || 0, angularVel: opp.angularVel || 0,
        radius: oppR, hp: Number.isFinite(opp.hp) ? opp.hp : 100, water: oppWater,
        boosting: oppBoosting, boostCd: oppBoostCd, biteCombo: oppCombo,
        lowResource: Boolean(opp.lowResource)
      },
      arena: {
        id: String(arena.id || ''),
        cx: arena.cx, cy: arena.cy,
        r: Math.max(50, arena.r || arena.outerR || (myR >= 70 ? 236.5 : 186.5)),
        shrinkRate: arena.shrinkRate || (phys.wallShrinkRate || 2.87),
        timerSec: arena.timerSec || 0
      },
      phys
    };
  }

  function runArenaSolver(state, cfg, now, emit, dispatchLatencyMs, typingNow = false) {
    const input = buildArenaInput(state, now);
    if (!input) {
      solverCtrl.lastError = 'arena sides unresolved';
      return null;
    }
    solverCtrl.lastNow = now;
    ensureSolverWorker();

    const eng = loadEngineCfg();
    const Phys = globalThis.MopeArenaPhysics;
    const phys = input.phys || (Phys?.mergePhysics ? Phys.mergePhysics(eng?.physics) : (eng?.physics || {}));
    const sCfg = { ...(eng?.solver || {}) };
    const burstCdMs = Math.max(400, Math.round((phys.boostCdSec || 1.5) * 1000));

    // Трекер задержки и 3-секундной неуязвимости (core/predictor.js).
    if (!solverCtrl.tracker && globalThis.MopeArenaPredictor?.createTracker) {
      solverCtrl.tracker = globalThis.MopeArenaPredictor.createTracker();
    }
    if (!solverCtrl.projBuf && Phys?.createState) {
      solverCtrl.projBuf = Phys.createState();
    }
    if (Phys?.getBiteMaxDist) {
      phys.biteMaxP1 = Phys.getBiteMaxDist(input.p1.species, phys);
      phys.biteMaxP2 = Phys.getBiteMaxDist(input.p2.species, phys);
    }
    let proj = null;
    if (solverCtrl.tracker) {
      const elapsedSec = solverCtrl.fightStartedNow > 0 ? Math.max(0, (now - solverCtrl.fightStartedNow) / 1000) : 0;
      let oppSeen = input.p2;
      if (cfg.powerMode !== 'rage' && globalThis.MopeArenaSolver?.createHumanEye) {
        const eye = solverCtrl.humanEye || (solverCtrl.humanEye = globalThis.MopeArenaSolver.createHumanEye());
        const seen = eye.see(now, input.p2, null);
        if (seen && Number.isFinite(seen.x)) oppSeen = seen;
      }
      solverCtrl.tracker.observe(
        now,
        { id: input.p1.id, x: input.p1.x, y: input.p1.y, angle: input.p1.angle, hp: input.p1.hp, radius: input.p1.radius, water: input.p1.water, biteCombo: input.p1.biteCombo, boosting: input.p1.boosting },
        { id: oppSeen.id || input.p2.id, x: oppSeen.x, y: oppSeen.y, angle: oppSeen.angle || 0, hp: input.p2.hp, radius: input.p2.radius, water: input.p2.water, biteCombo: input.p2.biteCombo, boosting: input.p2.boosting },
        input.arena,
        { phys, rttMs: state.rttMs || 60, dispatchMs: dispatchLatencyMs || 8, elapsedSec }
      );
      proj = solverCtrl.tracker.project(now, input.arena, { me: input.p1.water, opp: input.p2.water }, phys, solverCtrl.projBuf);
      if (solverCtrl.tracker.state.oppBoostAt > -1e8) {
        solverCtrl.oppBoostAt = solverCtrl.tracker.state.oppBoostAt;
      }
    }

    const leadMs = proj ? Math.round(proj.leadMs || 0) : 0;
    const delayMs = proj ? Math.round(proj.delayMs || 0) : 0;
    const myImm = proj && Phys ? proj.state[Phys.P1_IFRAME] : 0;
    const oppImm = proj && Phys ? proj.state[Phys.P2_IFRAME] : 0;
    const solveState = proj ? proj.state : input;
    const myWaterNow = input.p1.water;
    const myComboNow = input.p1.biteCombo || 0;
    if (Number.isFinite(solverCtrl.lastMyWater)) {
      const dwMy = myWaterNow - solverCtrl.lastMyWater;
      // Пассивный прирост воды (не от +5 за укус).
      if (dwMy > 0 && dwMy <= 3 && myComboNow === solverCtrl.lastMyCombo) {
        solverCtrl.lastPassiveWaterGainAt = now;
      }
    } else {
      solverCtrl.lastPassiveWaterGainAt = now;
    }
    solverCtrl.lastMyWater = myWaterNow;
    solverCtrl.lastMyCombo = myComboNow;
    const mySpecies = input.p1.species || '';
    const myNoRegen = Boolean(
      input.p1.resourceType === 'lava'
      || globalThis.MopeArenaSolver?.NO_REGEN_SPECIES?.has(mySpecies)
      || (myWaterNow < (globalThis.MopeArenaSolver?.NO_REGEN_TIMER_WATER || 65) && now - solverCtrl.lastPassiveWaterGainAt > 4000)
    );
    const minBoostWater = input.p1.hp <= (phys.biteDamage || 9.4) + 2 ? 4 : 6;

    const canBoost = !typingNow && cfg.useBoost !== false && myWaterNow > minBoostWater && (now - solverCtrl.lastBoostAt >= burstCdMs);
    const options = {
      style: cfg.arenaStyle || 'balanced',
      power: cfg.powerMode === 'rage' ? 'rage' : 'legit',
      weights: globalThis.MopeHud?.getPresetWeights ? { ...globalThis.MopeHud.getPresetWeights(cfg.arenaStyle), ...eng?.weights } : undefined,
      physics: proj ? { ...phys, turnGain: proj.gain } : phys,
      solver: sCfg,
      foeCursor: proj?.foeCursor,
      foeThrottle: proj?.foeThrottle,
      leadMs,
      delayMs,
      prevAngle: solverCtrl.lastAngle,
      prevTurnSign: solverCtrl.lastTurnSign,
      prevTurnLock: solverCtrl.lastTurnLock,
      species: mySpecies,
      oppSpecies: String(input.p2.species || '').toLowerCase(),
      oppProfile: (solverCtrl.oppProfiler || (solverCtrl.oppProfiler = globalThis.MopeArenaSolver?.createOppProfiler?.() || null))?.update(now, input.p1, input.p2, input.arena) || null,
      nowMs: now,
      noRegen: myNoRegen,
      overtime: Boolean(proj?.overtime),
      canBoost,
      oppId: String(input.p2.id || '')
    };

    let res = null;
    let resId = 0;
    let useSyncFallback = false;
    if (solverCtrl.worker && !solverCtrl.workerFailed) {
      // Занятому воркеру новую задачу не шлём: очередь только состарила бы ответы.
      if (solverCtrl.workerBusyId) {
        const waited = now - solverCtrl.workerBusyAt;
        if (waited > WORKER_TIMEOUT_MS) {
          solverCtrl.lastError = `worker timeout (>${WORKER_TIMEOUT_MS}ms)`;
          solverCtrl.pendingId = 0;
          useSyncFallback = true;
        }
        if (waited > WORKER_HANG_MS) {
          solverCtrl.workerFails++;
          stopSolverWorker(solverCtrl.workerFails >= WORKER_MAX_FAILS);
        }
      } else {
        const id = ++solverCtrl.seq;
        solverCtrl.pendingId = id;
        solverCtrl.pendingAt = now;
        solverCtrl.workerBusyId = id;
        solverCtrl.workerBusyAt = now;
        try {
          const workerState = solveState instanceof Float64Array ? solveState.slice() : solveState;
          solverCtrl.worker.postMessage({ type: 'solve', id, state: workerState, options });
        } catch (err) {
          stopSolverWorker(true);
          solverCtrl.lastError = String(err?.message || 'postMessage failed');
          useSyncFallback = true;
        }
      }
      if (!useSyncFallback && now - solverCtrl.lastResultAt <= (cfg.powerMode === 'rage' ? 22 : 28) && Number.isFinite(solverCtrl.lastResult?.angle)) {
        res = solverCtrl.lastResult;
        resId = solverCtrl.lastResultId;
      }
    }

    if ((!res || useSyncFallback) && globalThis.MopeArenaSolver) {
      try {
        res = globalThis.MopeArenaSolver.solve(solveState, options);
        resId = ++solverCtrl.seq;
        solverCtrl.lastResult = res;
        solverCtrl.lastResultId = resId;
        solverCtrl.lastResultAt = now;
        solverCtrl.lastActionId = res?.actionId || '';
        solverCtrl.lastPhase = res?.phase || 'open';
        solverCtrl.lastSolveMs = res?.elapsedMs || 0;
        if (!useSyncFallback && !solverCtrl.workerFailed) solverCtrl.lastError = '';
      } catch (err) {
        solverCtrl.lastError = String(err?.message || err);
        return null;
      }
    }

    if (!res || !Number.isFinite(res.angle)) {
      solverCtrl.lastError = 'invalid solver output';
      return null;
    }

    const oppTag = (input.p2.lowResource || input.p2.water <= 20)
      ? 'LOW WATER'
      : oppImm > 0.3
        ? `ЩИТ ${oppImm.toFixed(1)}с`
        : myImm > 0.3
          ? `АТАКА ${myImm.toFixed(1)}с`
          : (res.oppTag || '');
    const outRes = {
      ...res,
      leadMs: Number.isFinite(res.leadMs) && res.leadMs > 0 ? Math.round(res.leadMs) : leadMs,
      delayMs,
      myImm: Math.round(myImm * 100) / 100,
      oppImm: Math.round(oppImm * 100) / 100,
      oppTag
    };

    solverCtrl.lastLeadMs = outRes.leadMs;
    solverCtrl.lastDelayMs = delayMs;
    solverCtrl.lastMyImm = outRes.myImm;
    solverCtrl.lastOppImm = outRes.oppImm;
    solverCtrl.lastPhase = outRes.phase || 'open';
    solverCtrl.lastMacroPhase = outRes.macroPhase || 'ENGAGE';
    solverCtrl.lastOppTag = oppTag;
    solverCtrl.lastOppStyle = outRes.oppStyle || (outRes.phase === 'guard' ? 'guarded' : outRes.phase === 'free' ? 'free' : 'balanced');

    const thrOut = Number.isFinite(outRes.throttle) ? Math.max(0.10, Math.min(1.0, outRes.throttle)) : 1.0;
    const selfAng = Number.isFinite(input.p1?.angle) ? input.p1.angle : (state.player?.angle || 0);
    const opp = input.p2;
    const dx = (opp?.x || 0) - (input.p1?.x || 0);
    const dy = (opp?.y || 0) - (input.p1?.y || 0);
    const gap = Math.hypot(dx, dy);
    const toOpp = Math.atan2(dy, dx);
    const bite = (phys.biteMaxDist || 32) + (input.p1?.radius || 30) * 0.15;
    const hand = (globalThis.MopeArenaSolver && globalThis.MopeArenaSolver.humanHand)
      ? globalThis.MopeArenaSolver.humanHand(solverCtrl.human || (solverCtrl.human = {}), {
        myAng: selfAng,
        oppAng: opp?.angle || 0,
        toOpp,
        dist: gap,
        bite,
        solverAngle: outRes.angle,
        solverThr: thrOut,
        solverBoost: Boolean(outRes.boost),
        power: cfg.powerMode === 'rage' ? 'rage' : 'legit',
        hp: input.p1.hp,
        macro: outRes.macroPhase || ''
      }, now)
      : { angle: outRes.angle, throttle: thrOut, allowBoost: true, gesture: 'save' };
    const playAngle = hand.angle;
    const playThr = hand.throttle;
    const humanMove = hand.gesture === 'dance';
    solverCtrl.lastAngle = outRes.angle;
    if (Number.isFinite(outRes.turnSign) && outRes.turnSign !== 0) solverCtrl.lastTurnSign = Math.sign(outRes.turnSign);
    solverCtrl.lastTurnLock = Number.isFinite(outRes.turnLock) ? outRes.turnLock : 0;
    emit({
      type: 'steer', source: 'ARENA_SOLVER',
      angle: Number(playAngle.toFixed(4)),
      targetAngle: Number(playAngle.toFixed(4)),
      selfAngle: Number(selfAng.toFixed(4)),
      throttle: Number(Math.max(0.12, Math.min(1, playThr)).toFixed(2)),
      macroPhase: humanMove ? 'HUMAN' : (outRes.macroPhase || 'ENGAGE'),
      urgent: !humanMove, force: true
    });
    const allowBurst = input.p1.water > minBoostWater;
    const isFreshResult = resId === 0 || resId !== solverCtrl.lastBoostResultId;
    const god = cfg.powerMode === 'rage';
    const didBoost = Boolean(!typingNow && outRes.boost && (god || hand.allowBoost) && allowBurst && cfg.useBoost !== false && isFreshResult && now - solverCtrl.lastBoostAt >= (god ? 380 : burstCdMs));
    if (didBoost) {
      solverCtrl.lastBoostAt = now;
      solverCtrl.lastBoostResultId = resId;
      const burstMs = Math.max(120, Math.min(240, Math.round(outRes.boostDurationMs || (phys.boostDurationSec * 1000) || 160)));
      emit({ type: 'boost', source: 'ARENA_SOLVER', durationMs: burstMs, force: true });
    }
    solverCtrl.tracker?.command(now, { angle: playAngle, throttle: playThr, boost: didBoost });
    if (typeof document !== 'undefined' && typeof CustomEvent === 'function') {
      try {
        document.dispatchEvent(new CustomEvent('mope-hud:recorder-bot', {
          detail: JSON.stringify({
            ang: Number(playAngle.toFixed(3)),
            thr: Number(playThr.toFixed(2)),
            bst: didBoost ? 1 : 0,
            act: String(humanMove ? hand.gesture : (outRes.actionId || '')),
            ph: String(outRes.phase || 'open'),
            myI: outRes.myImm,
            opI: outRes.oppImm,
            lead: outRes.leadMs,
            dly: outRes.delayMs,
            tl: Number.isFinite(outRes.turnLock) ? outRes.turnLock : (Number.isFinite(outRes.turnSign) ? outRes.turnSign : 0),
            nr: outRes.noRegen ? 1 : 0,
            mp: String(humanMove ? 'HUMAN' : (outRes.macroPhase || 'ENGAGE')),
            os: String(outRes.oppStyle || 'balanced'),
            op: Number(solverCtrl.oppProfiler?.get?.()?.passive || 0),
            dsp: Math.round(dispatchLatencyMs || 0),
            rtt: Math.round(state.rttMs || 0)
          })
        }));
      } catch { /* ignore */ }
    }
    return { ...outRes, boost: didBoost };
  }

  // Насколько осторожен режим: множители дистанций бегства и отступа еды от хищников.
  const PROFILES = {
    off: { evade: 1, safe: 1 },
    farm: { evade: 1.15, safe: 1.25 },
    hunt: { evade: 0.9, safe: 0.95 },
    pvp: { evade: 0.85, safe: 0.95 },
    '1v1': { evade: 0.8, safe: 1 },
    tailbite: { evade: 0.8, safe: 1 },
    radar: { evade: 1, safe: 1 }
  };

  const THREAT_COLORS = { low: '#7bed9f', medium: '#ffd45e', high: '#ff8b3d', critical: '#ff3b4e' };
  const GOAL_COLORS = { food: '#a6e05c', prey: '#ff6b57', tail: '#ff6b57', water: '#5cc8f2', refuge: '#c8a2ff', biome: '#ffd45e', explore: '#e9e2c8' };

  const MODE_NAMES = {
    WATER: 'Пью', LAVA: 'Лава', ENERGY: 'Энергия', FLEE: 'Убегаю', HOLE_HIDE: 'В нору', CLIMB_HIDE: 'Прячусь наверху',
    TAILBITE: 'Кусаю хвост', BOUNCE: 'Отскок', DUCK_FARM: 'Фарм уток'
  };

  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  const dist = (a, b) => Math.hypot(b.x - a.x, b.y - a.y);
  const angleDiff = (a, b) => Math.atan2(Math.sin(a - b), Math.cos(a - b));
  const pretty = (slug) => GD.ru(slug);
  const px = (v) => `${Math.round(v)}px`;

  // Память между тиками. Сбрасывается при смерти, смене режима и потере связи.
  const freshMemory = () => ({
    heading: null, headingAt: 0,
    targetId: '', targetBest: Infinity, targetHp: 100, targetProgressAt: 0,
    banned: new Map(),
    fleeing: false, refuge: null, refugeArrivedAt: 0, safeSince: 0,
    refill: false, returning: false,
    track: [], unstuckUntil: 0, unstuckSide: 1,
    holeExit: { id: '', active: false, since: 0, lastAt: 0, attempts: 0, offset: 0, x: 0, y: 0 },
    duckLake: null,
    duckGuard: { id: '', until: 0 },
    bounceUntil: 0, bounceFrom: null, bounces: 0, foes: new Map(),
    refinedPois: new Map(),
    poiCooldowns: new Map(),
    anchorSince: new Map(),
    lockedTarget: null,
    aloeBuffUntil: 0,
    lastAloeSeen: new Map(),
    spitAt: -Infinity,
    hazardBlacklist: new Map(),
    prevHp: NaN,
    recoilUntil: 0,
    recoilAngle: 0,
    recoilLabel: '',
    recoilSprint: false,
    guardBias: 0,
    respawnSettleUntil: 0,
    farmGrid: GRID ? GRID.createGrid(GD.MAP.width, GD.MAP.height) : null,
    brain: BR.createMemory(),
    waterSpots: new Map(),   // виденные озёра и лужи: к ним возвращаемся, когда воды рядом нет
    sourceId: '',
    rim: { id: '', resource: 0, growAt: 0, deepId: '' },
    lastDamagedBy: '',
    lastDamagedAt: 0,
    worldDuel: { targetId: '', tracker: null, projBuf: null, prevAngle: NaN, prevTurnSign: 0, prevTurnLock: 0, lastBoostAt: -Infinity, lastAt: 0 },
    boostAt: -Infinity, abilityAt: -Infinity, climbAt: -Infinity, diveAt: -Infinity,
    unstuckAngle: NaN, unstuckObsId: '', unstuckGoalId: '', unstuckGoalD: Infinity,
    afk: { phase: 'SEEK', holeId: '', nextJitter: 0, jitterAng: 0 }
  });
  let mem = freshMemory();
  let memKey = '';
  let manualLockId = '';
  let lastTickAt = -Infinity;
  let lastView = null;

  const ban = (id, now, ms) => { mem.banned.set(id, now + ms); };
  function isBanned(id, now) {
    const until = mem.banned.get(id);
    if (until === undefined) return false;
    if (until > now) return true;
    mem.banned.delete(id);
    return false;
  }

  // ------------------------------------------------------------------ Карта вокруг
  function inRiver(r, x, y, pad = 0) {
    const c = Math.cos(-r.angle);
    const s = Math.sin(-r.angle);
    const dx = x - r.x;
    const dy = y - r.y;
    return Math.abs(dx * c - dy * s) <= r.w / 2 + pad && Math.abs(dx * s + dy * c) <= r.h / 2 + pad;
  }

  function buildWorld(state, cfg, now = Date.now()) {
    const p = state.player;
    const t = GD.traits(p.species, p.subspecies);
    const mob = GD.getMobility ? GD.getMobility(p.species, p.subspecies) : {
      waterFast: t.zones.has('water') || (t.speed?.water || 0) >= 0.85,
      mudFast: t.zones.has('mud') || (t.speed?.mud || 0) >= 0.78,
      canFly: Boolean(t.hover || FLYERS.has(p.species)),
      climbsHills: Boolean(t.hill),
      climbsRocks: Boolean(t.rock),
      climbsTrees: Boolean(t.tree),
      lavaSafe: t.zones.has('lava'),
      nativeBiome: t.home
    };
    const width = state.world?.width || GD.MAP.width;
    const height = state.world?.height || GD.MAP.height;
    const mapId = cfg.mapPreset || 'moscow';
    const allowedBiomes = GD.allowedBiomes ? GD.allowedBiomes(t) : [t.home === 'volcano' ? 'land' : t.home];
    const biomeRects = SG ? SG.collectAllowedRects(MAPS, mapId, width, height) : [];
    const w = {
      state, cfg, p, t, mob,
      mapId,
      allowedBiomes,
      biomeRects,
      biomeMargin: Math.max(60, Math.min(450, cfg.biomeMargin || 180)),
      profile: cfg.botMode === 'farm' && cfg.huntSmaller === 'active' ? PROFILES.hunt : (PROFILES[cfg.botMode] || PROFILES.radar),
      huntLevel: cfg.huntSmaller || 'off',
      speed: BR.cruise(mem.brain, p.speed),
      tune: BR.tuning(cfg.pileBias),
      resource: clamp((p.water / Math.max(1, p.maxWater)) * 100, 0, 100),
      hp: clamp((p.hp / Math.max(1, p.maxHp)) * 100, 0, 100),
      width,
      height,
      obstacles: [], hazards: [], volcanoes: [], islands: [], holes: [], trees: [], bushes: [], stones: [],
      heights: [], water: [], lakes: [], rivers: [], muds: [], sources: [], cacti: [], forbiddenZones: []
    };
    if (MAPS && state.terrain?.length) {
      MAPS.refinePoisFromTerrain(w.mapId, state.terrain, w.width, w.height, mem.refinedPois);
    }
    w.hurt = w.hp <= cfg.combatRetreatHp;
    w.evade = cfg.evadeDist * w.profile.evade * (w.hurt ? 1.35 : 1) * (w.resource < cfg.waterCritical ? 0.65 : 1);
    const lavaProof = mob.lavaSafe;
    for (const e of state.terrain || []) {
      const isLava = e.type === 'puddle' && e.species === GD.LAVA_PUDDLE;
      const isWater = e.type === 'lake' || e.type === 'river' || (e.type === 'puddle' && !isLava);
      if (e.type === 'hill' || e.type === 'rock') {
        if (t[e.type] || mob.canFly) w.heights.push(e);
        else w.obstacles.push(e);
      } else if (e.type === 'tree') {
        w.trees.push(e);
        if (!p.inTree && !mob.canFly) w.obstacles.push({ ...e, radius: e.w / 4.5 });
      } else if (e.type === 'bush') {
        w.bushes.push(e);
        // Не добавляем berry_bush в непроходимые препятствия: ягоды спавнятся вплотную к кусту, иначе бот буксует!
      } else if (e.type === 'healing_stone') {
        w.stones.push(e);
      } else if (e.type === 'arena' || e.type === 'cake') {
        w.obstacles.push(e);
      } else if (e.type === 'hole') {
        w.holes.push(e);
        if (cfg.botMode === 'farm' && w.hp > (cfg.combatRetreatHp || 40)) {
          w.obstacles.push({ ...e, type: 'hole', radius: (e.radius || 36) + 16 });
        }
      }
      else if (e.type === 'volcano') w.volcanoes.push(e);
      else if (e.type === 'island') w.islands.push(e);
      else if (e.type === 'flytrap_head' || e.type === 'flytrap') w.hazards.push(e);
      else if (e.type === 'mud') w.muds.push(e);
      if (e.type === 'lake') w.lakes.push(e);
      if (e.type === 'river') w.rivers.push(e);
      if (isLava && !lavaProof) w.hazards.push(e);
      if (isWater) w.water.push(e);
      if (p.resourceType === 'water' ? isWater : p.resourceType === 'lava' ? isLava : e.type === 'healing_stone') w.sources.push(e);
    }
    for (const e of state.entities || []) {
      if (e.species === 'cactus' || e.species === 'cactus_small') w.cacti.push(e);
    }
    for (const [id, info] of mem.hazardBlacklist) {
      if (!info || info.until <= now) mem.hazardBlacklist.delete(id);
    }
    const allowCactus = p.tier >= 11 && p.tier <= 14 && (now < mem.aloeBuffUntil || Boolean(p.aloeBuff)) && w.hp >= 75;
    if (SG) {
      w.forbiddenZones = SG.buildForbiddenZones({
        player: p, mob, terrain: state.terrain || [], entities: state.entities || [],
        hazardBlacklist: mem.hazardBlacklist, now, lavaPuddleId: GD.LAVA_PUDDLE,
        allowCactus, allowBeehive: p.tier >= 17, drinkRim: false
      });
      // Чисто морские животные (акула, касатка, кит, кракен и т.д.) не лезут на островки в океане.
      if (w.t.home === 'ocean' && !w.t.zones.has('land') && !mob.canFly && w.islands.length) {
        for (const isl of w.islands) {
          w.forbiddenZones.push({ id: isl.id, x: isl.x, y: isl.y, r: (isl.radius || 70) + 6, label: 'island' });
        }
      }
    }
    w.biome = biomeAt(w, p.x, p.y);
    return w;
  }

  function isPointInWater(w, x, y, pad = 0) {
    const mapB = MAPS ? MAPS.biomeAt(w.mapId, x, y, w.width, w.height) : GD.biomeAt(x, y);
    if (mapB === 'ocean' && !w.islands.some((i) => Math.hypot(i.x - x, i.y - y) <= i.radius - pad * 0.5)) return true;
    for (const l of w.lakes) {
      if (Math.hypot(l.x - x, l.y - y) <= l.radius + pad) return true;
    }
    for (const r of w.rivers) {
      if (inRiver(r, x, y, pad)) return true;
    }
    if (!w.rivers.length && MAPS && MAPS.inRiver(w.mapId, x, y, w.width, w.height)) return true;
    return false;
  }

  // Ray-check пути self -> (tx, ty): штраф только за прямые смертельные опасности (вода/грязь/холмы свободно проходимы).
  function terrainDetourSec(w, tx, ty) {
    let penalty = 0;
    for (const k of [0.25, 0.5, 0.75, 0.95]) {
      const sx = w.p.x + (tx - w.p.x) * k;
      const sy = w.p.y + (ty - w.p.y) * k;
      if (w.hazards.some((h) => Math.hypot(h.x - sx, h.y - sy) < h.radius + 14)) penalty += 3.0;
    }
    return penalty;
  }

  const covers = (e, x, y) => (e.type === 'river' ? inRiver(e, x, y) : Math.hypot(e.x - x, e.y - y) <= e.radius);

  function biomeAt(w, x, y) {
    if (w.volcanoes.some((v) => covers(v, x, y))) return 'volcano';
    if (MAPS) return MAPS.biomeAt(w.mapId, x, y, w.width, w.height);
    return GD.biomeAt(x, y);
  }

  // 0: дома, 0.3: терпимо, 1: чужой биом.
  // Остров в океане безопасен для сухопутных, но ЗАПРЕЩЁН (1) для чисто морских животных (акула, кит, касатка и т.д.).
  function hostilityAt(w, x, y) {
    const biome = biomeAt(w, x, y);
    if (biome === 'ocean' && w.islands.some((i) => covers(i, x, y))) {
      if (w.t.zones.has('land')) return 0.3;
      if (w.t.home === 'ocean' && !w.mob.canFly) return 1;
    }
    return GD.biomeHostility(w.t, biome);
  }

  function isForeignBiome(w, x, y) {
    return hostilityAt(w, x, y) >= 1;
  }

  function speedFactor(w, x, y) {
    const mapBiome = MAPS ? MAPS.biomeAt(w.mapId, x, y, w.width, w.height) : GD.biomeAt(x, y);
    const inRiverZone = MAPS && MAPS.inRiver(w.mapId, x, y, w.width, w.height);
    const inWater = mapBiome === 'ocean'
      ? !w.islands.some((i) => covers(i, x, y))
      : (inRiverZone || w.water.some((e) => covers(e, x, y)));
    if (inWater) return clamp(w.t.speed.water || 0.5, 0.25, 1.5);
    const inMud = w.muds.some((m) => covers(m, x, y));
    if (inMud) return clamp(w.t.speed.mud || 0.5, 0.25, 1.5);
    return clamp(w.t.speed.land || 1, 0.25, 1.5);
  }

  // Сколько пути от игрока до точки лежит в чужих биомах и опасных лужах: 0..1.
  function pathHostility(w, x, y) {
    let sum = 0;
    for (const k of [0.25, 0.5, 0.75, 1]) {
      const sx = w.p.x + (x - w.p.x) * k;
      const sy = w.p.y + (y - w.p.y) * k;
      if (w.hazards.some((h) => covers(h, sx, sy))) sum += 1;
      else sum += hostilityAt(w, sx, sy);
    }
    return sum / 4;
  }

  function parseFriends(cfg) {
    const raw = String(cfg?.friendsList || '').trim();
    if (!raw) return new Set();
    return new Set(raw.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean));
  }

  function isFriendName(name, friends) {
    if (!friends || !friends.size || !name) return false;
    return friends.has(String(name).trim().toLowerCase());
  }

  // ------------------------------------------------------------------ Угрозы
  function collectThreats(w) {
    const byId = new Map((w.state.entities || []).map((e) => [e.id, e]));
    const friends = parseFriends(w.cfg);
    const out = [];
    for (const raw of w.state.threats || []) {
      // Телеметрия уже отсеяла себя и устаревших животных. Это страховка для сторонних клиентов моста.
      if (!raw.id || raw.id === w.p.id) continue;
      if (isFriendName(raw.nick, friends)) continue;
      const e = byId.get(raw.id);
      if (isFriendName(e?.name, friends)) continue;
      const gt = raw.species ? GD.traits(raw.species, e?.subspecies) : null;
      const center = dist(w.p, raw);
      const edge = Math.max(0, center - w.p.radius - raw.radius);
      const speed = Math.max(Math.hypot(raw.vx, raw.vy), 0);
      // Упреждение: наименьший зазор за ближайшие 1.2 с, если хищник не сменит курс.
      let soonest = edge;
      for (const s of [0.3, 0.6, 0.9, 1.2]) {
        const d = Math.hypot(raw.x + raw.vx * s - w.p.x, raw.y + raw.vy * s - w.p.y) - w.p.radius - raw.radius;
        soonest = Math.min(soonest, Math.max(0, d));
      }
      out.push({
        ...raw, dist: edge, soonest, speed,
        chase: Math.max(speed, FOE_SPEED * 0.8),
        flying: Boolean(e?.flying), traits: gt,
        label: raw.label || raw.nick || 'Хищник'
      });
    }
    return out.sort((a, b) => b.score - a.score || a.dist - b.dist);
  }

  // Опасность точки по дороге к ней: 0 без угроз, растёт рядом с хищником. Infinity: лезть нельзя.
  function dangerPenalty(w, threats, x, y, safeDist) {
    let sum = 0;
    const soft = Math.max(safeDist, w.evade + 120);
    for (const t of threats) {
      const fx = t.x + t.vx * 0.6;
      const fy = t.y + t.vy * 0.6;
      const len2 = (x - w.p.x) ** 2 + (y - w.p.y) ** 2;
      const k = len2 > 1 ? clamp(((fx - w.p.x) * (x - w.p.x) + (fy - w.p.y) * (y - w.p.y)) / len2, 0, 1) : 0;
      const near = Math.min(
        Math.hypot(x - fx, y - fy),
        Math.hypot(w.p.x + (x - w.p.x) * k - fx, w.p.y + (y - w.p.y) * k - fy)
      ) - t.radius - w.p.radius;
      // Там сразу пришлось бы убегать: такая цель только дёргает бота туда-сюда.
      if (near < w.evade) return Infinity;
      if (near < soft) sum += (1 - near / soft) * 1200;
    }
    return sum;
  }

  // ------------------------------------------------------------------ Еда: что вокруг съедобно и безопасно.
  // Какую кучу выбрать, решает core/target-brain.js.
  function collectFoods(w, threats, now) {
    const { p, cfg } = w;
    const safeDist = cfg.farmSafeDist * w.profile.safe;
    const valid = [];
    const ents = w.state.entities || [];
    const hasAloeBuff = now < mem.aloeBuffUntil || Boolean(p.aloeBuff);
    const aloeNearby = p.tier >= 11 && p.tier <= 14 && ents.some((x) =>
      x.kind === 'food' && (x.species === 'aloevera' || x.species === 'aloevera_leaf')
      && dist(p, x) <= 650 && hostilityAt(w, x.x, x.y) < 1
    );

    // Обнаружение съеденного алоэ -> старт 15с баффа регенерации (для связки Алоэ + Кактус).
    if (p.tier >= 11 && p.tier <= 14) {
      const seenNow = new Set();
      for (const x of ents) {
        if (x.kind === 'food' && (x.species === 'aloevera' || x.species === 'aloevera_leaf')) {
          seenNow.add(x.id);
          mem.lastAloeSeen.set(x.id, { x: x.x, y: x.y, at: now });
        }
      }
      for (const [id, info] of mem.lastAloeSeen) {
        if (!seenNow.has(id)) {
          if (Math.hypot(info.x - p.x, info.y - p.y) <= p.radius + 36 && now - info.at < 1500) {
            mem.aloeBuffUntil = now + 15000;
          }
          mem.lastAloeSeen.delete(id);
        } else if (now - info.at > 4000) {
          mem.lastAloeSeen.delete(id);
        }
      }
    }

    for (const e of ents) {
      if (e.kind !== 'food' || e.edible === false || isBanned(e.id, now)) continue;
      // Абсолютно строгая проверка съедобности (мышь T1 НЕ идёт за морковью!).
      if (GD.canEatFood && !GD.canEatFood(p.species, p.tier, e.species, { droppedById: e.droppedById, foodSub: e.foodSub, selfId: p.id })) continue;
      // Улей (beehive) — ловушка (100 укусов до T17 + рой пчёл): пропускаем как обычную еду.
      if (e.species === 'beehive' && p.tier < 17) continue;
      // Кактусы: T16-T17 ломают сразу; T15 только при высоком HP или добивании битого;
      // T11..14: Elephant бьёт хоботом (HP>=55), остальным нужен бафф Алоэ или HP>=75%.
      if (e.species === 'cactus') {
        const cHpPct = (e.hp ?? 100) / Math.max(1, e.maxHp || 100);
        if (p.tier === 15 && w.hp < 78 && cHpPct > 0.45) continue;
        if (p.tier >= 11 && p.tier <= 14) {
          const isEle = p.species === 'elephant';
          if (isEle ? w.hp < 55 : (!hasAloeBuff && w.hp < 75)) continue;
        }
      }
      const d = Math.max(0, dist(p, e) - p.radius - e.radius);
      if (d > cfg.farmRadius) continue;
      if (hostilityAt(w, e.x, e.y) >= 1) continue;
      if (w.t.home === 'ocean' && !w.t.zones.has('land') && !w.mob.canFly && w.islands.some((i) => Math.hypot(i.x - e.x, i.y - e.y) <= (i.radius || 70) + 14)) continue;
      // Жёсткий предфильтр Spatial Guard: отбрасываем еду внутри чужого биома/120px полосы, кактуса, мухоловки, лавы, блэклиста или озера.
      if (SG) {
        const isAloe = e.species === 'aloevera' || e.species === 'aloevera_leaf';
        const filteredZones = e.species === 'cactus'
          ? w.forbiddenZones.filter((z) => z.id !== e.id)
          : isAloe
            ? w.forbiddenZones.filter((z) => z.label !== 'cactus' || Math.hypot(e.x - z.x, e.y - z.y) < z.r + (e.radius || 16) + 10)
            : w.forbiddenZones;
        const blocked = SG.isTargetBlocked(e.x, e.y, {
          worldW: w.width, worldH: w.height, biomeRects: w.biomeRects, allowedBiomes: w.allowedBiomes,
          targetBorderMargin: e.species === 'cactus' || isAloe ? 40 : SG.TARGET_BORDER_MARGIN,
          mob: w.mob, maps: MAPS, mapId: w.mapId, hasLiveRivers: w.rivers.length > 0,
          zones: filteredZones
        });
        if (blocked && !(p.tier >= 11 && e.species === 'cactus' && hasAloeBuff)) continue;
      }
      // Обход пасти Venus Flytrap при сборе mango / еды на T <= 12 и лавы. Озёра, реки и грязь разрешены.
      if (w.hazards.some((h) => Math.hypot(h.x - e.x, h.y - e.y) <= h.radius + (h.type === 'flytrap_head' && p.tier <= 12 ? 22 : 0))) continue;
      const danger = dangerPenalty(w, threats, e.x, e.y, safeDist);
      if (danger === Infinity) continue;

      const meta = GD.getFoodMeta ? GD.getFoodMeta(e.species, p.tier) : { xpValue: e.xpValue || 10, eatTimeSec: e.bites ? 1.8 : 0.35 };
      // Битый кактус/куст/раковина — наоборот выгоднее добить (меньше оставшегося времени, тот же XP).
      const hpFrac = e.bites ? clamp((e.hp || 100) / Math.max(1, e.maxHp || 100), 0.15, 1) : 1;
      const baseXp = meta.xpValue || e.xpValue || 10;
      let worth = baseXp;
      let eatSec = (meta.eatTimeSec || 0.35) * (e.bites ? (0.35 + 0.65 * hpFrac) : 1);

      // Мелочь на старших тирах не должна уводить от жирной еды.
      if (p.tier >= 5 && (e.species === 'berry' || e.species === 'date' || e.species === 'sea_weed')) worth *= 0.2;
      if (p.tier >= 9 && baseXp < 80) worth *= 0.15;
      // Сборщик T11–T15: халявное мясо и туши рядом — абсолютный приоритет.
      if (p.tier >= 11 && (e.species === 'flesh' || e.species === 'carcass') && d < 520) worth *= 1.8;
      // Связка Алоэ -> Кактус v2 для T11..T14: сначала 15с щит, потом агрессивная зачистка кактусов.
      if (p.tier >= 11 && p.tier <= 14) {
        if ((e.species === 'aloevera' || e.species === 'aloevera_leaf') && !hasAloeBuff) worth *= 5.0;
        else if (e.species === 'cactus' || e.species === 'cactus_small') worth *= hasAloeBuff ? 2.2 : (aloeNearby ? 0.08 : (p.species === 'elephant' ? 1.2 : 0.65));
      }
      if (cfg.evolutionPath === 'adaptive') {
        const sp = String(p.species || '');
        const desertBand = w.biome === 'desert' && p.tier >= 11 && p.tier <= 14;
        if ((sp === 'bison' || desertBand) && (e.species === 'aloevera' || e.species === 'aloevera_leaf') && !hasAloeBuff) worth *= 2.4;
        if ((sp === 'bison' || desertBand) && (e.species === 'cactus' || e.species === 'cactus_small') && hasAloeBuff) worth *= 1.8;
        if (sp === 'elephant' && (e.species === 'frog' || e.species === 'flesh' || e.species === 'cactus')) worth *= 2.2;
        if ((w.biome === 'ocean' || p.resourceType === 'water') && (e.species === 'duck' || e.species === 'angry_duck' || e.species === 'snail')) worth *= 2.4;
      }

      valid.push({
        id: e.id, e, x: e.x, y: e.y, d, species: e.species, worth,
        reach: d / speedFactor(w, e.x, e.y),
        eat: eatSec + terrainDetourSec(w, e.x, e.y),
        risk: danger > 0 ? Math.max(0.25, 1 - danger / 2200) : 1
      });
    }
    return valid;
  }

  // Проверяет по правилам клиента Zs() (GD.canEatAnimal), может ли игрок съесть AI-животное по тиру.
  function canEatCreature(p, e) {
    if (!p || !e) return false;
    const preyTier = Number(e.tier) > 0 ? Number(e.tier) : (GD.traits ? GD.traits(e.species).tier : 0);
    if (GD.canEatAnimal && preyTier > 0) {
      return GD.canEatAnimal({ tier: Number(p.tier) || 1, species: p.species }, { tier: preyTier, species: e.species });
    }
    const aiMeta = GD.getAiTargetMeta ? GD.getAiTargetMeta(e.species) : null;
    return !aiMeta || (Number(p.tier) || 1) >= aiMeta.minTier;
  }

  // Кого можно съесть. Уровень huntSmaller: off — только утки и прочая живность без игрока,
  // near — мелкие рядом и если это выгоднее еды, active — преследуем всех мелких в радиусе охоты.
  // Уже выбранную жертву не меняем, пока она достижима.
  function pickHunt(w, threats, now, foodScore) {
    const { p, cfg } = w;
    const friends = parseFriends(cfg);
    const active = w.huntLevel === 'active';
    const list = [];
    for (const e of w.state.entities || []) {
      if (e.kind === 'food' || e.kind === 'water' || e.kind === 'hazard_food') continue;
      if (isFriendName(e.name, friends) || isBanned(e.id, now) || e.flying || e.spawnImmunity) continue;
      if (e.inTree && !w.t.tree) continue;
      const aiMeta = GD.getAiTargetMeta ? GD.getAiTargetMeta(e.species) : null;
      const isAi = Boolean(aiMeta && e.kind !== 'predator' && canEatCreature(p, e));
      const weakRival = active && e.rival && e.hp / Math.max(1, e.maxHp || 100) < 0.45 && w.hp > 60;
      if (!isAi && !weakRival && (w.huntLevel === 'off' || e.kind !== 'prey')) continue;

      const range = isAi
        ? Math.max(cfg.combatRange, cfg.farmRadius * 0.6)
        : active ? Math.max(cfg.combatRange, 750) : 300;
      const d = Math.max(0, dist(p, e) - p.radius - e.radius);
      if (d > range * 1.35 || hostilityAt(w, e.x, e.y) >= 1) continue;
      const danger = dangerPenalty(w, threats.filter((t) => t.id !== e.id), e.x, e.y, cfg.farmSafeDist * w.profile.safe);
      if (danger === Infinity) continue;

      // Скорость сближения: за тем, кто убегает с нашей скоростью, гнаться бессмысленно.
      const centre = dist(p, e) || 1;
      const away = ((e.vx || 0) * (e.x - p.x) + (e.vy || 0) * (e.y - p.y)) / centre;
      const boost = cfg.useBoost && w.resource >= (cfg.waterSeek || 45) + 12 ? 55 : 0;
      const own = w.speed * speedFactor(w, e.x, e.y);
      const closing = Math.max(18, own + boost - Math.max(0, away));
      const hpLoss = 1 - clamp((e.hp ?? 100) / Math.max(1, e.maxHp || 100), 0, 1);
      const worth = (isAi ? aiMeta.xpValue : 70 + (e.tier || 1) * 18) * (1 + hpLoss * 0.8);
      const eta = d / closing + (isAi ? aiMeta.eatTimeSec : 1.3);
      const risk = danger > 0 ? Math.max(0.3, 1 - danger / 2200) : 1;
      const lead = clamp(d / Math.max(80, own), 0, 0.8);
      list.push({
        id: e.id, e, d, range, hp: e.hp ?? 100,
        aim: { x: e.x + (e.vx || 0) * lead, y: e.y + (e.vy || 0) * lead },
        score: (worth / Math.max(w.tune.window, eta)) * risk,
        need: active && !isAi ? 0.5 : 1
      });
    }
    const res = BR.chooseHunt(mem.brain, list, foodScore, now);
    if (res.giveUp) ban(res.giveUp, now, 15000);
    return res.target;
  }

  // Ульевой фарм (T6..T11 на суше): у улья в грязи поворачиваем морду строго на ближайшую пчелу.
  function pickBeeFarmTarget(w, threats, now) {
    const { p } = w;
    if (p.tier < 6 || p.tier > 11 || w.t.home !== 'land') return null;
    if (threats.some((t) => t.dist < w.evade * 1.4)) return null;
    const ents = w.state.entities || [];
    const nearHive = ents.some((e) => (e.species === 'beehive' || e.type === 'beehive') && dist(p, e) < 340)
      || (w.state.terrain || []).some((e) => e.type === 'beehive' && dist(p, e) < 340);
    if (!nearHive) return null;
    let best = null;
    for (const e of ents) {
      if (e.species !== 'bee' || isBanned(e.id, now)) continue;
      if (!canEatCreature(p, e)) continue;
      const d = dist(p, e);
      if (d > 280) continue;
      if (!best || d < best.d) best = { e, d };
    }
    return best;
  }

  // Макро-планировщик POI («идти к грязи/озеру/вулкану vs есть здесь»).
  function isPoiOnCooldown(id, now) {
    const until = mem.poiCooldowns.get(id);
    if (until === undefined) return false;
    if (until > now) return true;
    mem.poiCooldowns.delete(id);
    return false;
  }

  function bestPoi(w, threats, now) {
    if (!MAPS || !GD.getPoiProfile) return null;
    const { p } = w;
    const profiles = GD.getPoiProfile(w.t.home, p.tier);
    if (!profiles.length) return null;
    const allPois = MAPS.getPois(w.mapId, w.width, w.height, mem.refinedPois);
    let best = null;

    for (const prof of profiles) {
      for (const poi of allPois) {
        if (poi.group !== prof.group) continue;
        if (isPoiOnCooldown(poi.id, now)) continue;
        if (hostilityAt(w, poi.x, poi.y) >= 1) continue;

        // Хищник пасётся на POI -> вешаем кулдаун 40 сек.
        if (threats.some((t) => Math.hypot(t.x - poi.x, t.y - poi.y) < 320)) {
          mem.poiCooldowns.set(poi.id, now + 40000);
          continue;
        }

        const d = Math.hypot(poi.x - p.x, poi.y - p.y);
        // Мы уже в споте. Будь здесь еда, она попала бы в кучи: значит, пусто.
        if (d < (poi.r || 160) + 140) {
          mem.poiCooldowns.set(poi.id, now + 40000);
          continue;
        }

        const travelSec = d / w.speed;
        const poiRate = (prof.rate * 4.5) / (travelSec + 4.5);
        const dangerPen = GRID ? GRID.getDangerAt(mem.farmGrid, poi.x, poi.y, now) * 18 : 0;
        const effRate = poiRate - dangerPen;
        if (!best || effRate > best.effRate) best = { poi, label: prof.label, effRate };
      }
    }

    return best;
  }

  // Куда идти, когда рядом нет стоящей еды: спот карты, клетка сетки (в том числе виденная раньше куча), разведка.
  // Точка выбирается один раз и держится до прибытия. Раньше она пересчитывалась каждый кадр,
  // и между двумя равноудалёнными спотами бот метался на месте.
  function planTrip(w, threats, now) {
    const { p } = w;
    const brain = mem.brain;
    const safe = (t) => hostilityAt(w, t.x, t.y) < 1 && dangerPenalty(w, threats, t.x, t.y, 260) < Infinity;
    if (brain.trip?.kind === 'water') brain.trip = null;
    const kept = BR.keepTrip(brain, p, now, safe);
    if (kept) return kept;
    if (brain.finishedTrip) {
      mem.poiCooldowns.set(brain.finishedTrip, now + 40000);
      brain.finishedTrip = '';
    }

    const spot = bestPoi(w, threats, now);
    if (spot && safe(spot.poi)) {
      return BR.startTrip(brain, { key: spot.poi.id, kind: 'poi', label: spot.label, x: spot.poi.x, y: spot.poi.y, r: spot.poi.r }, p, now);
    }
    const inside = (x, y) => x > EDGE_MARGIN && y > EDGE_MARGIN && x < w.width - EDGE_MARGIN && y < w.height - EDGE_MARGIN;
    const cell = GRID && mem.farmGrid ? GRID.pickBestCell(
      mem.farmGrid, p.x, p.y,
      (x, y) => inside(x, y) && !isPoiOnCooldown(`cell:${Math.round(x)}:${Math.round(y)}`, now) && safe({ x, y }),
      now, 450
    ) : null;
    const point = cell || pickRoam(w, threats);
    return BR.startTrip(brain, {
      key: `cell:${Math.round(point.x)}:${Math.round(point.y)}`, kind: 'explore',
      label: cell && cell.xp > 20 ? 'к запомненной еде' : 'разведка', x: point.x, y: point.y, r: 80
    }, p, now);
  }

  // Вода, которой не видно: сначала запомненные за игру источники, потом озёра и реки с карты.
  function rememberWater(w, now) {
    for (const e of w.sources) {
      if (hostilityAt(w, e.x, e.y) < 1) mem.waterSpots.set(e.id, { x: e.x, y: e.y, r: e.radius || 60, at: now });
    }
    if (mem.waterSpots.size > 40) mem.waterSpots.delete(mem.waterSpots.keys().next().value);
  }

  // Вода нужна там, куда пустит Spatial Guard: иначе бот упрётся в границу биома и будет умирать от жажды.
  function inAllowedBiome(w, x, y) {
    const biome = biomeAt(w, x, y);
    return w.allowedBiomes.includes(biome) || (biome === 'volcano' && hostilityAt(w, x, y) < 1);
  }

  function planWaterTrip(w, threats, now) {
    const { p } = w;
    const brain = mem.brain;
    if (w.t.home === 'ocean') return null;
    const safe = (t) => inAllowedBiome(w, t.x, t.y) && hostilityAt(w, t.x, t.y) < 1 && dangerPenalty(w, threats, t.x, t.y, 260) < Infinity;
    if (brain.trip && brain.trip.kind !== 'water') brain.trip = null;
    const kept = BR.keepTrip(brain, p, now, safe);
    if (kept) return kept;
    if (brain.finishedTrip) {
      mem.poiCooldowns.set(brain.finishedTrip, now + 60000);
      mem.waterSpots.delete(brain.finishedTrip.slice(6));
      brain.finishedTrip = '';
    }
    const spots = [...mem.waterSpots].map(([id, s]) => ({ id, x: s.x, y: s.y, r: s.r }));
    if (MAPS && p.resourceType === 'water') {
      for (const poi of MAPS.getPois(w.mapId, w.width, w.height, mem.refinedPois)) {
        if (poi.type === 'lake' || poi.type === 'oasis') spots.push({ id: poi.id, x: poi.x, y: poi.y, r: poi.r });
      }
      for (const r of MAPS.getMap(w.mapId).rivers || []) {
        const xLo = Math.min(r.x1, r.x2) * w.width + 60;
        const xHi = Math.max(r.x1, r.x2) * w.width - 60;
        spots.push({
          id: r.id, r: 80,
          x: xHi > xLo ? clamp(p.x, xLo, xHi) : ((r.x1 + r.x2) / 2) * w.width,
          y: ((r.y1 + r.y2) / 2) * w.height
        });
      }
    }
    let best = null;
    for (const s of spots) {
      const key = `water:${s.id}`;
      if (isPoiOnCooldown(key, now) || !safe(s)) continue;
      const d = dist(p, s);
      if (!best || d < best.d) best = { ...s, key, d };
    }
    return best ? BR.startTrip(brain, { key: best.key, kind: 'water', label: 'вода', x: best.x, y: best.y, r: best.r }, p, now) : null;
  }

  // Оппортунистический выпад на высоких тирах (11–15): раненый занятый соперник (HP < 30% / lowResource).
  function pickOpportunisticTarget(w, threats, now) {
    const { p } = w;
    if (p.tier < 14) return null;
    const friends = parseFriends(w.cfg);
    let best = null;
    for (const e of w.state.entities || []) {
      if (isFriendName(e.name, friends) || isBanned(e.id, now)) continue;
      if ((e.kind !== 'predator' && !e.rival) || e.flying || e.inTree || e.spawnImmunity) continue;
      if (Math.abs((e.tier || 1) - (p.tier || 1)) > 2) continue;
      const weak = (e.hp ?? 100) < 30 || e.lowResource;
      if (!weak) continue;
      const d = Math.max(0, dist(p, e) - p.radius - e.radius);
      if (d > 450 || hostilityAt(w, e.x, e.y) >= 1) continue;
      const fromFoe = Math.atan2(p.y - e.y, p.x - e.x);
      const facingUs = Math.abs(angleDiff(fromFoe, e.angle || 0)) < 1.3;
      if (facingUs) continue;
      const behind = (e.angle || 0) + Math.PI;
      const cand = {
        e, d, strike: Math.abs(angleDiff(fromFoe, e.angle || 0)) > 2.0,
        aim: {
          x: e.x + Math.cos(behind) * (e.radius + p.radius * 0.5),
          y: e.y + Math.sin(behind) * (e.radius + p.radius * 0.5)
        }
      };
      if (!best || cand.d < best.d) best = cand;
    }
    return best;
  }

  // ------------------------------------------------------------------ TAILBITE
  // Хвост можно кусать у тех, кто может съесть нас, и у равных апексов (gw() в клиенте).
  function planTailbite(w, threats, now) {
    const { p, cfg } = w;
    const friends = parseFriends(cfg);
    let best = null;
    for (const e of w.state.entities || []) {
      if (isFriendName(e.name, friends)) continue;
      if ((e.kind !== 'predator' && !e.rival) || e.flying || e.inTree || e.spawnImmunity || isBanned(e.id, now)) continue;
      const d = Math.max(0, dist(p, e) - p.radius - e.radius);
      if (d > cfg.combatRange || hostilityAt(w, e.x, e.y) >= 1) continue;
      // Второй хищник рядом с целью делает заход самоубийством.
      if (threats.some((t) => t.id !== e.id && Math.min(dist(t, e), dist(t, p)) < 380)) continue;
      const score = e.radius * 2 + (100 - e.hp) - d * 0.5 + (e.id === mem.targetId ? 80 : 0);
      if (!best || score > best.score) best = { e, d, score };
    }
    if (!best) return null;

    const { e, d } = best;
    const fromFoe = Math.atan2(p.y - e.y, p.x - e.x);
    const off = Math.abs(angleDiff(fromFoe, e.angle)); // 0: стоим перед мордой, π: точно за хвостом
    const prev = mem.foes.get(e.id);
    const turnRate = prev && now > prev.at ? (prev.off - off) / ((now - prev.at) / 1000) : 0;
    const bitten = prev && e.hp < prev.hp && d < 45;
    mem.foes.set(e.id, { off, hp: e.hp, at: now });
    const reach = 130 + e.radius;
    const facing = off < 1.2 && d < reach * 1.25;
    const turning = turnRate > 2 && off < 2.1 && d < reach;
    const slipped = off < 2 && d < 70; // проскочили мимо хвоста к боку или морде
    if (facing || turning || slipped || bitten) {
      mem.bounceUntil = now + (bitten ? 700 : 900);
      mem.bounceFrom = e.id;
      mem.targetProgressAt = now;
      // Цель следит за нами и зайти со спины не даёт: отпускаем её и дальше считаем обычной угрозой.
      mem.bounces = bitten ? 0 : mem.bounces + 1;
      if (mem.bounces >= 4) {
        mem.bounces = 0;
        ban(e.id, now, 12000);
      }
    }
    const behind = e.angle + Math.PI;
    let aim;
    if (off > 2.2) {
      // Уже за спиной: идём к хвосту с упреждением.
      const lead = clamp(d / Math.max(80, w.speed), 0, 0.5);
      aim = {
        x: e.x + e.vx * lead + Math.cos(behind) * (e.radius + p.radius * 0.6),
        y: e.y + e.vy * lead + Math.sin(behind) * (e.radius + p.radius * 0.6)
      };
    } else {
      // Обходим по дуге, не приближаясь к голове.
      const side = Math.sign(angleDiff(behind, fromFoe)) || 1;
      const next = fromFoe + side * 0.8;
      const ring = e.radius + p.radius + 130 + 150 * clamp((2.2 - off) / 1, 0, 1);
      aim = { x: e.x + Math.cos(next) * ring, y: e.y + Math.sin(next) * ring };
    }
    return { e, d, aim, strike: off > 2.2, progress: d + (Math.PI - off) * 250 };
  }

  // ------------------------------------------------------------------ Укрытия
  function findRefuge(w, threats, now) {
    const { p, cfg, t } = w;
    if (!threats.length) return null;
    const faster = threats.some((f) => f.chase >= w.speed * 0.92);
    const close = threats.some((f) => f.soonest < 180);
    if (!faster && !close) return null;
    // Успеваем ли раньше каждого хищника. Навстречу хищнику не бежим.
    const reachable = (x, y, stop) => {
      const mine = Math.max(0, Math.hypot(x - p.x, y - p.y) - stop) / Math.max(120, w.speed);
      return mine < 2.6 && threats.every((f) => {
        const his = Math.max(0, Math.hypot(x - f.x, y - f.y) - f.radius - stop) / f.chase;
        return his > mine * 1.1;
      }) && hostilityAt(w, x, y) < 1 && !w.hazards.some((h) => covers(h, x, y)) ? mine : Infinity;
    };
    let best = null;
    const offer = (kind, e, stop, bonus) => {
      if (isBanned(e.id, now)) return;
      const time = reachable(e.x, e.y, stop);
      if (time === Infinity) return;
      const cost = time - bonus - (mem.refuge?.id === e.id ? 0.4 : 0);
      if (!best || cost < best.cost) best = { kind, id: e.id, x: e.x, y: e.y, radius: e.radius, cost };
    };
    if (cfg.useHoles && w.cfg.botMode !== 'tailbite' && w.cfg.botMode !== '1v1') {
      for (const h of w.holes) {
        if (p.radius * 1.8 > h.w) continue;
        // Нора, куда хищник не пролезет, лучше той, где он нас достанет.
        offer('hole', h, h.radius * 0.4, threats.every((f) => f.radius * 1.8 > h.w) ? 0.6 : 0);
      }
    }
    if (cfg.useClimb && !threats.some((f) => f.flying)) {
      if (t.tree && threats.every((f) => !f.traits?.tree)) {
        for (const e of w.trees) offer('tree', e, e.w / 4.5 + p.radius + 12, 0.2);
      }
      for (const e of w.heights) {
        if (threats.every((f) => !f.traits?.[e.type]) && e.radius > p.radius) offer('height', e, e.radius * 0.4, 0);
      }
    }
    return best;
  }

  // Мы уже в укрытии, где эти хищники нас не достанут?
  function currentRefuge(w, threats) {
    const { p } = w;
    if (p.holeId) return 'hole';
    const grounded = threats.filter((f) => f.dist < 900);
    if (grounded.some((f) => f.flying)) return '';
    if (p.inTree && grounded.every((f) => !f.traits?.tree)) return 'tree';
    const top = mem.refuge?.kind === 'height' && w.heights.find((e) => e.id === mem.refuge.id);
    if (top && dist(top, p) < top.radius && grounded.every((f) => !f.traits?.[top.type])) return 'height';
    return '';
  }

  // ------------------------------------------------------------------ Вода, лава, энергия
  function nearestPointIn(w, e) {
    const { p } = w;
    // У кромки вода не росла: считаем, что пьём, только заметно глубже.
    const deeper = mem.rim.deepId === e.id && e.type === 'lake' && dist(e, p) > e.radius * 0.8;
    if (covers(e, p.x, p.y) && !deeper) return { x: p.x, y: p.y, inside: true };
    if (e.type === 'river') {
      const c = Math.cos(e.angle);
      const s = Math.sin(e.angle);
      const dx = p.x - e.x;
      const dy = p.y - e.y;
      const lx = clamp(dx * c + dy * s, -e.w / 2 + 25, e.w / 2 - 25);
      const ly = clamp(-dx * s + dy * c, -e.h / 2 * 0.6, e.h / 2 * 0.6);
      return { x: e.x + lx * c - ly * s, y: e.y + lx * s + ly * c, inside: false };
    }
    const a = Math.atan2(p.y - e.y, p.x - e.x);
    // Безопасное питьё с внешней кромки озера/лужи для неплавающих животных.
    const edgeMode = !w.mob.waterFast && !w.mob.canFly && (e.type === 'lake' || e.type === 'river');
    // Кромки не хватило, чтобы пить: заходим глубже.
    const r = edgeMode && mem.rim.deepId !== e.id ? (e.radius + p.radius * 0.25) : Math.max(0, e.radius * 0.7 - p.radius * 0.3);
    return { x: e.x + Math.cos(a) * r, y: e.y + Math.sin(a) * r, inside: false, rim: edgeMode };
  }

  function clampToRect(r, x, y, margin) {
    return { x: clamp(x, r.x0 + margin, r.x1 - margin), y: clamp(y, r.y0 + margin, r.y1 - margin) };
  }

  function pickSource(w, threats, now, critical) {
    const { p, cfg } = w;
    // В собственной стихии ресурс восстанавливается сам: искать лужу незачем.
    if (p.resourceType === 'water' && w.t.home === 'ocean' && GD.biomeAt(p.x, p.y) === 'ocean') return null;
    let best = null;
    const offer = (id, name, point, size) => {
      if (isBanned(id, now)) return;
      const d = point.inside ? 0 : dist(p, point);
      const danger = dangerPenalty(w, threats, point.x, point.y, cfg.farmSafeDist * (critical ? 0.6 : 0.9));
      if (danger === Infinity) return;
      const hostile = hostilityAt(w, point.x, point.y);
      // Строгий запрет воды/еды из чужого биома (наземный не ходит за водой в океан/арктику/пустыню).
      if (hostile >= 1 || (!point.inside && !inAllowedBiome(w, point.x, point.y))) return;
      const cost = d + danger + pathHostility(w, point.x, point.y) * (critical ? 500 : 1500) - (id === mem.sourceId ? 350 : 0);
      if (!best || cost < best.cost) best = { id, name, d, cost, radius: size, ...point };
    };
    for (const e of w.sources) {
      const point = nearestPointIn(w, e);
      const name = p.resourceType === 'energy' ? 'healing stone' : p.resourceType === 'lava' ? 'lava' : e.type;
      offer(e.id, name, point, Math.min(40, e.radius));
    }
    if (p.resourceType === 'water') {
      for (const e of w.state.entities || []) {
        if (e.kind === 'water' && dist(p, e) < cfg.farmRadius) offer(e.id, 'drop', { x: e.x, y: e.y, inside: false }, e.radius);
      }
      // Океан как аварийная вода доступен только водным / амфибиям, но не наземным!
      if (critical && w.t.home === 'ocean') {
        const rects = MAPS ? MAPS.getBiomeRects(w.mapId, w.width, w.height) : GD.BIOME_RECTS;
        for (const key of ['ocean_left', 'ocean_right', 'leftOcean', 'rightOcean']) {
          if (!rects[key]) continue;
          const point = clampToRect(rects[key], p.x, p.y, 25);
          if (dist(p, point) < 1800) offer(key, 'ocean', { ...point, inside: dist(p, point) < 12 }, 30);
        }
      }
    }
    return best;
  }

  // ------------------------------------------------------------------ Возврат в свой биом
  function biomeReturnPoint(w) {
    const { p, t } = w;
    const margin = Math.max(w.biomeMargin || 180, SG ? SG.RETURN_DEPTH : 280);
    const volcano = w.volcanoes.find((v) => covers(v, p.x, p.y));
    if (volcano && GD.biomeHostility(t, 'volcano') >= 1) {
      const a = Math.atan2(p.y - volcano.y, p.x - volcano.x);
      const r = volcano.radius + margin;
      return { x: volcano.x + Math.cos(a) * r, y: volcano.y + Math.sin(a) * r, biome: GD.title(t.home) };
    }
    if (MAPS) {
      const allowed = w.allowedBiomes || (GD.allowedBiomes ? GD.allowedBiomes(t) : [t.home === 'volcano' ? 'land' : t.home]);
      const pt = MAPS.nearestPointForBiomes(w.mapId, allowed, p.x, p.y, w.width, w.height, margin);
      if (pt) return { x: pt.x, y: pt.y, biome: GD.title(pt.biome) };
    }
    let best = null;
    for (const [key, rect] of Object.entries(GD.BIOME_RECTS)) {
      const biome = key.endsWith('Ocean') ? 'ocean' : key;
      const hostile = GD.biomeHostility(t, biome);
      if (hostile >= 1) continue;
      const point = clampToRect(rect, p.x, p.y, margin);
      const cost = dist(p, point) + hostile * 600;
      if (!best || cost < best.cost) best = { ...point, biome: GD.title(biome), cost };
    }
    return best;
  }

  function pickRoam(w, threats) {
    const { p } = w;
    let best = null;
    for (let i = 0; i < 14; i++) {
      const a = Math.random() * Math.PI * 2;
      const r = 460 + Math.random() * 520;
      const x = p.x + Math.cos(a) * r;
      const y = p.y + Math.sin(a) * r;
      if (x < EDGE_MARGIN || y < EDGE_MARGIN || x > w.width - EDGE_MARGIN || y > w.height - EDGE_MARGIN) continue;
      if (hostilityAt(w, x, y) >= 1) continue;
      const cost = pathHostility(w, x, y) * 2000 + Math.min(2000, dangerPenalty(w, threats, x, y, 400))
        + terrainDetourSec(w, x, y) * 240
        + Math.abs(angleDiff(a, mem.heading ?? a)) * 60;
      if (!best || cost < best.cost) best = { x, y, cost };
    }
    return best || { x: w.width / 2, y: w.height / 2 };
  }

  // ------------------------------------------------------------------ Руление
  // Желаемое направление: сумма взвешенных векторов. Затем из 32 курсов рядом с ним берём тот,
  // что не упирается в препятствие, лаву, край карты и чужой биом.
  function steerField(w, goal, threats, now, urgent) {
    const { p } = w;
    let vx = 0;
    let vy = 0;
    if (goal) {
      const d = Math.max(1, dist(p, goal));
      const pull = goal.pull ?? 1;
      vx += ((goal.x - p.x) / d) * pull;
      vy += ((goal.y - p.y) / d) * pull;
    }
    const range = w.evade * 1.6;
    for (const t of threats) {
      if (t.soonest > range) continue;
      // Отталкиваемся от точки, где хищник окажется, а не где он сейчас.
      const lead = clamp(t.dist / Math.max(150, t.chase), 0, 0.7);
      const fx = t.x + t.vx * lead;
      const fy = t.y + t.vy * lead;
      let dx = p.x - fx;
      let dy = p.y - fy;
      if (Math.hypot(dx, dy) < p.radius) { dx = p.x - t.x; dy = p.y - t.y; }
      const len = Math.hypot(dx, dy) || 1;
      const k = (urgent ? 2.6 : 0.9) * (1 - t.soonest / range) ** 2 + (urgent ? 0.4 : 0);
      vx += (dx / len) * k;
      vy += (dy / len) * k;
    }
    for (const o of w.obstacles) {
      const d = Math.hypot(p.x - o.x, p.y - o.y) || 1;
      const gap = d - o.radius - p.radius;
      if (gap > 60 || o.id === goal?.id) continue;
      const nx = (p.x - o.x) / d;
      const ny = (p.y - o.y) / d;
      if (vx * nx + vy * ny >= 0) continue;
      const side = Math.sign(-ny * vx + nx * vy) || 1;
      const k = (1 - clamp(gap, 0, 60) / 60);
      vx += (nx * 0.5 - ny * side * 0.9) * k;
      vy += (ny * 0.5 + nx * side * 0.9) * k;
    }

    // Еда у самого края карты: на подходе к ней отступ от края сжимается, иначе бот кружит рядом и не ест.
    const eating = goal && (goal.kind === 'food' || goal.kind === 'prey') && !urgent && dist(p, goal) < 420;
    const goalEdge = eating ? Math.min(goal.x, goal.y, w.width - goal.x, w.height - goal.y) : Infinity;
    const worldMargin = SG && goalEdge < SG.WORLD_MARGIN + 20 ? clamp(goalEdge - 20, 20, SG.WORLD_MARGIN) : SG?.WORLD_MARGIN ?? 110;
    const wall = (gap) => 1.0 * clamp(1 - gap / worldMargin, 0, 1) ** 2;
    vx += wall(p.x) - wall(w.width - p.x);
    vy += wall(p.y) - wall(w.height - p.y);
    let best = Math.hypot(vx, vy) > 1e-3 ? Math.atan2(vy, vx) : (mem.heading ?? p.angle ?? 0);
    if (now < mem.unstuckUntil && Number.isFinite(mem.unstuckAngle)) best = mem.unstuckAngle;
    const goalDist = goal ? dist(p, goal) : Infinity;

    // Единый лёгкий фильтр: границы мира, чужой биом, прямые опасности (кактус/лава/мухоловка/блэклист).
    if (SG) {
      const guard = SG.chooseSafeSteerAngle(best, {
        player: p,
        mob: w.mob,
        worldW: w.width,
        worldH: w.height,
        worldMargin,
        biomeMargin: Math.min(w.biomeMargin || 100, SG.BIOME_MARGIN),
        biomeRects: w.biomeRects,
        allowedBiomes: w.allowedBiomes,
        zones: w.forbiddenZones,
        maps: MAPS,
        mapId: w.mapId,
        goalDist,
        sideBias: mem.guardBias,
        prevHeading: mem.heading,
        urgent,
        returning: mem.returning
      });
      best = guard.angle;
      mem.guardBias = guard.sideBias;
    }

    // Плавный поворот + deadband 3° в мирном режиме фарма (против дрожания руля).
    const dt = clamp((now - mem.headingAt) / 1000, 0, 0.25);
    const diffBest = mem.heading === null ? 0 : angleDiff(best, mem.heading);
    if (!urgent && mem.heading !== null && Math.abs(diffBest) < (3 * Math.PI) / 180) {
      mem.headingAt = now;
      return mem.heading;
    }
    const maxTurn = (urgent ? 16 : 6.5) * dt;
    const heading = mem.heading === null || dt === 0 && mem.headingAt === 0
      ? best
      : mem.heading + clamp(diffBest, -maxTurn, maxTurn);
    mem.heading = Math.atan2(Math.sin(heading), Math.cos(heading));
    mem.headingAt = now;
    return mem.heading;
  }

  function clearAhead(w, ang, distPx) {
    const { p } = w;
    const x = p.x + Math.cos(ang) * distPx;
    const y = p.y + Math.sin(ang) * distPx;
    let room = Math.min(x, y, w.width - x, w.height - y);
    for (const o of w.obstacles) {
      if (!o || o.id === mem.unstuckObsId) continue;
      room = Math.min(room, Math.hypot(x - o.x, y - o.y) - (o.radius || 20) - p.radius);
    }
    return room;
  }

  function watchStuck(w, plan, now) {
    const { p } = w;
    const frozen = Boolean(p.status?.frozen || p.status?.stunned);
    const hardFood = plan?.goal?.species || plan?.prey?.species || '';
    const eatingHard = Boolean(plan?.eating) || ['cactus', 'cactus_small', 'mushroom', 'brown_mushroom', 'conch', 'clam'].includes(hardFood);
    const moving = Boolean(plan && !plan.hold && !eatingHard && !frozen && !p.inTree && !p.holeId && w.cfg.botMode !== 'afk');
    if (mem.unstuckUntil && now >= mem.unstuckUntil && mem.unstuckGoalId && plan?.goal?.id === mem.unstuckGoalId) {
      if (dist(p, plan.goal) >= (mem.unstuckGoalD || 0) - 8) ban(plan.goal.id, now, 25000);
      mem.unstuckGoalId = '';
    }
    if (!moving) { mem.track.length = 0; return; }
    mem.track.push({ x: p.x, y: p.y, at: now });
    while (mem.track.length && now - mem.track[0].at > 1000) mem.track.shift();
    const first = mem.track[0];
    if (now < mem.unstuckUntil || now - first.at < 900) return;
    const elapsedSec = Math.max(0.3, (now - first.at) / 1000);
    const expected = Math.max(40, w.speed * elapsedSec);
    if (dist(first, p) >= expected * 0.2) return;
    let wall = null;
    let wallGap = Infinity;
    for (const o of w.obstacles) {
      if (!o) continue;
      if (o.type === 'hill' && (w.mob?.canFly || w.mob?.canClimbHills)) continue;
      if ((o.type === 'tree' || o.type === 'rock') && w.mob?.canFly) continue;
      const gap = dist(o, p) - (o.radius || 20) - p.radius;
      if (gap < wallGap && gap < (o.radius || 20) + 50) { wall = o; wallGap = gap; }
    }
    if (!wall) return;
    const toC = Math.atan2(wall.y - p.y, wall.x - p.x);
    const left = toC + Math.PI / 2;
    const right = toC - Math.PI / 2;
    const side = clearAhead(w, left, 90) >= clearAhead(w, right, 90) ? left : right;
    mem.unstuckAngle = side;
    mem.unstuckObsId = wall.id || '';
    mem.unstuckUntil = now + 1600;
    mem.unstuckGoalD = plan.goal ? dist(p, plan.goal) : Infinity;
    mem.unstuckGoalId = plan.goal?.id || '';
    mem.track.length = 0;
  }

  function holeExitAngle(w, hole, start) {
    const { p } = w;
    const cx = hole?.x ?? p.x;
    const cy = hole?.y ?? p.y;
    for (let i = 0; i < 6; i++) {
      const a = start + i * (Math.PI / 3);
      const x = cx + Math.cos(a) * ((hole?.radius || 40) + p.radius + 36);
      const y = cy + Math.sin(a) * ((hole?.radius || 40) + p.radius + 36);
      const blocked = w.obstacles.some((o) => o && o.type !== 'hole' && Math.hypot(x - o.x, y - o.y) < (o.radius || 20) + p.radius);
      if (!blocked) return a;
    }
    return start;
  }

  function watchHoleExit(w, plan, now) {
    const { p } = w;
    const hx = mem.holeExit;
    const idle = { active: false, angle: null, attempts: 0, boost: false };
    if (w.cfg.botMode === 'afk' || !p.holeId) {
      if (!p.holeId && hx.id) ban(hx.id, now, 45000);
      hx.id = '';
      hx.active = false;
      hx.since = hx.lastAt = hx.attempts = 0;
      return idle;
    }
    if (plan.hold) {
      hx.id = p.holeId;
      hx.active = false;
      hx.since = hx.lastAt = hx.attempts = 0;
      return idle;
    }
    const hole = (w.holes || []).find((h) => String(h.id) === String(p.holeId)) || null;
    if (hx.id !== p.holeId || !hx.since) {
      hx.id = p.holeId;
      hx.since = now;
      hx.lastAt = now;
      hx.attempts = 0;
      hx.angle = holeExitAngle(w, hole, Math.atan2((hole?.y ?? p.y) - p.y, (hole?.x ?? p.x) - p.x) || (p.angle || 0));
      hx.active = true;
      return { active: true, angle: hx.angle, attempts: 0, boost: false };
    }
    hx.active = true;
    if (mem.targetId) mem.targetProgressAt = now;
    let boost = false;
    if (now - hx.since >= 450 && now - hx.lastAt >= 450) {
      hx.lastAt = now;
      hx.attempts++;
      hx.angle = holeExitAngle(w, hole, (hx.angle || 0) + Math.PI / 3);
      boost = hx.attempts === 1 || hx.attempts % 2 === 1;
    }
    return { active: true, angle: hx.angle, attempts: hx.attempts, boost };
  }

  // Цель, к которой 4 с не удаётся приблизиться и которая не теряет HP, недостижима.
  function watchTarget(id, d, hp, now) {
    if (mem.holeExit.active) {
      mem.targetProgressAt = now;
      return;
    }
    if (id !== mem.targetId) {
      mem.targetId = id;
      mem.targetBest = d;
      mem.targetHp = hp;
      mem.targetProgressAt = now;
      return;
    }
    if (d < mem.targetBest - 12 || hp < mem.targetHp) {
      mem.targetBest = Math.min(mem.targetBest, d);
      mem.targetHp = hp;
      mem.targetProgressAt = now;
    } else if (now - mem.targetProgressAt > 4000) {
      ban(id, now, 12000);
      mem.targetId = '';
    }
  }

  // Стоим у кромки воды. Пока ресурс растёт, пьём; не растёт 2.5 с — подходим глубже, озеро не баним.
  function drinkAtRim(source, resource, now) {
    const rim = mem.rim;
    if (source.inside || source.d > RIM_REACH || source.name === 'drop') {
      if (!source.inside) rim.id = '';
      return false;
    }
    if (rim.id !== source.id) {
      rim.id = source.id;
      rim.resource = resource;
      rim.growAt = now;
    } else if (resource > rim.resource + 0.5) {
      rim.growAt = now;
      rim.resource = resource;
    } else if (resource < rim.resource) rim.resource = resource;
    if (now - rim.growAt <= 2500) {
      mem.targetProgressAt = now;
      return true;
    }
    if (rim.deepId === source.id) return false; // глубже уже пробовали: дальше решает обычный таймаут
    rim.deepId = source.id;
    rim.id = '';
    mem.targetProgressAt = now;
    mem.targetBest = Infinity;
    return false;
  }

  const DUCK_SPECIES = new Set(['duck', 'baby_duck', 'angry_duck']);

  // Режим «Фарм уток»: закрепляется за текущим озером, не выходит за его границы и охотится только на уток.
  function decideDuckFarm(w, threats, plan, now) {
    const { p, cfg } = w;
    let lake = mem.duckLake;
    if (lake && lake.id) {
      const live = w.lakes.find((l) => l.id === lake.id);
      if (live) lake = mem.duckLake = { id: live.id, x: live.x, y: live.y, radius: live.radius };
    }
    if (!lake || !lake.id) {
      const inside = w.lakes.find((l) => dist(l, p) <= l.radius + p.radius * 0.5);
      const nearest = inside || [...w.lakes].sort((a, b) => (dist(a, p) - a.radius) - (dist(b, p) - b.radius))[0];
      if (nearest) {
        lake = mem.duckLake = { id: nearest.id, x: nearest.x, y: nearest.y, radius: nearest.radius };
      } else if (!lake) {
        lake = mem.duckLake = { id: '', x: p.x, y: p.y, radius: 260 };
      }
    }
    mem.refill = false;
    mem.sourceId = '';
    const lakeR = Math.max(80, lake.radius || 260);
    const keepR = Math.max(40, lakeR - Math.max(12, p.radius * 0.45));
    const clampToLake = (tx, ty) => {
      const dx = tx - lake.x;
      const dy = ty - lake.y;
      const d = Math.hypot(dx, dy);
      if (d <= keepR || d < 1e-3) return { x: tx, y: ty };
      return { x: lake.x + (dx / d) * keepR, y: lake.y + (dy / d) * keepR };
    };

    const dCenter = dist(p, lake);
    const outsideLake = dCenter > lakeR + p.radius * 0.2;

    // Защита хвоста: пока бьём одну утку, другая (или утёнок) может подойти сзади.
    // Съедобную резко перехватываем и едим; несъедобную разворачиваем мордой на месте (без ухода с озера).
    let best = null;
    let tailThreat = null;
    let otherLakeDuck = null;
    for (const e of w.state.entities || []) {
      if (!DUCK_SPECIES.has(e.species)) continue;
      if (isBanned(e.id, now) || e.flying || e.spawnImmunity || e.diving) continue;
      if (e.holeId && String(e.holeId) !== '0') continue;
      const er = e.radius || 16;
      const centerD = dist(p, e);
      const gap = Math.max(0, centerD - p.radius - er);
      const toDuck = Math.atan2(e.y - p.y, e.x - p.x);
      const rearDiff = Math.abs(angleDiff(toDuck, (p.angle || 0) + Math.PI));
      const closing = -(((e.vx || 0) * (e.x - p.x) + (e.vy || 0) * (e.y - p.y)) / Math.max(1, centerD));
      const nearRear = (rearDiff < 1.15 && gap < Math.max(85, p.radius * 2.2))
        || (rearDiff < 1.45 && gap < Math.max(55, p.radius * 1.4));
      const heldGuard = mem.duckGuard.id === e.id && now < mem.duckGuard.until && gap < Math.max(105, p.radius * 2.6);
      const inGuardZone = !outsideLake || gap < 55;
      if (inGuardZone && (nearRear || heldGuard) && dist(e, lake) <= lakeR + er + 60) {
        const urgency = gap - (closing > 10 ? 18 : 0) - (e.species === 'angry_duck' ? 14 : 0) - (heldGuard ? 25 : 0);
        if (!tailThreat || urgency < tailThreat.urgency) {
          tailThreat = { e, gap, centerD, toDuck, heldGuard, edible: canEatCreature(p, e), urgency };
        }
      }

      if (dist(e, lake) > lakeR + er + 40 && canEatCreature(p, e) && gap < 900) {
        const home = w.lakes.find((l) => l.id !== lake.id && dist(l, e) <= (l.radius || 80) + er + 20);
        if (home && (!otherLakeDuck || gap < otherLakeDuck.gap)) otherLakeDuck = { e, gap, lake: home };
      }

      if (outsideLake) continue;
      if (!canEatCreature(p, e)) continue;
      const aiMeta = GD.getAiTargetMeta ? GD.getAiTargetMeta(e.species) : null;
      if (dist(e, lake) > lakeR + er * 0.4) continue;
      const danger = dangerPenalty(w, threats, e.x, e.y, cfg.farmSafeDist * w.profile.safe);
      if (danger === Infinity) continue;
      const own = Math.max(80, w.speed * speedFactor(w, e.x, e.y));
      const worth = aiMeta ? aiMeta.xpValue : 200;
      const eta = gap / own + (aiMeta ? aiMeta.eatTimeSec : 1.1);
      const risk = danger > 0 ? Math.max(0.3, 1 - danger / 2200) : 1;
      const score = (worth / Math.max(0.5, eta)) * risk + (mem.lockedTarget?.id === e.id ? 60 : 0);
      if (!best || score > best.score) {
        const lead = clamp(gap / own, 0, 0.55);
        const aim = clampToLake(e.x + (e.vx || 0) * lead, e.y + (e.vy || 0) * lead);
        best = { e, d: gap, aim, score };
      }
    }

    if (tailThreat) {
      const te = tailThreat.e;
      mem.duckGuard = { id: te.id, until: tailThreat.heldGuard ? mem.duckGuard.until : now + 350 };
      const aim = tailThreat.edible
        ? clampToLake(te.x, te.y)
        : clampToLake(p.x + Math.cos(tailThreat.toDuck) * Math.min(28, tailThreat.centerD), p.y + Math.sin(tailThreat.toDuck) * Math.min(28, tailThreat.centerD));
      const toAim = Math.atan2(aim.y - p.y, aim.x - p.x);
      const toOut = Math.atan2(p.y - lake.y, p.x - lake.x);
      const nearRimOut = dCenter > keepR - 45 && Math.cos(angleDiff(toAim, toOut)) > 0.25;
      if (tailThreat.edible) {
        watchTarget(te.id, tailThreat.gap, te.hp, now);
        mem.lockedTarget = { id: te.id, x: te.x, y: te.y, kind: 'prey', clusterXp: 0 };
      } else {
        mem.lockedTarget = null;
      }
      return {
        ...plan, mode: 'DUCK_FARM', urgent: true,
        detail: `Защита хвоста: ${pretty(te.species)} (${px(tailThreat.gap)})`,
        prey: tailThreat.edible ? te : null, preyDist: tailThreat.gap,
        strike: tailThreat.edible && !nearRimOut && !outsideLake,
        goal: { x: aim.x, y: aim.y, id: te.id, radius: te.radius || 16, kind: 'prey', pull: 2.0 },
        focus: { key: `duckguard:${te.id}`, x: te.x, y: te.y, r: (te.radius || 16) + 12, kind: 'prey', label: 'хвост!' }
      };
    }
    mem.duckGuard = { id: '', until: 0 };

    if (outsideLake) {
      if (otherLakeDuck) {
        const home = otherLakeDuck.lake;
        mem.duckLake = { id: home.id, x: home.x, y: home.y, radius: home.radius };
        mem.lockedTarget = null;
        return {
          ...plan, mode: 'DUCK_FARM', detail: `Утки на другом озере (${px(otherLakeDuck.gap)})`,
          goal: { x: home.x, y: home.y, id: home.id, radius: Math.max(24, (home.radius || 80) * 0.45), kind: 'water', pull: 1.8 },
          focus: { key: `ducklake:${home.id}`, x: home.x, y: home.y, r: home.radius || 80, kind: 'water', label: 'озеро (утки)' }
        };
      }
      mem.lockedTarget = null;
      return {
        ...plan, mode: 'DUCK_FARM', detail: `Возврат на озеро (${px(Math.max(0, dCenter - lakeR))})`,
        goal: { x: lake.x, y: lake.y, id: lake.id, radius: Math.max(24, keepR * 0.5), kind: 'water', pull: 1.8 },
        focus: { key: `ducklake:${lake.id || 'anchor'}`, x: lake.x, y: lake.y, r: lakeR, kind: 'water', label: 'озеро (утки)' }
      };
    }

    if (best) {
      mem.duckEmptySince = 0;
      watchTarget(best.e.id, best.d, best.e.hp, now);
      mem.lockedTarget = { id: best.e.id, x: best.e.x, y: best.e.y, kind: 'prey', clusterXp: 0 };
      const toAim = Math.atan2(best.aim.y - p.y, best.aim.x - p.x);
      const toOut = Math.atan2(p.y - lake.y, p.x - lake.x);
      const nearRimOut = dCenter > keepR - 45 && Math.cos(angleDiff(toAim, toOut)) > 0.25;
      return {
        ...plan, mode: 'DUCK_FARM', detail: `Утка: ${pretty(best.e.species)} (${px(best.d)})`,
        prey: best.e, preyDist: best.d, strike: !nearRimOut,
        goal: { x: best.aim.x, y: best.aim.y, id: best.e.id, radius: best.e.radius || 16, kind: 'prey', pull: 1.4 },
        focus: { key: `duck:${best.e.id}`, x: best.e.x, y: best.e.y, r: (best.e.radius || 16) + 10, kind: 'prey', label: pretty(best.e.species) }
      };
    }

    mem.lockedTarget = null;
    if (otherLakeDuck && (!mem.duckEmptySince || now - mem.duckEmptySince > 12000)) {
      const home = otherLakeDuck.lake;
      mem.duckLake = { id: home.id, x: home.x, y: home.y, radius: home.radius };
      mem.duckEmptySince = 0;
      return {
        ...plan, mode: 'DUCK_FARM', detail: `Переход к уткам (${px(otherLakeDuck.gap)})`,
        goal: { x: home.x, y: home.y, id: home.id, radius: Math.max(24, (home.radius || 80) * 0.45), kind: 'water', pull: 1.6 },
        focus: { key: `ducklake:${home.id}`, x: home.x, y: home.y, r: home.radius || 80, kind: 'water', label: 'озеро (утки)' }
      };
    }
    if (!mem.duckEmptySince) mem.duckEmptySince = now;
    const orbitAng = Math.atan2(p.y - lake.y, p.x - lake.x) + 0.55;
    const orbitR = Math.min(keepR * 0.65, Math.max(30, lakeR * 0.42));
    return {
      ...plan, mode: 'DUCK_FARM', detail: 'Жду уток на озере',
      goal: { x: lake.x + Math.cos(orbitAng) * orbitR, y: lake.y + Math.sin(orbitAng) * orbitR, id: lake.id, radius: 24, kind: 'water', pull: 1.0 },
      focus: { key: `ducklake:${lake.id || 'anchor'}`, x: lake.x, y: lake.y, r: lakeR, kind: 'water', label: 'озеро (утки)' }
    };
  }

  // ------------------------------------------------------------------ Решение на этот тик
  const CLIMB_REACH = 20;
  const RIM_REACH = 16;

  function decide(w, threats, now) {
    const { p, cfg, t } = w;
    const plan = { mode: 'IDLE', detail: '', goal: null, hold: false, urgent: false, steer: true };
    const { hurt, evade: evadeDist } = w;

    const bouncing = now < mem.bounceUntil;
    const tail = !WC && (cfg.botMode === 'tailbite' || cfg.botMode === '1v1') && !hurt && !bouncing ? planTailbite(w, threats, now) : null;
    if (now < mem.bounceUntil) {
      const foe = threats.find((f) => f.id === mem.bounceFrom)
        || (w.state.entities || []).find((e) => e.id === mem.bounceFrom);
      if (foe) {
        const a = Math.atan2(p.y - foe.y, p.x - foe.x);
        return {
          ...plan, mode: 'BOUNCE', detail: pretty(foe.species), urgent: true, foe: { ...foe, dist: dist(p, foe) - p.radius - foe.radius },
          goal: { x: p.x + Math.cos(a) * 300, y: p.y + Math.sin(a) * 300, kind: 'flee', pull: 1.5 }
        };
      }
    }

    const active = tail ? threats.filter((f) => f.id !== tail.e.id) : threats;
    const slack = mem.fleeing ? 1.35 : 1;
    const danger = active.filter((f) => f.dist < evadeDist * slack
      || f.soonest < evadeDist * 0.4 * slack
      || (f.etaMs < 1600 && f.dist < evadeDist * 1.8));

    // 1. Сидим в укрытии, пока хищник рядом.
    const shelter = currentRefuge(w, active);
    const critWater = w.resource < cfg.waterCritical;
    if (shelter) {
      const near = active.some((f) => f.dist < evadeDist * 1.5);
      if (near) mem.safeSince = 0;
      else if (!mem.safeSince) mem.safeSince = now;
      const wait = near || now - mem.safeSince < 1200;
      if (wait && (mem.fleeing || danger.length) && w.resource > cfg.waterCritical * 0.6) {
        mem.fleeing = true;
        const home = shelter === 'hole' ? w.holes.find((h) => h.id === p.holeId) : mem.refuge;
        const spot = home || p;
        return {
          ...plan, mode: shelter === 'hole' ? 'HOLE_HIDE' : 'CLIMB_HIDE', detail: active[0] ? pretty(active[0].species || active[0].label) : '',
          goal: { x: spot.x, y: spot.y, id: home?.id, radius: home?.radius || 20, kind: 'refuge' }, hold: true
        };
      }
      mem.fleeing = false;
    }

    // 2. Бегство.
    if (danger.length) {
      mem.fleeing = true;
      const foe = danger.reduce((a, b) => (b.soonest + b.dist < a.soonest + a.dist ? b : a));
      const refuge = p.inTree || p.holeId ? null : findRefuge(w, danger, now);
      mem.refuge = refuge;
      if (refuge) {
        const d = dist(p, refuge);
        const reach = refuge.kind === 'tree' ? w.trees.find((e) => e.id === refuge.id).w / 4.5 + p.radius + CLIMB_REACH : 14;
        if (d > reach) mem.refugeArrivedAt = 0;
        else if (!mem.refugeArrivedAt) mem.refugeArrivedAt = now;
        else if (refuge.kind !== 'height' && now - mem.refugeArrivedAt > 1600) ban(refuge.id, now, 20000); // не пускает
        return {
          ...plan, mode: refuge.kind === 'hole' ? 'HOLE_HIDE' : 'CLIMB_HIDE', detail: `${pretty(foe.species || foe.label)} (${px(foe.dist)})`,
          goal: { ...refuge, kind: 'refuge', pull: 3 }, hold: refuge.kind !== 'tree' && d <= reach,
          urgent: true, foe, climb: refuge.kind === 'tree' && d <= reach && !p.inTree
        };
      }
      return {
        ...plan, mode: 'FLEE', detail: `${pretty(foe.species || foe.label)} (${px(foe.dist)})`, urgent: true, foe,
        climb: p.inTree, goal: null
      };
    }
    mem.fleeing = false;
    mem.refuge = null;
    // Опасность прошла: с дерева слезаем, иначе еды не достать.
    plan.climb = p.inTree;

    // 2b. Рефлекс боли (RECOIL): отскок строго прочь от объекта, нанёсшего урон (через Spatial Guard).
    if (now < mem.recoilUntil) {
      return {
        ...plan, mode: 'RECOIL', detail: `Отскок: ${mem.recoilLabel}`, urgent: true, sprint: mem.recoilSprint,
        goal: { x: p.x + Math.cos(mem.recoilAngle) * 320, y: p.y + Math.sin(mem.recoilAngle) * 320, kind: 'flee', pull: 2.2 }
      };
    }

    // 2c. Фарм уток: строго держимся выбранного озера и едим только уток.
    if (!cfg.duckFarm) { mem.duckLake = null; mem.duckGuard = { id: '', until: 0 }; }
    else if (cfg.botMode === 'farm') return decideDuckFarm(w, threats, plan, now);

    // 3. Чужой биом (RETURN_BIOME): приоритет выше любого фарма и обычной воды (уступает лишь побегу < 220px).
    const here = hostilityAt(w, p.x, p.y);
    const curClear = SG ? SG.biomeClearanceForAllowed(w.biomeRects, w.allowedBiomes, p.x, p.y) : (here >= 1 ? -1 : 200);
    const suffering = p.status?.shivering || p.status?.sweating;
    if (here >= 1 || curClear < 0) mem.returning = true;
    const back = mem.returning || suffering ? biomeReturnPoint(w) : null;
    if (mem.returning && here < 1 && curClear >= (SG ? SG.RETURN_DEPTH - 20 : 200)) mem.returning = false;
    if (mem.returning && back) {
      return {
        ...plan, mode: 'RETURN_BIOME', detail: `Возврат в ${back.biome} (${px(dist(p, back))})`,
        goal: { x: back.x, y: back.y, radius: 24, kind: 'biome', allowHostile: here >= 1 || curClear < 0 }
      };
    }

    // 4. Ресурс: ищем заранее, при критическом уровне бросаем всё остальное.
    const criticalRes = w.resource < cfg.waterCritical;
    if (w.resource <= cfg.waterSeek || (p.status?.burning && p.resourceType === 'water')) mem.refill = true;
    // 92% держало бота на луже, пока вокруг гнила еда. Горения это не касается.
    const burningThirst = Boolean(p.status?.burning && p.resourceType === 'water');
    if (w.resource >= (burningThirst ? 96 : 78)) mem.refill = false;
    if (!mem.refill) { mem.sourceId = ''; mem.rim.id = mem.rim.deepId = ''; }
    rememberWater(w, now);
    let source = null;
    if (mem.refill) {
      source = pickSource(w, threats, now, criticalRes);
      const patience = 350 + Math.max(0, cfg.waterSeek - w.resource) * 45;
      // Уже выбранную воду не бросаем на полпути ради ягоды.
      if (source && !criticalRes && source.id !== mem.sourceId && source.cost > patience) source = null;
      // Рядом нормальная еда и жажда ещё не критическая — доедаем, потом пьём.
      if (source && !criticalRes && w.resource > cfg.waterCritical + 8) {
        const closeFood = collectFoods(w, threats, now).some((f) => f.d < 320 && f.worth >= 30 && f.risk > 0.55);
        if (closeFood) source = null;
      }
      mem.sourceId = source ? source.id : '';
    }

    if (source) {
      const atRim = drinkAtRim(source, w.resource, now);
      if (!source.inside && !atRim) watchTarget(source.id, source.d, 0, now);
      return {
        ...plan, mode: p.resourceType === 'lava' ? 'LAVA' : p.resourceType === 'energy' ? 'ENERGY' : 'WATER',
        detail: source.inside || atRim ? `${Math.round(w.resource)}%` : `${pretty(source.name)} (${px(source.d)})`,
        goal: { ...source, kind: 'water', allowHostile: hostilityAt(w, source.x, source.y) >= 1 }, hold: source.inside || atRim,
        focus: { key: `water:${source.id}`, x: source.x, y: source.y, r: source.radius, kind: 'water', label: 'вода' }
      };
    }
    // Воды не видно, а запас кончается: идём к запомненному или известному по карте источнику.
    if (mem.refill && w.resource < Math.max(cfg.waterCritical + 12, 32)) {
      const trip = planWaterTrip(w, threats, now);
      if (trip) {
        return {
          ...plan, mode: 'WATER', detail: `ищу воду (${px(dist(p, trip))})`,
          goal: { x: trip.x, y: trip.y, radius: 40, kind: 'water' },
          focus: { key: trip.key, x: trip.x, y: trip.y, r: 60, kind: 'water', label: 'вода' }
        };
      }
    }

    // 5. Охота, кучи еды и переходы.
    if (tail) {
      mem.lockedTarget = null;
      watchTarget(tail.e.id, tail.progress, tail.e.hp, now);
      return {
        ...plan, mode: 'TAILBITE', detail: `${pretty(tail.e.species)} (${px(tail.d)})`, ignore: tail.e.id, prey: tail.e, preyDist: tail.d,
        strike: tail.strike, goal: { ...tail.aim, id: tail.e.id, radius: 12, kind: 'tail', pull: 1.4 }
      };
    }

    // Оппортунизм на высоких тирах (11–15): раненый занятый враг.
    if (!hurt) {
      const opp = pickOpportunisticTarget(w, threats, now);
      if (opp) {
        mem.lockedTarget = null;
        watchTarget(opp.e.id, opp.d, opp.e.hp, now);
        return {
          ...plan, mode: 'TAILBITE', detail: `Охота: ${pretty(opp.e.species)} (${px(opp.d)})`, ignore: opp.e.id, prey: opp.e, preyDist: opp.d,
          strike: opp.strike, goal: { ...opp.aim, id: opp.e.id, radius: 12, kind: 'tail', pull: 1.4 }
        };
      }
    }

    const brain = mem.brain;
    const foods = collectFoods(w, threats, now);
    if (GRID && mem.farmGrid) {
      GRID.update(mem.farmGrid, p, foods.map((f) => ({ x: f.x, y: f.y, xpValue: f.worth })), threats, now, cfg.farmRadius);
    }
    const pile = BR.choosePile(brain, BR.buildPiles(foods, w.speed, w.tune, brain.pile), p, now, w.tune);

    // 5a. Ульевой фарм (T6..T11 на суше): мордой к пчеле, прячем хвост.
    const beeSpot = !hurt ? pickBeeFarmTarget(w, threats, now) : null;
    if (beeSpot) {
      watchTarget(beeSpot.e.id, beeSpot.d, beeSpot.e.hp, now);
      mem.lockedTarget = { id: beeSpot.e.id, x: beeSpot.e.x, y: beeSpot.e.y, kind: 'prey', clusterXp: 0 };
      return {
        ...plan, mode: 'BEE_FARM', detail: `Улей: пчела (${px(beeSpot.d)})`,
        prey: beeSpot.e, preyDist: beeSpot.d, strike: beeSpot.d < 140,
        goal: { x: beeSpot.e.x, y: beeSpot.e.y, id: beeSpot.e.id, radius: beeSpot.e.radius || 12, kind: 'prey' }
      };
    }

    // 5c. Охота: выгоднее еды рядом или включена активная охота.
    const hunt = !hurt ? pickHunt(w, threats, now, pile ? pile.score : 0) : null;
    if (hunt) {
      const { e, d, aim } = hunt;
      mem.lockedTarget = { id: e.id, x: e.x, y: e.y, kind: 'prey', clusterXp: 0 };
      return {
        ...plan, mode: 'HUNT', detail: `Охота: ${pretty(e.species)} (${px(d)})`, prey: e, preyDist: d, strike: true,
        goal: { ...aim, id: e.id, radius: e.radius, kind: 'prey' },
        focus: { key: `hunt:${e.id}`, x: e.x, y: e.y, r: e.radius + 8, kind: 'prey', label: pretty(e.species) }
      };
    }

    // Крошки бросаем только если они почти ничего не дают. Раньше порог 120 XP/с уводил от нормальной еды в пустой спот.
    const richSpots = p.tier >= 2 && (w.t.home === 'land' || w.t.home === 'volcano');
    const crumbs = pile && pile.count <= 2 && pile.score < (p.tier >= 6 ? 14 : 5) && !BR.isInside(pile, p) && richSpots;
    if (pile && !crumbs) {
      const item = BR.chooseItem(brain, pile, p, mem.heading ?? undefined, w.speed);
      const bite = BR.chooseBite(brain, foods, p, item, now);
      const eat = bite || item;
      mem.lockedTarget = { id: eat.id, x: pile.x, y: pile.y, kind: 'food', clusterXp: pile.worth };
      watchTarget(eat.id, eat.d, eat.e.hp, now);
      const name = `${pretty(pile.species)}${pile.mixed ? ' и др.' : ''}`;
      const what = pile.count > 1 ? `куча ×${pile.count}, ${name}` : name;
      return {
        ...plan, mode: 'FARM', eating: eat.d < 25,
        detail: bite ? `Ем ${pretty(eat.species)} по пути → ${what}` : pile.count > 1 && item.d > 160 ? `Иду: ${what} (${px(pile.near)})` : `Ем ${pretty(eat.species)} (${px(eat.d)})`,
        goal: { x: eat.x, y: eat.y, id: eat.id, radius: eat.e.radius, kind: 'food' },
        focus: {
          key: `pile:${brain.pile.since}`, x: pile.x, y: pile.y, r: Math.max(40, pile.spread + 45),
          kind: 'food', label: pile.count > 1 ? `×${pile.count} ${name}` : name
        }
      };
    }

    // Привязка к кустам на T1 (только если вокруг действительно пусто).
    if (p.tier === 1) {
      const anchors = [...w.bushes, ...w.stones].filter((b) =>
        hostilityAt(w, b.x, b.y) < 1 && dist(p, b) < 900 && !isPoiOnCooldown(`anchor:${b.id}`, now)
        && dangerPenalty(w, threats, b.x, b.y, cfg.farmSafeDist * w.profile.safe) < Infinity
      ).sort((a, b) => dist(p, a) - dist(p, b));
      const a = anchors.find((b) => b.id === mem.anchorId) || anchors[0];
      mem.anchorId = a ? a.id : '';
      if (a) {
        const ad = dist(p, a);
        // Ждём ягоды у куста не дольше 7 с, потом уходим искать дальше.
        if (ad < 200) {
          const since = mem.anchorSince.get(a.id) || now;
          mem.anchorSince.set(a.id, since);
          if (now - since > 7000) {
            mem.anchorSince.delete(a.id);
            mem.poiCooldowns.set(`anchor:${a.id}`, now + 45000);
          }
        }
        const orbitAng = Math.atan2(p.y - a.y, p.x - a.x) + (ad < 185 ? 0.55 : 0);
        mem.lockedTarget = { id: a.id, x: a.x, y: a.y, kind: 'anchor', clusterXp: 0 };
        const name = a.type === 'healing_stone' ? 'камня' : 'куста';
        return {
          ...plan, mode: 'FARM', detail: `Жду ягоды у ${name} (${px(ad)})`,
          goal: { x: a.x + Math.cos(orbitAng) * 145, y: a.y + Math.sin(orbitAng) * 145, id: a.id, radius: 20, kind: 'food' },
          focus: { key: `anchor:${a.id}`, x: a.x, y: a.y, r: 60, kind: 'explore', label: 'куст' }
        };
      }
    }

    // 5e. Переход к другому месту с попутной едой.
    const trip = planTrip(w, threats, now);
    const snack = BR.chooseBite(brain, foods, p, trip, now);
    const goal = snack ? { x: snack.x, y: snack.y, id: snack.id, radius: snack.e.radius, kind: 'food' }
      : { x: trip.x, y: trip.y, radius: trip.r, kind: trip.kind === 'poi' ? 'food' : 'explore' };
    mem.lockedTarget = null;
    mem.targetId = '';
    return {
      ...plan, mode: trip.kind === 'poi' ? 'MIGRATE_POI' : 'EXPLORE',
      detail: `${snack ? `Ем ${pretty(snack.species)} ` : ''}→ ${trip.label} (${px(dist(p, trip))})`,
      goal, focus: { key: trip.key, x: trip.x, y: trip.y, r: 60, kind: 'explore', label: trip.label }
    };
  }

  // Рывок, способность и ныряние: только когда они что-то дают, с учётом кулдауна и запаса ресурса.
  function pickSkills(w, plan, now) {
    const { p, cfg, t } = w;
    const out = [];
    if (plan.climb && now - mem.climbAt > 900) {
      mem.climbAt = now;
      out.push({ type: 'ability', kind: 'climb', durationMs: 60 });
    }
    if (p.holeId || p.inTree || plan.hold) return out;
    const foe = plan.foe;
    const heading = mem.heading ?? 0;

    // Пока открыто меню эволюции, пробел в игре выбирает первый вариант, а не делает рывок.
    // Dry-Boost Guard: запрещаем буст ниже waterSeek + 12%, кроме критического побега < 160px.
    const dryThreshold = (cfg.waterSeek || 45) + 12;
    const criticalFlee = Boolean(foe && plan.urgent && foe.dist < 160);
    const waterAllowsBoost = criticalFlee ? w.resource > 10 : w.resource >= dryThreshold;
    const boostFree = cfg.useBoost && p.boostReady && waterAllowsBoost && !w.state.evolution?.pending && now - mem.boostAt >= t.boostCooldown + 150;
    let boost = false;
    if (foe && plan.urgent) {
      const last = foe.dist < 110 || foe.etaMs < 700;
      const away = Math.cos(angleDiff(heading, Math.atan2(p.y - foe.y, p.x - foe.x))) > 0.1;
      const toRefuge = plan.goal?.kind === 'refuge';
      boost = (away || toRefuge) && (last || foe.etaMs < 1100 || foe.dist < 170) && w.resource > (last ? 10 : dryThreshold);
    } else if (plan.prey && plan.strike) {
      const aligned = Math.abs(angleDiff(heading, Math.atan2(plan.goal.y - p.y, plan.goal.x - p.x))) < 0.35;
      boost = aligned && plan.preyDist > 25 && plan.preyDist < 180 && w.resource >= dryThreshold;
    } else if (plan.mode === 'FARM' && plan.goal && !foe && w.resource >= Math.max(72, dryThreshold + 15)) {
      const gd = dist(p, plan.goal);
      const aligned = Math.abs(angleDiff(heading, Math.atan2(plan.goal.y - p.y, plan.goal.x - p.x))) < 0.35;
      const richTarget = (mem.lockedTarget?.clusterXp || 0) >= 2500 || now < mem.aloeBuffUntil;
      boost = aligned && gd > 200 && gd < 950 && richTarget;
    }
    // Рывок от внезапного укуса разрешён и при низкой воде: иначе второй укус добьёт.
    const sprint = plan.sprint && cfg.useBoost && p.boostReady && w.resource > 10 && now - mem.boostAt >= t.boostCooldown + 150;
    if ((boost && boostFree) || sprint) {
      mem.boostAt = now;
      out.push({ type: 'boost', durationMs: 60 });
    }

    // Hg() в клиенте: нырять можно до 17 тира, в океане с водой или в вулкане с лавой.
    const biome = w.state.biome;
    const canDive = cfg.useDive && p.diveReady && !p.diving && p.tier < 17 && p.oxygen > 45
      && ((p.resourceType === 'water' && biome === 'ocean') || (p.resourceType === 'lava' && biome === 'volcano'));
    if (canDive && foe && plan.urgent && foe.dist < 200 && w.resource > cfg.waterCritical && now - mem.diveAt > 3200) {
      mem.diveAt = now;
      out.push({ type: 'dive', durationMs: 1400 });
    }

    // Авто-полив еды клавишей S (только при достаточном запасе воды и ровном прицеле).
    if (plan.spit && w.resource > (cfg.waterSeek || 45) + 18 && now - mem.spitAt >= 450) {
      const sp = plan.spit;
      const toSpit = Math.atan2(sp.e.y - p.y, sp.e.x - p.x);
      if (Math.abs(angleDiff(heading, toSpit)) < 0.38 && sp.d >= sp.minD - 12 && sp.d <= sp.maxD + 20) {
        mem.spitAt = now;
        out.push({ type: 'ability', kind: 'drop', durationMs: 65 });
      }
    }

    // Умные способности W по 4 архетипам: escape, defensive, farm, projectile (с упреждением).
    if (p.abilityReady && p.tier > 1 && now - mem.abilityAt > 700) {
      const escape = foe && plan.urgent && foe.dist < 240 && (ESCAPE_ABILITIES.has(p.species) || (FLYERS.has(p.species) && !p.flying));
      const defensive = foe && foe.dist < 180 && DEFENSIVE_ABILITIES.has(p.species) && !plan.hold;
      const farmDash = FARM_ABILITIES.has(p.species) && plan.mode === 'MIGRATE_POI' && plan.goal
        && dist(p, plan.goal) > 450 && w.resource >= dryThreshold + 12;
      const farmDig = (p.species === 'deer' || p.species === 'reindeer')
        && plan.mode === 'FARM' && (!foe || foe.dist > 320) && w.resource >= dryThreshold && !isPointInWater(w, p.x, p.y, 10);
      const farmAoe = (p.species === 'elephant' || p.species === 'blue_whale' || p.species === 'yeti' || p.species === 'mammoth')
        && ((plan.prey && plan.preyDist < 185) || (plan.mode === 'FARM' && (mem.lockedTarget?.clusterXp || 0) >= 1200 && dist(p, mem.lockedTarget) < 145));
      let projStrike = false;
      if (cfg.combatAutoAbility && plan.strike && plan.prey && PROJECTILE_ABILITIES.has(p.species) && plan.preyDist <= cfg.combatAbilityRange) {
        const leadT = clamp(plan.preyDist / PROJ_SPEED, 0, 0.75);
        const lx = plan.prey.x + (plan.prey.vx || 0) * leadT;
        const ly = plan.prey.y + (plan.prey.vy || 0) * leadT;
        const aimAng = Math.atan2(ly - p.y, lx - p.x);
        projStrike = Math.abs(angleDiff(heading, aimAng)) < 0.45;
      }
      const aligned = plan.prey && Math.abs(angleDiff(heading, Math.atan2(plan.prey.y - p.y, plan.prey.x - p.x))) < 0.5;
      const strike = cfg.combatAutoAbility && plan.strike && aligned && plan.preyDist <= cfg.combatAbilityRange;
      if (escape || defensive || farmDash || farmDig || farmAoe || projStrike || strike) {
        mem.abilityAt = now;
        out.push({ type: 'ability', kind: 'primary', durationMs: t.toggle ? 60 : clamp(t.duration, 90, 1500) });
      }
    }
    return out;
  }

  // Самая ценная съедобная еда вокруг, без оглядки на расстояние.
  function topFoods(w) {
    return (w.state.entities || [])
      .filter((e) => e.kind === 'food' && e.xpValue >= 28 && dist(w.p, e) <= w.cfg.farmRadius && hostilityAt(w, e.x, e.y) < 1)
      .sort((a, b) => b.xpValue - a.xpValue || dist(w.p, a) - dist(w.p, b))
      .slice(0, 3);
  }

  function analyze(state, cfg, now = Date.now()) {
    const view = { threats: [], topThreat: null, plan: null, foods: [], rare: null, text: 'нет связи', obsCount: 0, biome: '' };
    if (!state?.connected) return { view, w: null };
    if (!state.alive) return { view: { ...view, text: 'не в игре' }, w: null };
    if (state.ready === false || state.stale) return { view: { ...view, text: 'жду данные' }, w: null };
    const w = buildWorld(state, cfg, now);
    view.threats = collectThreats(w);
    view.topThreat = view.threats[0] || null;
    if (cfg.drawTopFood) view.foods = topFoods(w);
    view.rare = (state.evolution?.choices || []).find((c) => c.rare) || null;
    view.obsCount = w.forbiddenZones.length;
    view.biome = biomeAt(w, w.p.x, w.p.y);
    view.text = 'Только обзор';
    return { view, w };
  }

  // ------------------------------------------------------------------ Эволюция (targetBiome + редкие)
  function pickEvolutionChoice(choices, cfg, currentBiome) {
    if (!choices.length) return null;
    const home = currentBiome || 'land';
    const sameBiome = (c) => c.biome === home || (home === 'land' && c.biome === 'volcano') || (home === 'volcano' && c.biome === 'land');
    const inBiome = (list) => list.find(sameBiome) || null;
    if (cfg.autoEvolveRare) {
      const rare = choices.filter((c) => c.rare || (c.subspecies || 0) > 0).sort((a, b) => a.chance - b.chance);
      const sameB = inBiome(rare);
      if (sameB) return sameB;
    }
    const pathList = cfg.evolutionPath === 'adaptive'
      ? (GD.ADAPTIVE_TACTICS?.chains?.[home] || GD.EVOLUTION_PATHS?.[home === 'desert' ? 'desert_safe' : home === 'arctic' ? 'arctic_safe' : home === 'ocean' ? 'ocean_safe' : 'land_classic'] || [])
      : (GD.EVOLUTION_PATHS?.[home === 'desert' ? 'desert_safe' : home === 'arctic' ? 'arctic_safe' : home === 'ocean' ? 'ocean_safe' : 'land_classic'] || []);
    for (const slug of pathList) {
      const hit = choices.find((c) => {
        const cs = String(c.species || '').toLowerCase().replaceAll(' ', '_');
        const cn = String(c.name || '').toLowerCase().replaceAll(' ', '_');
        return (cs === slug || cn === slug) && sameBiome(c);
      });
      if (hit) return hit;
    }
    return inBiome(choices) || null;
  }

  // 2-шаговый автомат Авто-респауна (DEAD_SUMMARY -> LOBBY_START -> ALIVE), независимый от Auto-Pause.
  const respawnCtrl = {
    state: 'IDLE', // IDLE | DEAD_SUMMARY | LOBBY_START | CAPTCHA_WAIT | ALIVE
    diedAt: 0,
    lastStepAt: 0,
    tries: 0,
    statusText: ''
  };

  function runRespawn(state, cfg, now, emit) {
    if (!cfg.autoRespawn || cfg.masterEnabled === false) {
      respawnCtrl.state = 'IDLE';
      respawnCtrl.tries = 0;
      respawnCtrl.statusText = '';
      return '';
    }
    if (state.alive) {
      if (respawnCtrl.state !== 'ALIVE' && respawnCtrl.state !== 'IDLE') {
        mem.respawnSettleUntil = now + 500;
      }
      respawnCtrl.state = 'ALIVE';
      respawnCtrl.diedAt = 0;
      respawnCtrl.tries = 0;
      respawnCtrl.statusText = '';
      return '';
    }
    if (state.respawn?.captcha) {
      respawnCtrl.state = 'CAPTCHA_WAIT';
      respawnCtrl.statusText = 'Респаун: ждёт капчу';
      return respawnCtrl.statusText;
    }
    const uiStage = state.respawn?.stage || ''; // optional hint from HUD DOM: 'summary' | 'lobby'
    if (respawnCtrl.state === 'IDLE' || respawnCtrl.state === 'ALIVE' || respawnCtrl.state === 'CAPTCHA_WAIT') {
      respawnCtrl.state = uiStage === 'lobby' ? 'LOBBY_START' : 'DEAD_SUMMARY';
      respawnCtrl.diedAt = now;
      respawnCtrl.lastStepAt = 0;
      respawnCtrl.tries = 0;
    }
    if (uiStage === 'lobby') respawnCtrl.state = 'LOBBY_START';
    else if (uiStage === 'summary' && respawnCtrl.state !== 'DEAD_SUMMARY') {
      respawnCtrl.state = 'DEAD_SUMMARY';
      respawnCtrl.lastStepAt = 0;
    }

    const preferBiome = cfg.targetBiome && cfg.targetBiome !== 'auto'
      ? cfg.targetBiome
      : (cfg.autoRespawnBiome || 'auto');

    if (respawnCtrl.state === 'DEAD_SUMMARY') {
      respawnCtrl.statusText = 'Респаун: жму Дальше...';
      const waitMs = Math.max(950, Math.min(1800, cfg.autoRespawnDelay || 1100));
      if (now - respawnCtrl.diedAt >= waitMs && now - respawnCtrl.lastStepAt >= 1200) {
        respawnCtrl.lastStepAt = now;
        respawnCtrl.tries++;
        emit({ type: 'respawn', step: 'continue', source: 'autoRespawn', nick: cfg.autoRespawnNick || cfg.nick || '', preferBiome });
        if (respawnCtrl.tries >= 2) {
          respawnCtrl.state = 'LOBBY_START';
          respawnCtrl.tries = 0;
        }
      }
      return respawnCtrl.statusText;
    }

    // LOBBY_START
    respawnCtrl.statusText = 'Респаун: жму Старт...';
    if (respawnCtrl.tries < 10 && now - respawnCtrl.lastStepAt >= 2500) {
      respawnCtrl.lastStepAt = now;
      respawnCtrl.tries++;
      emit({ type: 'respawn', step: 'start', source: 'autoRespawn', nick: cfg.autoRespawnNick || cfg.nick || '', preferBiome });
    }
    return respawnCtrl.statusText;
  }

  const life = {
    diedAt: null, respawnAt: -Infinity,
    evolveKey: '', evolveSeenAt: 0, evolveAt: -Infinity, evolveTries: 0,
    chatAt: -Infinity, chatIndex: 0, prevAlive: null, prevTier: null, chatThreatId: '', chatThreatAt: -Infinity, seenChatTs: 0
  };

  function nextChatText(cfg) {
    const list = String(cfg.autoChatMessages || '').split(/[|;\n]/).map((s) => s.trim()).filter(Boolean);
    if (!list.length) return '';
    if (cfg.autoChatOrder === 'random') return list[Math.floor(Math.random() * list.length)];
    return list[life.chatIndex++ % list.length];
  }

  function runLife(state, cfg, view, now, emit) {
    const p = state.player;
    if (cfg.autoEvolve && state.alive && state.evolution?.pending) {
      const choices = state.evolution.choices || [];
      const key = `${p.tier}:${choices.map((c) => c.id).join(',')}`;
      if (life.evolveKey !== key) {
        life.evolveKey = key;
        life.evolveSeenAt = now;
        life.evolveTries = 0;
      }
      if (now - life.evolveSeenAt >= cfg.autoEvolveDelay && now - life.evolveAt >= EVOLVE_RETRY_MS) {
        const curBiome = MAPS ? MAPS.biomeAt(cfg.mapPreset || 'moscow', p.x, p.y, state.world?.width, state.world?.height) : (state.biome || '');
        const chosen = pickEvolutionChoice(choices, cfg, curBiome);
        if (chosen) {
          life.evolveAt = now;
          // Клавиша не сработала (например, переназначена): следующая попытка кликом.
          emit({ type: 'evolve', source: 'autoEvolve', choiceIndex: chosen.index, name: chosen.name, useClick: life.evolveTries++ % 2 === 1 });
        }
      }
    } else life.evolveKey = '';

    if (cfg.autoChat) {
      let send = false;
      const trigger = cfg.autoChatTrigger;
      if (trigger === 'periodic') send = state.alive && now - life.chatAt >= cfg.autoChatInterval * 1000;
      else if (trigger === 'on_spawn') send = life.prevAlive === false && state.alive;
      else if (trigger === 'on_evolve') send = life.prevTier !== null && p.tier > life.prevTier;
      else if (trigger === 'on_threat') {
        const t = view.topThreat;
        if (t && (t.level === 'high' || t.level === 'critical') && (t.id !== life.chatThreatId || now - life.chatThreatAt >= 12000)) {
          life.chatThreatId = t.id;
          life.chatThreatAt = now;
          send = true;
        }
      } else if (trigger === 'reply') {
        const tokens = String(cfg.autoChatReplyMatch || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
        for (const msg of state.chat?.recent || []) {
          if (msg.self || msg.ts <= life.seenChatTs) continue;
          life.seenChatTs = msg.ts;
          if (!tokens.length || tokens.some((tk) => msg.text.toLowerCase().includes(tk))) send = true;
        }
      }
      if (send && now - life.chatAt >= Math.max(CHAT_MIN_MS, state.chat?.cooldownMs || 0)) {
        const chatEl = typeof document !== 'undefined' ? document.getElementById('chatInput') : null;
        const chatOpen = Boolean(chatEl && (chatEl.offsetParent !== null || chatEl.getClientRects().length > 0));
        if (chatOpen) send = false;
      }
      if (send && now - life.chatAt >= Math.max(CHAT_MIN_MS, state.chat?.cooldownMs || 0)) {
        const text = nextChatText(cfg);
        if (text) {
          life.chatAt = now;
          emit({ type: 'chat', source: `autoChat:${trigger}`, text, chatOpen: false });
        }
      }
    }
    life.prevAlive = state.alive;
    life.prevTier = p.tier;
  }

  // ------------------------------------------------------------------ Такт
  function showArenaResult(view, sRes) {
    const iStats = globalThis.MopeInputStats;
    const rate = iStats?.steerPerSec || 0;
    const leadStr = `${Math.round(sRes.leadMs || 0)}ms`;
    const phaseLbl = sRes.phase === 'free' ? 'АТАКА' : sRes.phase === 'guard' ? 'ЩИТ' : 'ОТКР';
    const thrStr = (Number.isFinite(sRes.throttle) ? sRes.throttle : 1).toFixed(2);
    solverCtrl.statusText = iStats?.lastError
      ? `BOT OFF: нет CDP (${iStats.lastError})`
      : `BOT ON · ${solverCtrl.mode} · ${phaseLbl} · ${(sRes.elapsedMs || 0).toFixed(1)}ms · lead ${leadStr} · thr ${thrStr} · steer ${rate}/s${sRes.boost ? ' · BOOST' : ''}`;
    view.solveMs = sRes.elapsedMs || 0;
    view.lastLeadMs = sRes.leadMs || 0;
    view.arenaSolver = sRes;
    view.plan = {
      mode: '1V1_SOLVER',
      detail: `${sRes.actionId} · ${view.solveMs.toFixed(1)}мс${sRes.fallback ? ' [FB]' : ''}`,
      goal: null, hold: false, urgent: true, steer: true
    };
    view.text = `1v1: ${sRes.actionId} (${view.solveMs.toFixed(1)}мс)`;
    return view;
  }

  // Урон от жажды, огня и чужого климата: виновника среди соседей нет.
  function isEnvironmentalDamage(w, hpLost) {
    if (hpLost >= 8) return false;
    const st = w.p.status || {};
    if (w.resource <= 1 || (Number.isFinite(w.p.oxygen) && w.p.oxygen <= 0)) return true;
    return Boolean(st.burning || st.shivering || st.sweating) || hostilityAt(w, w.p.x, w.p.y) >= 1;
  }

  function runAfkMode(w, threats, now) {
    const { p } = w;
    const st = mem.afk || (mem.afk = { phase: 'SEEK', holeId: '', nextJitter: 0, jitterAng: 0 });
    const water = w.resource;
    const predClose = (threats || []).some((t) => t.dist < 80 && (t.tier || 0) > (p.tier || 1));
    if (water < 28 && st.phase !== 'REFILL') st.phase = 'REFILL';
    if (st.phase === 'REFILL' && water >= 90) st.phase = 'RETURN';
    if (p.holeId && water >= 28 && st.phase !== 'REFILL') st.phase = 'IN';
    if (st.phase === 'IN' && p.holeId) {
      const hole = (w.holes || []).find((h) => String(h.id) === String(p.holeId)) || { x: p.x, y: p.y, id: p.holeId };
      st.holeId = String(hole.id || p.holeId);
      if (!st.nextJitter || now > st.nextJitter + 140) {
        st.nextJitter = now + 6000 + ((now / 17) >>> 0) % 4000;
        st.jitterAng = ((now / 13) % 628) / 100;
      }
      const jitter = now >= st.nextJitter - 120 && now < st.nextJitter + 20;
      const ang = jitter
        ? st.jitterAng
        : Math.atan2(hole.y - p.y, hole.x - p.x);
      return { text: 'АФК: в норе', hold: false, noSmooth: true, angle: ang, goal: hole, throttle: jitter ? 0.12 : 0.01 };
    }
    if (st.phase === 'REFILL') {
      let best = null;
      let bestD = Infinity;
      const sources = w.sources || [];
      if (sources.length) {
        for (const s of sources) {
          if (predClose) break;
          const d = dist(p, s);
          if (d < bestD) { best = s; bestD = d; }
        }
      } else if (MAPS) {
        for (const poi of MAPS.getPois(w.mapId, w.width, w.height, mem.refinedPois) || []) {
          if (poi.type !== 'lake' && poi.type !== 'oasis' && poi.group !== 'lakes' && poi.group !== 'arctic_spots') continue;
          const d = dist(p, poi);
          if (d < bestD) { best = poi; bestD = d; }
        }
        for (const r of MAPS.getMap(w.mapId).rivers || []) {
          const xLo = Math.min(r.x1, r.x2) * w.width;
          const xHi = Math.max(r.x1, r.x2) * w.width;
          const spot = {
            id: r.id,
            x: xHi > xLo ? Math.max(xLo, Math.min(p.x, xHi)) : ((r.x1 + r.x2) / 2) * w.width,
            y: ((r.y1 + r.y2) / 2) * w.height
          };
          const d = dist(p, spot);
          if (d < bestD) { best = spot; bestD = d; }
        }
      }
      if (!best && sources.length) best = (w.water || w.lakes || [])[0] || null;
      const goal = best || { x: p.x, y: p.y, id: 'water' };
      return { text: 'АФК: пополнить воду', hold: false, angle: Math.atan2(goal.y - p.y, goal.x - p.x), goal, throttle: 1 };
    }
    let hole = (w.holes || []).find((h) => st.holeId && String(h.id) === st.holeId) || null;
    if (!hole) {
      let bestD = Infinity;
      for (const h of w.holes || []) {
        const nearPred = (threats || []).some((t) => Math.hypot(t.x - h.x, t.y - h.y) < 220 && (t.tier || 0) >= (p.tier || 1));
        if (nearPred) continue;
        const d = dist(p, h);
        if (d < bestD) { hole = h; bestD = d; }
      }
    }
    if (hole) st.holeId = String(hole.id || '');
    const goal = hole || { x: p.x + 80, y: p.y, id: 'seek' };
    return { text: hole ? 'АФК: ищу нору' : 'АФК: норы не видно', hold: false, angle: Math.atan2(goal.y - p.y, goal.x - p.x), goal, throttle: 1 };
  }

  // pausedReason: причина паузы ('' если активно).
  function tick(state, cfg, now, emit, paused = false, meta = null) {
    const dispatchLatencyMs = meta?.dispatchLatencyMs ?? globalThis.MopeInputStats?.dispatchLatencyMs ?? 0;
    const sides = resolveArenaSides(state);
    const inArena = Boolean(state?.alive && sides);
    const worldPvpFast = !inArena && Boolean(
      state?.alive && WC && cfg.enabled !== false && cfg.masterEnabled !== false && !cfg.mousePriority
      && (cfg.botMode === '1v1' || cfg.botMode === 'pvp' || manualLockId || cfg.worldMoonwalkRetreat
        || (cfg.worldTrick && cfg.worldTrick !== 'off')
        || (cfg.selfDefensePvp !== false && mem.lastDamagedBy && now - mem.lastDamagedAt <= WC.SELF_DEFENSE_WINDOW_MS))
    );
    const minInterval = (inArena || worldPvpFast) ? 16 : TICK_MS;
    if (lastView && now - lastTickAt < minInterval) {
      lastView.dispatchLatencyMs = dispatchLatencyMs;
      return lastView;
    }
    lastTickAt = now;
    const { view, w } = analyze(state, cfg, now);
    view.dispatchLatencyMs = dispatchLatencyMs;
    view.solveMs = solverCtrl.lastSolveMs;
    view.solverMode = solverCtrl.mode;
    view.lastLeadMs = solverCtrl.lastLeadMs;
    lastView = view;

    // Авто-перехват в официальной 1v1-арене при F8 ON и «Бот дерётся сам» в ЛЮБОМ режиме кроме OFF (включая RADAR/FARM/PVP).
    const arenaTakeover = Boolean(inArena && cfg.enabled !== false && cfg.masterEnabled !== false && cfg.botMode !== 'off' && cfg.arenaSolverEnabled !== false);
    const auto = arenaTakeover || (Boolean(cfg.enabled) && cfg.masterEnabled !== false && cfg.botMode !== 'radar' && cfg.botMode !== 'off');
    const key = `${auto && Boolean(w)}:${cfg.botMode}:${w?.p.id}:${inArena ? 'arena' : 'world'}`;
    if (key !== memKey) {
      memKey = key;
      mem = freshMemory();
    }
    if (cfg.masterEnabled === false) {
      solverCtrl.statusText = 'BOT OFF: выключено (F8)';
      view.text = 'Выключено';
      return view;
    }
    if (cfg.botMode === 'off') {
      solverCtrl.statusText = 'BOT OFF: режим OFF';
      view.text = 'Стоп';
      return view;
    }
    if (inArena && cfg.arenaSolverEnabled === false) {
      solverCtrl.statusText = 'BOT OFF: выкл «Бот дерётся сам»';
    }
    if (!auto || !state?.connected) return view;

    // 2-шаговый Авто-респаун НЕ зависит от Auto-Pause экрана смерти!
    const respawnStatus = runRespawn(state, cfg, now, emit);
    if (respawnStatus && !state.alive) {
      view.text = respawnStatus;
      view.respawnState = respawnCtrl.state;
      return view;
    }

    // Абсолютный приоритет мыши: пока включён — бот не рулит и не жмёт кнопки ни в одном режиме (включая 1v1 арену).
    const pauseReason = String(meta?.pauseReason || '');
    const mouseAbs = Boolean(cfg.mousePriority);
    const arenaBlocked = inArena && pauseReason === 'нет фокуса';
    if (mouseAbs || (paused && (!arenaTakeover || arenaBlocked))) {
      if (inArena) solverCtrl.statusText = mouseAbs ? 'BOT OFF: приоритет мыши' : `BOT OFF: пауза (${pauseReason || 'фокус'})`;
      view.text = mouseAbs ? 'приоритет мыши' : (pauseReason ? `пауза: ${pauseReason}` : 'пауза: ввод пользователя');
      mem.track.length = 0;
      return view;
    }
    runLife(state, cfg, view, now, emit);
    if (!w && !arenaTakeover) return view;

    if (now < mem.respawnSettleUntil) {
      mem.prevHp = w ? w.p.hp : NaN;
      view.text = 'Старт...';
      return view;
    }

    // Арена идёт до любых обращений к w: при устаревшем или неполном снимке мира w === null, а бой продолжается.
    if (arenaTakeover) {
      mem.prevHp = NaN;
      const sRes = runArenaSolver(state, cfg, now, emit, dispatchLatencyMs, Boolean(meta?.typing));
      if (sRes) return showArenaResult(view, sRes);
      solverCtrl.statusText = `BOT ERR: ${solverCtrl.lastError || 'solver returned null'}`;
      if (!w) return view;
    }

    // Рефлекс боли (Pain Reflex): hpDelta < -1 рядом с кактусом / мухоловкой / ульем / лавой / препятствием.
    const hpLost = Number.isFinite(mem.prevHp) ? mem.prevHp - w.p.hp : 0;
    if (hpLost > 1) {
      let cul = null;
      let bestGap = Infinity;
      const scanObjs = [...(state.entities || []), ...(state.terrain || [])];
      for (const o of scanObjs) {
        if (!o || o.id === w.p.id || !Number.isFinite(o.x) || !Number.isFinite(o.y)) continue;
        const sp = String(o.species || o.type || '').toLowerCase();
        const isDanger = sp === 'cactus' || sp === 'cactus_small' || sp === 'flytrap_head' || sp === 'flytrap'
          || sp === 'beehive' || sp === 'lava_pool' || o.hazard === true || (o.type === 'puddle' && o.species === GD.LAVA_PUDDLE);
        if (!isDanger && o.kind !== 'hazard_food') continue;
        const r = o.radius || 22;
        const gap = Math.hypot(o.x - w.p.x, o.y - w.p.y) - w.p.radius - r;
        if (gap <= 55 && gap < bestGap) { bestGap = gap; cul = o; }
      }
      if (cul && cfg.botMode !== '1v1') {
        mem.lockedTarget = null;
        mem.recoilUntil = now + 450;
        mem.recoilAngle = Math.atan2(w.p.y - cul.y, w.p.x - cul.x);
        mem.recoilLabel = pretty(String(cul.species || cul.type || 'боль'));
        mem.recoilSprint = false;
        mem.hazardBlacklist.set(cul.id || `${Math.round(cul.x)}:${Math.round(cul.y)}`, {
          x: cul.x, y: cul.y, r: cul.radius || 24, until: now + 35000, label: mem.recoilLabel
        });
        if (SG) {
          w.forbiddenZones = SG.buildForbiddenZones({
            player: w.p, mob: w.mob, terrain: state.terrain || [], entities: state.entities || [],
            hazardBlacklist: mem.hazardBlacklist, now, lavaPuddleId: GD.LAVA_PUDDLE,
            allowCactus: false, allowBeehive: false, drinkRim: false
          });
        }
      } else if (!inArena && cfg.botMode !== '1v1' && !isEnvironmentalDamage(w, hpLost)) {
        const foe = (state.entities || [])
          .filter((e) => (e.kind === 'player' || e.kind === 'predator' || e.kind === 'prey') && dist(w.p, e) - w.p.radius - (e.radius || 20) < 380)
          .sort((a, b) => dist(w.p, a) - dist(w.p, b))[0];
        if (foe && foe.id) {
          mem.lastDamagedBy = String(foe.id);
          mem.lastDamagedAt = now;
        }
        if (hpLost >= 8 && !(cfg.selfDefensePvp !== false && WC && foe) && !view.threats.some((t) => t.dist < w.evade)) {
          // Укус от того, кого не было в списке угроз: рывком уходим от ближайшего не съедобного животного,
          // а если не видно никого — просто вперёд, с места укуса.
          const fleeFoe = (state.entities || [])
            .filter((e) => (e.kind === 'player' || e.kind === 'predator') && dist(w.p, e) - w.p.radius - (e.radius || 20) < 220)
            .sort((a, b) => dist(w.p, a) - dist(w.p, b))[0];
          mem.recoilUntil = now + 1400;
          mem.recoilAngle = fleeFoe ? Math.atan2(w.p.y - fleeFoe.y, w.p.x - fleeFoe.x) : (mem.heading ?? w.p.angle ?? 0);
          mem.recoilLabel = fleeFoe ? pretty(fleeFoe.species) : 'укус из ниоткуда';
          mem.recoilSprint = true;
        }
      }
    }
    mem.prevHp = w.p.hp;

    // Трюки в открытом мире (показуха на 60 Гц без буста/абилок).
    if (!inArena && cfg.botMode === 'afk' && w) {
      const afk = runAfkMode(w, view.threats, now);
      view.plan = { mode: 'AFK', detail: afk.text, goal: afk.goal, hold: afk.hold, urgent: false, steer: true };
      view.text = afk.text;
      if (afk.hold) emit({ type: 'steer', source: 'AFK', hold: true, targetX: afk.goal.x, targetY: afk.goal.y });
      else emit({ type: 'steer', source: 'AFK', angle: Number(afk.angle.toFixed(4)), throttle: afk.throttle, urgent: false, force: true, noSmooth: afk.noSmooth === true });
      return view;
    }

    if (!inArena && cfg.botMode !== '1v1' && cfg.botMode !== 'afk' && cfg.worldTrick && cfg.worldTrick !== 'off' && cfg.botMode !== 'radar' && cfg.botMode !== 'off') {
      const p = w.p;
      const friendsSet = new Set(String(cfg.friendsList || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean));
      const picked = WC?.acquireTarget ? WC.acquireTarget({
        player: p, entities: state.entities || [], cfg, now,
        manualLockId, lastDamagedBy: mem.lastDamagedBy, lastDamagedAt: mem.lastDamagedAt,
        selfDefenseOnly: false, friends: friendsSet, botMode: '1v1'
      }) : null;
      const target = picked?.ent || null;
      const baseAng = target ? Math.atan2(target.y - p.y, target.x - p.x) : (p.angle || 0);
      const normA = (a) => Math.atan2(Math.sin(a), Math.cos(a));
      let angle = baseAng;
      let throttle = 0.25;
      let label = 'Трюк';
      if (cfg.worldTrick === 'moonwalk') {
        angle = normA(baseAng + Math.sin(now / 115) * 0.28);
        throttle = 0.14;
        label = 'Трюк: Идеальный мунволк';
      } else if (cfg.worldTrick === 'spin') {
        angle = normA((p.angle || 0) + 2.85);
        throttle = 0.30;
        label = 'Трюк: Быстрый спин';
      } else if (cfg.worldTrick === 'feint') {
        const side = Math.floor(now / 190) % 2 === 0 ? 1 : -1;
        angle = normA(baseAng + side * 1.92);
        throttle = 0.45;
        label = 'Трюк: Резкий финт';
      } else if (cfg.worldTrick === 'zigzag') {
        angle = normA(baseAng + Math.sin(now / 150) * 0.95);
        throttle = 0.85;
        label = 'Трюк: Зигзаг';
        const nearEdge = p.x < 160 || p.y < 160 || p.x > w.width - 160 || p.y > w.height - 160;
        if (SG && nearEdge) {
          const guard = SG.chooseSafeSteerAngle(angle, {
            player: p, mob: w.mob, worldW: w.width, worldH: w.height,
            worldMargin: SG.WORLD_MARGIN, biomeMargin: Math.min(w.biomeMargin || 100, SG.BIOME_MARGIN),
            biomeRects: w.biomeRects, allowedBiomes: w.allowedBiomes, zones: w.forbiddenZones,
            maps: MAPS, mapId: w.mapId, goalDist: 160, sideBias: mem.guardBias,
            prevHeading: mem.heading, urgent: true, returning: false
          });
          if (Number.isFinite(guard?.angle)) angle = guard.angle;
        }
      }
      view.plan = { mode: 'WORLD_TRICK', detail: label, goal: target ? { x: target.x, y: target.y, id: target.id, kind: 'prey' } : null, hold: false, urgent: true, steer: true };
      view.text = label;
      emit({
        type: 'steer', source: 'WORLD_TRICK',
        angle: Number(angle.toFixed(4)),
        targetAngle: Number(angle.toFixed(4)),
        selfAngle: Number((p.angle || 0).toFixed(4)),
        throttle: Number(throttle.toFixed(2)),
        urgent: true, force: true
      });
      return view;
    }

    // Open-World PvP / 1v1: режимы PVP и 1v1, самооборона (5 сек после урона) или ручной захват по R.
    if (!inArena && WC && cfg.botMode !== 'off' && (cfg.botMode !== 'radar' || manualLockId)) {
      const typingNow = Boolean(meta?.typing);
      const selfDefActive = cfg.selfDefensePvp !== false && mem.lastDamagedBy && (now - mem.lastDamagedAt <= WC.SELF_DEFENSE_WINDOW_MS);
      const wantWorldPvp = cfg.botMode === 'pvp' || cfg.botMode === '1v1' || selfDefActive || Boolean(manualLockId) || Boolean(cfg.worldMoonwalkRetreat);
      if (wantWorldPvp) {
        const friendsSet = new Set(String(cfg.friendsList || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean));
        const canDive = Boolean(w.p.diveReady && (w.mob?.waterFast || w.biome === 'ocean' || w.biome === 'volcano'));
        const evolving = Boolean(state.evolution?.pending) || now - life.evolveAt < 800;
        const eng = loadEngineCfg();
        const presetWeights = globalThis.MopeHud?.getPresetWeights
          ? { ...globalThis.MopeHud.getPresetWeights(cfg.arenaStyle), ...eng?.weights }
          : undefined;
        const canBoostNow = !typingNow && !evolving && cfg.useBoost !== false && now - mem.boostAt >= 1500;
        const wcRes = WC.decide({
          player: w.p,
          entities: state.entities || [],
          terrain: state.terrain || [],
          threats: view.threats,
          cfg,
          botMode: (manualLockId && cfg.botMode === 'radar') ? '1v1' : cfg.botMode,
          now,
          manualLockId,
          lastDamagedBy: mem.lastDamagedBy,
          lastDamagedAt: mem.lastDamagedAt,
          selfDefenseOnly: cfg.botMode === 'farm' && !manualLockId && !cfg.worldMoonwalkRetreat,
          friends: friendsSet,
          biome: w.biome,
          canDive,
          typing: typingNow,
          canBoost: canBoostNow,
          deferCommand: true,
          weights: presetWeights,
          physics: eng?.physics,
          solver: globalThis.MopeArenaSolver,
          predictor: globalThis.MopeArenaPredictor,
          physLib: globalThis.MopeArenaPhysics,
          humanEye: mem.humanEye || (mem.humanEye = globalThis.MopeArenaSolver?.createHumanEye?.() || null),
          duelState: mem.worldDuel,
          rttMs: state.rttMs || 60,
          dispatchMs: dispatchLatencyMs || 8
        });
        if (wcRes.active) {
          let finalAngle = wcRes.angle;
          let finalThr = wcRes.throttle ?? 1;
          let allowBoost = true;
          const godWorld = cfg.botMode === '1v1' || Boolean(manualLockId);
          if (!godWorld && wcRes.target && globalThis.MopeArenaSolver?.humanHand) {
            const hand = globalThis.MopeArenaSolver.humanHand(mem.worldHand || (mem.worldHand = {}), {
              myAng: w.p.angle || 0,
              oppAng: wcRes.target.angle || 0,
              toOpp: Math.atan2(wcRes.target.y - w.p.y, wcRes.target.x - w.p.x),
              dist: dist(w.p, wcRes.target),
              bite: (w.p.radius || 30) + 36,
              solverAngle: finalAngle,
              solverThr: finalThr,
              solverBoost: Boolean(wcRes.boost),
              power: cfg.powerMode === 'rage' ? 'rage' : 'legit',
              hp: w.p.hp,
              macro: wcRes.macroPhase || ''
            }, now);
            finalAngle = hand.angle;
            finalThr = hand.throttle;
            allowBoost = hand.allowBoost !== false;
          }
          const isDuel = wcRes.reason === 'duel_solver';
          const nearEdge = w.p.x < 180 || w.p.y < 180 || w.p.x > w.width - 180 || w.p.y > w.height - 180;
          const nearHazard = Boolean(w.forbiddenZones?.length && w.forbiddenZones.some((z) => dist(w.p, z) < (z.r || 40) + w.p.radius + 60));
          // В ближней 1v1-дуэли не искажаем углы ±2.95 rad, если мы не у края карты или опасной зоны.
          if (SG && (!isDuel || nearEdge || nearHazard)) {
            const fleeing = wcRes.reason === 'anti_3rd_party' || wcRes.reason === 'disengage' || wcRes.reason === 'moonwalk_retreat_step';
            const targetD = dist(w.p, wcRes.target);
            const maxProbe = fleeing ? 260 : (isDuel || wcRes.reason === 'tail_guard' || wcRes.reason === 'moonwalk_retreat') ? w.p.radius + 26 : clamp(targetD, w.p.radius + 30, 260);
            const guard = SG.chooseSafeSteerAngle(finalAngle, {
              player: w.p,
              mob: w.mob,
              worldW: w.width,
              worldH: w.height,
              worldMargin: SG.WORLD_MARGIN,
              biomeMargin: Math.min(w.biomeMargin || 100, SG.BIOME_MARGIN),
              biomeRects: w.biomeRects,
              allowedBiomes: w.allowedBiomes,
              zones: w.forbiddenZones,
              maps: MAPS,
              mapId: w.mapId,
              goalDist: fleeing ? Infinity : targetD,
              maxProbe,
              sideBias: mem.guardBias,
              prevHeading: mem.heading,
              urgent: true,
              returning: false
            });
            if (Number.isFinite(guard?.angle)) finalAngle = guard.angle;
            if (Number.isFinite(guard?.sideBias)) mem.guardBias = guard.sideBias;
          }
          view.worldCombat = { ...wcRes, angle: finalAngle };
          view.plan = {
            mode: 'WORLD_PVP',
            detail: wcRes.statusText,
            goal: { x: wcRes.target.x, y: wcRes.target.y, id: wcRes.target.id, kind: 'prey' },
            hold: false, urgent: true, steer: true
          };
          view.text = wcRes.statusText;
          const wpSelfAng = w.p.angle || 0;
          emit({
            type: 'steer', source: 'WORLD_PVP',
            angle: Number(finalAngle.toFixed(4)),
            targetAngle: Number(finalAngle.toFixed(4)),
            selfAngle: Number(wpSelfAng.toFixed(4)),
            throttle: Number(Math.max(0.12, Math.min(1, finalThr)).toFixed(2)),
            macroPhase: wcRes.macroPhase || 'ENGAGE',
            urgent: wcRes.urgent !== false,
            force: isDuel
          });
          if (!typingNow && wcRes.dive && cfg.useDive !== false && now - mem.diveAt >= 800) {
            mem.diveAt = now;
            emit({ type: 'dive', source: 'WORLD_PVP' });
          }
          if (!godWorld && !typingNow && wcRes.ability && now - mem.abilityAt >= 450) {
            mem.abilityAt = now;
            emit({ type: 'ability', source: 'WORLD_PVP', kind: 'primary' });
          }
          const rageFight = godWorld || cfg.powerMode === 'rage';
          const boostCd = rageFight ? 380 : (isDuel ? 1500 : 700);
          const didBoost = Boolean(!typingNow && wcRes.boost && !evolving && cfg.useBoost !== false && (rageFight || allowBoost) && now - mem.boostAt >= boostCd);
          if (didBoost) {
            mem.boostAt = now;
            if (isDuel) mem.worldDuel.lastBoostAt = now;
            emit({ type: 'boost', source: 'WORLD_PVP', durationMs: Math.max(120, Math.min(240, wcRes.boostDurationMs || 165)), force: true });
          }
          if (isDuel) {
            mem.worldDuel.tracker?.command?.(now, { angle: finalAngle, throttle: finalThr, boost: didBoost });
          }
          if (typeof document !== 'undefined' && typeof CustomEvent === 'function') {
            try {
              document.dispatchEvent(new CustomEvent('mope-hud:recorder-bot', {
                detail: JSON.stringify({
                  ang: Number(finalAngle.toFixed(3)),
                  thr: Number(finalThr.toFixed(2)),
                  bst: didBoost ? 1 : 0,
                  act: String(wcRes.actionId || wcRes.reason || ''),
                  ph: String(wcRes.phase || 'open'),
                  mp: String(wcRes.macroPhase || 'ENGAGE'),
                  dsp: Math.round(dispatchLatencyMs || 0),
                  rtt: Math.round(state.rttMs || 0)
                })
              }));
            } catch { /* ignore */ }
          }
          return view;
        }
        if (manualLockId && !(state.entities || []).some((e) => String(e.id) === String(manualLockId))) {
          manualLockId = '';
        }
      } else if (mem.worldDuel.targetId) {
        mem.worldDuel.targetId = '';
        mem.worldDuel.prevTurnLock = 0;
        mem.humanEye = null;
        mem.worldHand = null;
        mem.worldDuel.tracker?.reset?.('');
      }
    }

    const plan = decide(w, view.threats, now);
    view.plan = plan;
    view.switches = BR.noteFocus(mem.brain, plan.focus?.key || '', now);
    view.text = (plan.mode === 'RETURN_BIOME' || plan.mode === 'MIGRATE_POI' || plan.mode === 'EXPLORE' || plan.mode === 'FARM' || plan.mode === 'HUNT' || plan.mode === 'BEE_FARM' || plan.mode === 'RECOIL' || plan.mode === 'DUCK_FARM')
      ? plan.detail
      : [MODE_NAMES[plan.mode] || plan.mode, plan.detail].filter(Boolean).join(': ');
    const frozen = w.p.status?.frozen || w.p.status?.stunned;
    const holeEsc = w.cfg.botMode === 'afk'
      ? { active: false, angle: null, attempts: 0, boost: false }
      : watchHoleExit(w, plan, now);
    if (w.cfg.botMode !== 'afk') watchStuck(w, plan, now);
    if (holeEsc.attempts > 0 || holeEsc.active) {
      view.plan = { ...plan, mode: 'UNSTUCK', detail: 'Выход из норы' };
      view.text = 'Выхожу из норы';
    } else if (now < mem.unstuckUntil) {
      view.plan = { ...plan, mode: 'UNSTUCK', detail: 'Обход препятствия' };
      view.text = 'Обхожу препятствие';
    }
    if (plan.hold) {
      mem.heading = null;
      emit({ type: 'steer', source: plan.mode, hold: true, targetX: plan.goal.x, targetY: plan.goal.y });
    } else {
      const repel = plan.ignore ? view.threats.filter((t) => t.id !== plan.ignore) : view.threats;
      const angle = steerField(w, plan.goal, repel, now, plan.urgent);
      const outAngle = holeEsc.active && Number.isFinite(holeEsc.angle) ? holeEsc.angle : angle;
      emit(holeEsc.active
        ? { type: 'steer', source: 'HOLE_EXIT', angle: Number(outAngle.toFixed(4)), throttle: 1, urgent: true, force: true, noSmooth: true }
        : { type: 'steer', source: plan.mode, angle: Number(angle.toFixed(4)) });
    }
    if (holeEsc.boost) {
      const typingNow = Boolean(meta?.typing);
      const evolving = Boolean(state.evolution?.pending) || now - life.evolveAt < 800;
      const cdMs = Math.max(900, (w.t.boostCooldown || 1000) + 150);
      if (!typingNow && !evolving && cfg.useBoost !== false && w.p.boostReady && w.resource > 8 && now - mem.boostAt >= cdMs) {
        mem.boostAt = now;
        emit({ type: 'boost', source: 'HOLE_EXIT', durationMs: 90 });
      }
    }
    for (const cmd of pickSkills(w, plan, now)) emit({ ...cmd, source: plan.mode });
    return view;
  }

  // ------------------------------------------------------------------ Отрисовка
  function worldToScreen(wx, wy, state, vw, vh) {
    const camX = state.camera?.x ?? state.player?.x ?? 0;
    const camY = state.camera?.y ?? state.player?.y ?? 0;
    const zoom = state.camera?.zoom ?? state.player?.zoom ?? 1;
    return {
      x: vw / 2 + (wx - camX) * zoom,
      y: vh / 2 + (wy - camY) * zoom,
      zoom
    };
  }

  function drawBadge(ctx, text, x, y, bg = 'rgba(16, 32, 22, 0.85)', fg = '#f4f7ef') {
    ctx.font = "600 12px system-ui, 'Segoe UI', sans-serif";
    const padX = 7;
    const w = ctx.measureText(text).width + padX * 2;
    const h = 20;
    ctx.fillStyle = bg;
    ctx.beginPath();
    ctx.roundRect(x - w / 2, y - h / 2, w, h, 5);
    ctx.fill();
    ctx.fillStyle = fg;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(text, x, y + 0.5);
  }

  function ring(ctx, s, radius, color, width = 2) {
    ctx.strokeStyle = color;
    ctx.lineWidth = width;
    ctx.beginPath();
    ctx.arc(s.x, s.y, radius * s.zoom, 0, Math.PI * 2);
    ctx.stroke();
  }

  function drawWorldOverlays(ctx, state, view, cfg, vw, vh) {
    if (!state?.connected || !state.alive || state.ready === false || state.stale) return;
    const me = worldToScreen(state.player.x, state.player.y, state, vw, vh);
    const visible = (s) => s.x > -40 && s.x < vw + 40 && s.y > -40 && s.y < vh + 40;
    ctx.save();

    // 1. Топ-3 самой ценной еды.
    const goal = view.plan?.goal;
    for (const e of cfg.drawTopFood ? view.foods : []) {
      if (e.id === goal?.id) continue;
      const s = worldToScreen(e.x, e.y, state, vw, vh);
      if (!visible(s)) continue;
      ctx.setLineDash([4, 4]);
      ring(ctx, s, e.radius + 6, 'rgba(255, 212, 94, 0.9)', 1.5);
      ctx.setLineDash([]);
      drawBadge(ctx, pretty(e.species), s.x, s.y - (e.radius + 14) * s.zoom, 'rgba(16, 32, 22, 0.72)', '#ffd45e');
    }

    // 2. Один маршрут: от себя к выбранной куче, жертве, воде или точке перехода.
    // Ведёт к месту, а не к отдельной ягоде, поэтому не дёргается, пока бот ест внутри кучи.
    const focus = view.plan?.focus || (goal && GOAL_COLORS[goal.kind] ? { x: goal.x, y: goal.y, r: (goal.radius || 10) + 5, kind: goal.kind, label: '' } : null);
    if (cfg.drawTarget && cfg.showFarmPath !== false && focus) {
      const color = GOAL_COLORS[focus.kind] || GOAL_COLORS.explore;
      const s = worldToScreen(focus.x, focus.y, state, vw, vh);
      const rad = (focus.r || 30) * s.zoom;
      const ang = Math.atan2(s.y - me.y, s.x - me.x);
      const len = Math.hypot(s.x - me.x, s.y - me.y);
      const from = (state.player.radius + 14) * s.zoom;
      const limit = Math.min(vw, vh) * 0.4;
      const far = !visible(s);
      const to = far ? limit : len - rad;
      ctx.strokeStyle = color;
      ctx.fillStyle = color;
      if (to > from + 14) {
        const ex = me.x + Math.cos(ang) * to;
        const ey = me.y + Math.sin(ang) * to;
        ctx.globalAlpha = 0.75;
        ctx.lineWidth = 2.5;
        ctx.lineCap = 'round';
        ctx.beginPath();
        ctx.moveTo(me.x + Math.cos(ang) * from, me.y + Math.sin(ang) * from);
        ctx.lineTo(ex - Math.cos(ang) * 9, ey - Math.sin(ang) * 9);
        ctx.stroke();
        ctx.save();
        ctx.translate(ex, ey);
        ctx.rotate(ang);
        ctx.beginPath();
        ctx.moveTo(0, 0);
        ctx.lineTo(-13, -7);
        ctx.lineTo(-13, 7);
        ctx.closePath();
        ctx.fill();
        ctx.restore();
        ctx.globalAlpha = 1;
        if (far && focus.label) {
          drawBadge(ctx, `${focus.label} · ${px(dist(state.player, focus))}`, ex, ey + (Math.sin(ang) < -0.5 ? -18 : 18), 'rgba(20, 28, 24, 0.86)', color);
        }
      }
      if (!far) {
        ctx.globalAlpha = 0.1;
        ctx.beginPath();
        ctx.arc(s.x, s.y, rad, 0, Math.PI * 2);
        ctx.fill();
        ctx.globalAlpha = 0.8;
        ctx.lineWidth = 2;
        ctx.stroke();
        ctx.globalAlpha = 1;
        if (focus.label) drawBadge(ctx, focus.label, s.x, s.y - rad - 14, 'rgba(20, 28, 24, 0.86)', color);
      }
    }
    if (cfg.showWorldBounds !== false) {
      const W = state.world?.width || GD.MAP.width;
      const H = state.world?.height || GD.MAP.height;
      const mapId = cfg.mapPreset || 'moscow';
      const rects = SG ? SG.collectAllowedRects(MAPS, mapId, W, H) : [];
      const wm = SG ? SG.WORLD_MARGIN : 220;

      // Граница мира (WORLD_BORDER).
      const tl = worldToScreen(wm, wm, state, vw, vh);
      const br = worldToScreen(W - wm, H - wm, state, vw, vh);
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.28)';
      ctx.lineWidth = 1.5;
      ctx.setLineDash([8, 6]);
      ctx.strokeRect(tl.x, tl.y, br.x - tl.x, br.y - tl.y);
      ctx.setLineDash([]);

      // Границы чужих биомов (ARCTIC / DESERT / OCEAN).
      const pTraits = GD.traits(state.player.species, state.player.subspecies);
      const myAllowed = GD.allowedBiomes ? GD.allowedBiomes(pTraits) : [pTraits.home];
      for (const r of rects) {
        if (myAllowed.includes(r.biome)) continue;
        const a = worldToScreen(r.x0, r.y0, state, vw, vh);
        const b = worldToScreen(r.x1, r.y1, state, vw, vh);
        ctx.strokeStyle = r.biome === 'arctic' ? 'rgba(125,211,252,0.55)'
          : r.biome === 'desert' ? 'rgba(251,191,36,0.55)'
            : 'rgba(59,130,246,0.55)';
        ctx.lineWidth = 1.8;
        ctx.setLineDash([10, 6]);
        ctx.strokeRect(a.x, a.y, b.x - a.x, b.y - a.y);
        ctx.setLineDash([]);
      }

      // Красный ободок только у реально опасных кактусов/мухоловок/лавы/блэклиста (синие круги озёр/рек убраны).
      const mob = GD.getMobility ? GD.getMobility(state.player.species, state.player.subspecies) : {};
      const zones = SG ? SG.buildForbiddenZones({
        player: state.player, mob, terrain: state.terrain || [], entities: state.entities || [],
        hazardBlacklist: mem.hazardBlacklist, now: Date.now(), lavaPuddleId: GD.LAVA_PUDDLE,
        allowCactus: false
      }) : [];
      for (const z of zones) {
        if (z.kind !== 'lethal' && z.kind !== 'blacklist') continue;
        const zs = worldToScreen(z.x, z.y, state, vw, vh);
        if (!visible(zs)) continue;
        ctx.strokeStyle = 'rgba(239, 68, 68, 0.85)';
        ctx.lineWidth = z.kind === 'blacklist' ? 2.4 : 1.8;
        ctx.setLineDash([6, 4]);
        ctx.beginPath();
        ctx.arc(zs.x, zs.y, (z.r + z.pad) * zs.zoom, 0, Math.PI * 2);
        ctx.stroke();
        ctx.setLineDash([]);
      }
    }

    // 3. Друзья (отдельный цвет, не считаются угрозами).
    const friends = parseFriends(cfg);
    if (friends.size) {
      for (const e of state.entities || []) {
        if (!e.name || !isFriendName(e.name, friends)) continue;
        const s = worldToScreen(e.x, e.y, state, vw, vh);
        if (!visible(s)) continue;
        ring(ctx, s, (e.radius || 24) + 6, '#54a0ff', 2);
        drawBadge(ctx, `ДРУГ · ${e.name}`, s.x, s.y - ((e.radius || 24) + 18) * s.zoom, 'rgba(12, 26, 48, 0.88)', '#70a1ff');
      }
    }

    // 4. Угрозы.
    for (const t of cfg.threatOverlay ? view.threats : []) {
      if (t.dist > cfg.threatAlertRange) continue;
      const s = worldToScreen(t.x, t.y, state, vw, vh);
      if (!visible(s)) continue;
      const c = THREAT_COLORS[t.level] || THREAT_COLORS.medium;
      if (cfg.threatShowLines && (t.level === 'high' || t.level === 'critical')) {
        ctx.strokeStyle = c;
        ctx.lineWidth = 1.5;
        ctx.setLineDash([6, 4]);
        ctx.beginPath();
        ctx.moveTo(me.x, me.y);
        ctx.lineTo(s.x, s.y);
        ctx.stroke();
        ctx.setLineDash([]);
      }
      ring(ctx, s, t.radius + 7, c, t.level === 'critical' ? 3 : 2);
      const eta = t.etaMs < 9000 ? ` · ${(t.etaMs / 1000).toFixed(1)}с` : '';
      drawBadge(ctx, `${t.label} · ${px(t.dist)}${eta}`, s.x, s.y - (t.radius + 20) * s.zoom, 'rgba(26, 14, 14, 0.86)', c);
    }

    // 5. Open-World PvP оверлей: конус укуса, подсветка хвоста, точка упреждения W и рамка захвата цели.
    const wc = view.worldCombat;
    const lockedEnt = manualLockId ? (state.entities || []).find((e) => String(e.id) === String(manualLockId)) : null;
    const pvpTarget = wc?.target || lockedEnt;
    if (pvpTarget && state.alive) {
      const os = worldToScreen(pvpTarget.x, pvpTarget.y, state, vw, vh);
      if (visible(os)) {
        const or = Math.max(10, (pvpTarget.radius || 43) * os.zoom);
        const ang = pvpTarget.angle || 0;
        // Конус атаки (красный).
        ctx.fillStyle = 'rgba(255, 59, 78, 0.22)';
        ctx.strokeStyle = 'rgba(255, 59, 78, 0.72)';
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.moveTo(os.x, os.y);
        ctx.arc(os.x, os.y, or * 2.1, ang - 0.62, ang + 0.62);
        ctx.closePath();
        ctx.fill();
        ctx.stroke();

        // Сектор хвоста (зелёный).
        const tailAng = ang + Math.PI;
        const tailX = os.x + Math.cos(tailAng) * (or * 0.93);
        const tailY = os.y + Math.sin(tailAng) * (or * 0.93);
        ctx.fillStyle = 'rgba(46, 213, 115, 0.28)';
        ctx.strokeStyle = 'rgba(46, 213, 115, 0.88)';
        ctx.beginPath();
        ctx.arc(tailX, tailY, Math.max(9, or * 0.6), 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();

        // Рамка захвата цели + HP + тег поведения.
        const boxR = or + 10;
        ctx.strokeStyle = manualLockId && String(pvpTarget.id) === String(manualLockId) ? '#f2c94c' : '#ff6b81';
        ctx.lineWidth = 2;
        ctx.strokeRect(os.x - boxR, os.y - boxR, boxR * 2, boxR * 2);
        const hpFrac = clamp((pvpTarget.hp ?? 100) / Math.max(1, pvpTarget.maxHp || 100), 0, 1);
        ctx.fillStyle = 'rgba(0, 0, 0, 0.65)';
        ctx.fillRect(os.x - boxR, os.y - boxR - 9, boxR * 2, 5);
        ctx.fillStyle = hpFrac > 0.5 ? '#2ed573' : hpFrac > 0.25 ? '#f2c94c' : '#ff4757';
        ctx.fillRect(os.x - boxR, os.y - boxR - 9, boxR * 2 * hpFrac, 5);
        const tag = wc?.targetTag || (WC ? WC.classifyTargetTag(pvpTarget, state.player) : '');
        const label = `${pvpTarget.name || pretty(pvpTarget.species || 'Цель')} · ${Math.round(hpFrac * 100)}%${tag ? ` · ${tag}` : ''}`;
        drawBadge(ctx, label, os.x, os.y - boxR - 22, 'rgba(20, 14, 14, 0.9)', '#fcd34d');

        // Точка упреждения способности W.
        if (wc?.leadPos) {
          const ls = worldToScreen(wc.leadPos.x, wc.leadPos.y, state, vw, vh);
          ctx.strokeStyle = 'rgba(252, 211, 77, 0.72)';
          ctx.lineWidth = 1.25;
          ctx.setLineDash([4, 4]);
          ctx.beginPath();
          ctx.moveTo(me.x, me.y);
          ctx.lineTo(ls.x, ls.y);
          ctx.stroke();
          ctx.setLineDash([]);
          ctx.fillStyle = '#fcd34d';
          ctx.beginPath();
          ctx.arc(ls.x, ls.y, 5, 0, Math.PI * 2);
          ctx.fill();
        }
      }
    }
    ctx.restore();
  }

  function drawHudOverlays(ctx, state, view, cfg, vw, vh) {
    if (cfg.threatOverlay && state && state.connected && state.alive) {
      // Внеэкранные стрелки угроз.
      if (cfg.threatShowArrows) {
        const ringR = Math.min(vw, vh) * 0.34;
        for (const t of view.threats) {
          if (t.dist > cfg.threatAlertRange) continue;
          const ts = worldToScreen(t.x, t.y, state, vw, vh);
          const onScreen = ts.x >= 0 && ts.x <= vw && ts.y >= 0 && ts.y <= vh;
          if (onScreen) continue;

          const ang = Math.atan2(t.y - state.player.y, t.x - state.player.x);
          const ax = vw / 2 + Math.cos(ang) * ringR;
          const ay = vh / 2 + Math.sin(ang) * ringR;
          const color = THREAT_COLORS[t.level] || '#ffd45e';

          ctx.save();
          ctx.translate(ax, ay);
          ctx.rotate(ang);
          ctx.fillStyle = color;
          ctx.beginPath();
          ctx.moveTo(10, 0);
          ctx.lineTo(-6, -6);
          ctx.lineTo(-3, 0);
          ctx.lineTo(-6, 6);
          ctx.closePath();
          ctx.fill();
          ctx.restore();

          drawBadge(ctx, `${Math.round(t.dist)}px`, ax, ay + 16, 'rgba(26, 14, 14, 0.84)', color);
        }
      }

      // Верхний баннер критической/высокой угрозы.
      const top = view.topThreat;
      if (cfg.threatShowBanner && top && (top.level === 'high' || top.level === 'critical') && top.dist <= cfg.threatAlertRange) {
        const eta = top.etaMs < 9000 ? ` · ${(top.etaMs / 1000).toFixed(1)}с` : '';
        const text = `УГРОЗА: ${top.label} · ${Math.round(top.dist)}px${eta}`;
        drawBadge(ctx, text, vw / 2, 78, 'rgba(92, 16, 20, 0.92)', THREAT_COLORS[top.level]);
      }
    }
  }

  function drawArenaOverlays(ctx, state, view, cfg, vw, vh, extra) {
    const arena = state?.arena;
    if (!arena || !state.connected) return;
    const zoom = state.camera?.zoom ?? 1;
    const center = worldToScreen(arena.cx, arena.cy, state, vw, vh);
    const safeR = Math.max(10, (arena.r || arena.outerR || 500) * zoom);
    const outerR = Math.max(safeR, (arena.outerR || arena.r || 500) * zoom);
    const weak = Boolean(cfg.weakPcMode);

    ctx.save();

    // 1. Clean Arena Mask: безопасно затемняем внешний мир на 2D-оверлее поверх WebGL (evenodd).
    if (cfg.arenaCleanMask) {
      ctx.fillStyle = 'rgba(6, 10, 8, 0.72)';
      ctx.beginPath();
      ctx.rect(0, 0, vw, vh);
      ctx.arc(center.x, center.y, outerR + 4, 0, Math.PI * 2);
      ctx.fill('evenodd');
    }

    if (!cfg.arenaAssistOverlay) {
      ctx.restore();
      return;
    }

    // 2. Кольцо горящей стены и предупреждение о близости.
    const me = state.player;
    const distWall = arena.isSelf ? (arena.r - me.radius - Math.hypot(me.x - arena.cx, me.y - arena.cy)) : Infinity;
    const wallDanger = distWall < Math.max(40, (arena.r || 186.5) * 0.24);
    ctx.strokeStyle = wallDanger ? 'rgba(255, 71, 87, 0.92)' : (arena.finalWall ? 'rgba(255, 92, 51, 0.78)' : 'rgba(255, 168, 52, 0.55)');
    ctx.lineWidth = wallDanger ? 3.5 : 2;
    ctx.beginPath();
    ctx.arc(center.x, center.y, safeR, 0, Math.PI * 2);
    ctx.stroke();

    if (wallDanger && arena.isSelf) {
      drawBadge(ctx, `СТЕНА: ${Math.max(0, Math.round(distWall))}px`, vw / 2, vh - 86, 'rgba(92, 16, 20, 0.92)', '#ff6b81');
    }

    // Прозрачная 1-строчная диагностика управления ботом прямо над полоской арены.
    if (arena.isSelf) {
      const iStats = globalThis.MopeInputStats;
      let banner = solverCtrl.statusText;
      let isOk = banner.startsWith('BOT ON');
      if (cfg.masterEnabled === false) { banner = 'BOT OFF: выключено (F8)'; isOk = false; }
      else if (cfg.botMode === 'off') { banner = 'BOT OFF: режим OFF'; isOk = false; }
      else if (cfg.arenaSolverEnabled === false) { banner = 'BOT OFF: выкл «Бот дерётся сам»'; isOk = false; }
      else if (iStats?.lastError) { banner = `BOT OFF: нет CDP (нажми F8)`; isOk = false; }
      else if (!banner) { banner = 'BOT ERR: ожидание первого тика'; isOk = false; }
      drawBadge(ctx, banner, vw / 2, 18, isOk ? 'rgba(12, 46, 26, 0.92)' : 'rgba(92, 16, 20, 0.92)', isOk ? '#2ed573' : '#ff6b81');
    }

    // 3. Конус укуса (красный) перед головой врага и зелёная зона хвоста сзади него.
    const opp = arena.opponent || (arena.p1?.id === me.id ? arena.p2 : arena.p1);
    if (opp) {
      const os = worldToScreen(opp.x, opp.y, state, vw, vh);
      const or = Math.max(8, (opp.radius || 42) * zoom);
      const ang = opp.angle || 0;

      // Красный конус атаки перед головой соперника.
      ctx.fillStyle = 'rgba(255, 59, 78, 0.24)';
      ctx.strokeStyle = 'rgba(255, 59, 78, 0.72)';
      ctx.lineWidth = weak ? 1 : 1.5;
      ctx.beginPath();
      ctx.moveTo(os.x, os.y);
      ctx.arc(os.x, os.y, or * 2.15, ang - 0.62, ang + 0.62);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();

      // Зелёная зона хвоста сзади соперника (tail.x = -size / 2.15).
      const tailAng = ang + Math.PI;
      const tailX = os.x + Math.cos(tailAng) * (or * 0.93);
      const tailY = os.y + Math.sin(tailAng) * (or * 0.93);
      ctx.fillStyle = 'rgba(46, 213, 115, 0.28)';
      ctx.strokeStyle = 'rgba(46, 213, 115, 0.85)';
      ctx.beginPath();
      ctx.arc(tailX, tailY, Math.max(10, or * 0.65), 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();

      // 4. Компактная карточка соперника (HP, biteCombo, оценочный индикатор воды/буста).
      const isP1 = arena.player1Id === me.id;
      const oppCombo = isP1 ? (arena.combo2 || 0) : (arena.combo1 || 0);
      const myWins = isP1 ? (arena.wins1 || 0) : (arena.wins2 || 0);
      const oppWins = isP1 ? (arena.wins2 || 0) : (arena.wins1 || 0);
      const eng = loadEngineCfg();
      const boostCdMs = Math.max(450, (eng?.physics?.boostCdSec || 1.5) * 1000);
      const oppBoostAt = extra?.oppBoostAt ?? solverCtrl.oppBoostAt;
      const nowRef = solverCtrl.lastNow || Date.now();
      const sinceBoost = oppBoostAt > -1e8 ? Math.max(0, nowRef - oppBoostAt) : boostCdMs;
      const boostReadyFrac = sinceBoost >= boostCdMs ? 1 : Math.max(0, sinceBoost / boostCdMs);

      const cw = 186;
      const ch = 66;
      const cx = vw - cw - 16;
      const cy = 52;
      ctx.fillStyle = 'rgba(13, 19, 17, 0.88)';
      ctx.strokeStyle = 'rgba(255, 107, 129, 0.48)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.roundRect(cx, cy, cw, ch, 8);
      ctx.fill();
      ctx.stroke();

      ctx.font = "700 12px system-ui, 'Segoe UI', sans-serif";
      ctx.fillStyle = '#f1f5f3';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'top';
      const title = (opp.name || pretty(opp.species || 'Opponent')).slice(0, 14);
      ctx.fillText(title, cx + 9, cy + 7);
      const tag = extra?.oppTag || solverCtrl.lastOppTag;
      if (tag) {
        ctx.font = "800 9.5px system-ui, 'Segoe UI', sans-serif";
        ctx.fillStyle = tag === 'LOW WATER' ? '#ff6b81' : tag.startsWith('ЩИТ') ? '#70a1ff' : tag.startsWith('АТАКА') ? '#2ed573' : '#fcd34d';
        ctx.textAlign = 'center';
        ctx.fillText(tag, cx + cw * 0.52, cy + 8);
        ctx.font = "700 12px system-ui, 'Segoe UI', sans-serif";
      }
      ctx.textAlign = 'right';
      ctx.fillStyle = '#f2c94c';
      ctx.fillText(`x${oppCombo} · ${myWins}:${oppWins}`, cx + cw - 9, cy + 7);

      // HP bar.
      const hpFrac = clamp((opp.hp ?? 100) / 100, 0, 1);
      ctx.fillStyle = 'rgba(255, 255, 255, 0.12)';
      ctx.fillRect(cx + 9, cy + 28, cw - 18, 8);
      ctx.fillStyle = hpFrac > 0.5 ? '#2ed573' : hpFrac > 0.25 ? '#f2c94c' : '#ff4757';
      ctx.fillRect(cx + 9, cy + 28, (cw - 18) * hpFrac, 8);

      // Оценочный индикатор воды и готовности буста.
      ctx.font = "600 10.5px system-ui, 'Segoe UI', sans-serif";
      ctx.fillStyle = opp.lowResource ? '#ff6b81' : '#70a1ff';
      ctx.textAlign = 'left';
      const oppWaterPct = Number.isFinite(opp.water) ? Math.round(opp.water) : Math.round(solverCtrl.oppEstWater);
      ctx.fillText(`HP ${Math.round(opp.hp ?? 100)}% · ${opp.lowResource || oppWaterPct <= 25 ? `ВОДА ${oppWaterPct}%!` : `вода ~${oppWaterPct}%`}`, cx + 9, cy + 43);
      ctx.textAlign = 'right';
      ctx.fillStyle = boostReadyFrac >= 1 ? '#2ed573' : '#a8b5af';
      ctx.fillText(boostReadyFrac >= 1 ? 'БУСТ ГОТОВ' : `КД ${((boostCdMs - sinceBoost) / 1000).toFixed(1)}с`, cx + cw - 9, cy + 43);
    }

    ctx.restore();
  }

  return {
    tick,
    reset() {
      mem = freshMemory();
      manualLockId = '';
      lastView = null;
      solverCtrl.lastResult = null;
      solverCtrl.lastResultId = 0;
      solverCtrl.lastBoostResultId = -1;
      solverCtrl.lastActionId = '';
      solverCtrl.lastPhase = 'open';
      solverCtrl.lastLeadMs = 0;
      solverCtrl.lastDelayMs = 0;
      solverCtrl.lastMyImm = 0;
      solverCtrl.lastOppImm = 0;
      solverCtrl.lastBoostAt = -Infinity;
      solverCtrl.lastAngle = NaN;
      solverCtrl.lastTurnSign = 0;
      solverCtrl.lastMyWater = NaN;
      solverCtrl.lastMyCombo = 0;
      solverCtrl.lastPassiveWaterGainAt = 0;
      solverCtrl.oppLastId = '';
      solverCtrl.oppBoostAt = -Infinity;
      solverCtrl.lastOppTag = '';
      solverCtrl.pendingId = 0;
      solverCtrl.tracker?.reset?.('');
    },
    dispose() {
      if (solverCtrl.worker) {
        try { solverCtrl.worker.terminate(); } catch { /* ignore */ }
        solverCtrl.worker = null;
      }
      if (solverCtrl.workerUrl) {
        try { URL.revokeObjectURL(solverCtrl.workerUrl); } catch { /* ignore */ }
        solverCtrl.workerUrl = '';
      }
      solverCtrl.initStarted = false;
      solverCtrl.pendingId = 0;
      solverCtrl.lastResult = null;
      solverCtrl.lastResultId = 0;
      solverCtrl.lastBoostResultId = -1;
      solverCtrl.lastActionId = '';
      solverCtrl.lastPhase = 'open';
      solverCtrl.lastLeadMs = 0;
      solverCtrl.lastDelayMs = 0;
      solverCtrl.lastMyImm = 0;
      solverCtrl.lastOppImm = 0;
      solverCtrl.lastBoostAt = -Infinity;
      solverCtrl.lastAngle = NaN;
      solverCtrl.lastTurnSign = 0;
      solverCtrl.lastMyWater = NaN;
      solverCtrl.lastMyCombo = 0;
      solverCtrl.lastPassiveWaterGainAt = 0;
      solverCtrl.oppLastId = '';
      solverCtrl.oppBoostAt = -Infinity;
      solverCtrl.lastOppTag = '';
      solverCtrl.tracker?.reset?.('');
      mem = freshMemory();
      lastView = null;
    },
    setManualLock(id) {
      manualLockId = id ? String(id) : '';
    },
    getManualLock: () => manualLockId,
    setEngineConfig(engineCfg) {
      if (globalThis.MopeHud?.normalizeEngine) cachedEngineCfg = globalThis.MopeHud.normalizeEngine(engineCfg);
    },
    getSolverStats: () => ({
      mode: solverCtrl.mode,
      lastSolveMs: solverCtrl.lastSolveMs,
      lastLeadMs: solverCtrl.lastLeadMs,
      lastDelayMs: solverCtrl.lastDelayMs,
      lastPhase: solverCtrl.lastPhase,
      lastMacroPhase: solverCtrl.lastMacroPhase,
      lastOppStyle: solverCtrl.lastOppStyle,
      lastMyImm: solverCtrl.lastMyImm,
      lastOppImm: solverCtrl.lastOppImm,
      lastActionId: solverCtrl.lastActionId,
      lastError: solverCtrl.lastError,
      statusText: solverCtrl.statusText,
      oppBoostAt: solverCtrl.oppBoostAt,
      oppTag: solverCtrl.lastOppTag,
      oppStyle: solverCtrl.lastOppStyle
    }),
    // Для проверки решений вне игры.
    pickEvolutionChoice,
    runRespawn,
    drawWorldOverlays,
    drawArenaOverlays,
    drawHudOverlays
  };
})();
