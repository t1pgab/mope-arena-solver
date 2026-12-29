// Чистый модуль Open-World PvP / 1v1 без DOM-зависимостей (Browser / Node.js).
// В ближней дуэли запускает 2-слойный MopeArenaSolver (виртуальная арена без сужения),
// а на подходе/отходе ведёт перехват с упреждением, способности W, нырок X и защиту от 3-й стороны.
(function (root, factory) {
  const isNode = typeof module === 'object' && module.exports;
  const Phys = isNode ? require('./arena-physics.js') : root.MopeArenaPhysics;
  const Solver = isNode ? require('./arena-solver.js') : root.MopeArenaSolver;
  const Predictor = isNode ? require('./predictor.js') : root.MopeArenaPredictor;
  const api = factory(Phys, Solver, Predictor);
  if (isNode) module.exports = api;
  root.MopeWorldCombat = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, (Phys, DefaultSolver, DefaultPredictor) => {
  'use strict';

  const TWO_PI = Math.PI * 2;
  const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
  const normAngle = Phys?.normAngle || ((a) => {
    let r = a % TWO_PI;
    if (r > Math.PI) r -= TWO_PI;
    else if (r < -Math.PI) r += TWO_PI;
    return r;
  });
  const angleDiff = Phys?.angleDiff || ((target, current) => normAngle(target - current));
  const TAIL_OFFSET = Phys?.DEFAULT_PHYSICS?.tailOffsetRatio ?? 0.93;

  const PROJECTILES = {
    dragon: { projSpeed: 540, minRange: 70, maxRange: 340, coneRad: 0.349 },
    black_dragon: { projSpeed: 620, minRange: 75, maxRange: 360, coneRad: 0.349 },
    king_dragon: { projSpeed: 620, minRange: 75, maxRange: 380, coneRad: 0.38 },
    phoenix: { projSpeed: 520, minRange: 70, maxRange: 320, coneRad: 0.349 },
    ice_monster: { projSpeed: 560, minRange: 75, maxRange: 340, coneRad: 0.349 },
    yeti: { projSpeed: 480, minRange: 65, maxRange: 250, coneRad: 0.45 }
  };

  const MELEE_GRAB = {
    trex: { range: 175, coneRad: 0.65 },
    king_crab: { range: 165, coneRad: 0.72 },
    dino_monster: { range: 195, coneRad: 0.65 },
    sea_monster: { range: 230, coneRad: 0.75 },
    kraken: { range: 210, coneRad: Math.PI },
    yeti: { range: 175, coneRad: Math.PI },
    giant_scorpion: { range: 185, coneRad: 0.65 }
  };

  const UTILITY_COMBAT = {
    elephant: { range: 210, coneRad: 0.62 },
    hippopotamus: { range: 220, coneRad: 0.85 },
    rhinoceros: { range: 260, coneRad: 0.45 },
    eagle: { range: 240, coneRad: 0.55 },
    pterodactyl: { range: 240, coneRad: 0.55 },
    shark: { range: 220, coneRad: 0.55 },
    orca: { range: 230, coneRad: 0.75 },
    pufferfish: { range: 135, coneRad: Math.PI },
    lava_monster: { range: 230, coneRad: 0.75 }
  };

  const AI_CREATURES = new Set(['duck', 'baby_duck', 'angry_duck', 'snail', 'frog', 'bee']);
  const SELF_DEFENSE_WINDOW_MS = 5000;
  const HEAL_ORBIT_RADIUS = 420;
  const THIRD_PARTY_RADIUS = 380;
  const VIRTUAL_ARENA_R = 650;
  const DUEL_STALE_MS = 1800;

  function pct(val, max) {
    const m = Math.max(1, Number.isFinite(max) ? max : 100);
    return clamp(((Number.isFinite(val) ? val : m) / m) * 100, 0, 100);
  }

  function velOf(e) {
    return {
      vx: Number.isFinite(e?.combatVx) ? e.combatVx : (e?.vx || 0),
      vy: Number.isFinite(e?.combatVy) ? e.combatVy : (e?.vy || 0)
    };
  }

  function isLockableTarget(e, selfId) {
    if (!e || e.kind === 'food' || e.kind === 'water' || e.kind === 'hazard_food') return false;
    if (selfId !== undefined && selfId !== '' && String(e.id) === String(selfId)) return false;
    return Number.isFinite(e.x) && Number.isFinite(e.y);
  }

  function isCombatEntity(e, friendsSet, selfId) {
    if (!e || e.kind === 'food' || e.kind === 'water' || e.kind === 'hazard_food') return false;
    if (selfId !== undefined && selfId !== '' && String(e.id) === String(selfId)) return false;
    if (e.diving || e.flying || e.inTree || e.spawnImmunity || (e.holeId && String(e.holeId) !== '0')) return false;
    if (AI_CREATURES.has(e.species)) return false;
    if (friendsSet && e.name && friendsSet.has(String(e.name).toLowerCase())) return false;
    return Number.isFinite(e.x) && Number.isFinite(e.y);
  }

  function classifyTargetTag(target, player) {
    if (!target) return '';
    const hpPct = pct(target.hp, target.maxHp);
    if (hpPct < 30) return 'LOW HP';
    const v = velOf(target);
    const spd = Math.hypot(v.vx, v.vy);
    const toMe = player ? Math.atan2(player.y - target.y, player.x - target.x) : 0;
    const facingMe = player ? Math.abs(angleDiff(toMe, target.angle || 0)) < 0.75 : false;
    if (target.boosting || (facingMe && spd > 38)) return 'AGGRO';
    if (target.abilityReady !== false && PROJECTILES[target.species]) return 'ABILITY READY';
    return '';
  }

  function computeLead(player, target, projSpeed) {
    const v = velOf(target);
    const dx = target.x - player.x;
    const dy = target.y - player.y;
    const d = Math.hypot(dx, dy);
    const t = clamp(d / Math.max(120, projSpeed || 540), 0.1, 0.65);
    return { x: target.x + v.vx * t, y: target.y + v.vy * t, t };
  }

  function findNearestHealingStone(player, terrain, entities, maxRange) {
    const limit = maxRange || HEAL_ORBIT_RADIUS;
    let best = null;
    let bestD = limit;
    const scan = (list) => {
      if (!Array.isArray(list)) return;
      for (const o of list) {
        if (!o || !Number.isFinite(o.x) || !Number.isFinite(o.y)) continue;
        if (o.type !== 'healing_stone' && o.species !== 'healing_stone') continue;
        const d = Math.hypot(o.x - player.x, o.y - player.y);
        if (d < bestD) {
          bestD = d;
          best = { x: o.x, y: o.y, radius: o.radius || 32, d };
        }
      }
    };
    scan(terrain);
    scan(entities);
    return best;
  }

  function acquireTarget(ctx) {
    const {
      player, entities = [], cfg = {}, now = 0,
      manualLockId = '', lastDamagedBy = '', lastDamagedAt = 0,
      selfDefenseOnly = false, friends, botMode = ''
    } = ctx;
    if (!player) return null;
    const friendsSet = friends instanceof Set ? friends : null;
    const is1v1 = botMode === '1v1' || cfg.botMode === '1v1';
    // Без ручного захвата не бежим за точкой на другом конце экрана: она выглядит как «мелкий зверь вдали».
    const maxRange = is1v1 ? Math.min(560, Math.max(380, cfg.combatRange || 520)) : Math.max(420, Math.min(680, cfg.combatRange || 520));

    // 1. Ручной захват (R) — кого навели, того и держим. Не подменяем уткой вдалеке.
    if (manualLockId) {
      const locked = entities.find((e) => e && String(e.id) === String(manualLockId) && isLockableTarget(e, player.id));
      if (locked) return { ent: locked, locked: true, aggressor: false };
      return null;
    }

    // 2. Самооборона по последнему ударившему (5 с).
    if (lastDamagedBy && (now - lastDamagedAt <= SELF_DEFENSE_WINDOW_MS)) {
      const agg = entities.find((e) => e && String(e.id) === String(lastDamagedBy) && isCombatEntity(e, null, player.id));
      if (agg) return { ent: agg, locked: false, aggressor: true };
    }
    if (selfDefenseOnly) return null;

    // 3. Авто-выбор равного тира, апекс-диапазона (±1 для T14+) или rival.
    let best = null;
    let bestScore = -Infinity;
    const pTier = player.tier || 1;
    for (const e of entities) {
      if (!isCombatEntity(e, friendsSet, player.id)) continue;
      const eTier = e.tier || 0;
      if (eTier <= 0) continue;
      const equal = eTier === pTier;
      const apexBand = pTier >= 14 && Math.abs(eTier - pTier) <= 1;
      const rivalFlag = Boolean(e.rival);
      const tierGap = Math.abs(eTier - pTier);
      // Явный 1v1: не только равный тир. Игрок ±2 тира тоже соперник, а не «пустой кадр».
      const neutralPlayer = is1v1 && e.kind !== 'prey' && tierGap <= 2 && (e.kind === 'player' || e.kind === 'predator' || rivalFlag);
      if (!equal && !apexBand && !neutralPlayer) continue;
      const d = Math.hypot(e.x - player.x, e.y - player.y);
      if (d > maxRange) continue;
      const hpBonus = (100 - pct(e.hp, e.maxHp)) * 4;
      const tierPenalty = eTier > pTier ? (equal || apexBand ? 240 : 80) : 0;
      const sc = -d + hpBonus - tierPenalty + (equal ? 120 : apexBand ? 60 : 0);
      if (sc > bestScore) { bestScore = sc; best = e; }
    }
    return best ? { ent: best, locked: false, aggressor: false } : null;
  }

  function evaluateAbility(p, target, d12, toOpp, cfg, foeOnTail) {
    const sp = String(p.species || '').toLowerCase();
    const canAbility = cfg.worldAutoAbility !== false && Boolean(p.abilityReady);
    let ability = false;
    let leadPos = null;
    let aimAngle = null;
    let reason = '';

    const projSpec = PROJECTILES[sp];
    const meleeSpec = MELEE_GRAB[sp];
    const utilSpec = UTILITY_COMBAT[sp];

    if (projSpec && d12 >= projSpec.minRange && d12 <= projSpec.maxRange) {
      leadPos = computeLead(p, target, projSpec.projSpeed);
      const toLead = Math.atan2(leadPos.y - p.y, leadPos.x - p.x);
      if (canAbility && !foeOnTail) {
        aimAngle = toLead;
        if (Math.abs(angleDiff(toLead, p.angle || 0)) <= projSpec.coneRad) {
          ability = true;
          reason = 'ability_projectile';
        }
      }
    } else if (meleeSpec && d12 <= meleeSpec.range) {
      if (canAbility && !foeOnTail) {
        aimAngle = toOpp;
        if (Math.abs(angleDiff(toOpp, p.angle || 0)) <= meleeSpec.coneRad) {
          ability = true;
          reason = 'ability_melee';
        }
      }
    } else if (utilSpec && d12 <= utilSpec.range) {
      if (canAbility && !foeOnTail && Math.abs(angleDiff(toOpp, p.angle || 0)) <= utilSpec.coneRad) {
        aimAngle = toOpp;
        ability = true;
        reason = 'ability_utility';
      }
    }
    return { ability, leadPos, aimAngle, reason };
  }

  function resetDuelState(ds, targetId, now) {
    ds.targetId = targetId;
    ds.prevAngle = NaN;
    ds.prevTurnSign = 0;
    ds.prevTurnLock = 0;
    ds.lastAt = now;
    if (ds.speedSamples) ds.speedSamples.length = 0;
    else ds.speedSamples = [];
    ds.tracker?.reset?.('');
    ds.human = null;
  }

  function estimateWorldBaseSpeed(ds, defaultSpd, p, myVel) {
    if (!ds) return defaultSpd;
    if (!ds.speedSamples) ds.speedSamples = [];
    // Только своя крейсерская скорость. Скорость врага раньше попадала в ту же выборку
    // и завышала нашу базу: решатель думал, что медленный зверь бегает как дракон.
    if (p && !p.boosting) {
      const spd = Math.hypot(myVel.vx, myVel.vy);
      if (spd >= 42 && spd <= 260) ds.speedSamples.push(spd);
    }
    while (ds.speedSamples.length > 24) ds.speedSamples.shift();
    if (ds.speedSamples.length < 8) return defaultSpd;
    const sorted = [...ds.speedSamples].sort((a, b) => a - b);
    const med = sorted[sorted.length >> 1];
    return med >= 72 ? clamp(med, defaultSpd, 220) : defaultSpd;
  }

  function decide(ctx) {
    const empty = { active: false, mode: '', statusText: '', angle: null, throttle: 1.0, boost: false, boostDurationMs: 0, ability: false, dive: false, target: null, leadPos: null, targetTag: '', reason: '' };
    if (!ctx || !ctx.player) return empty;

    const {
      player: p,
      entities = [],
      terrain = [],
      cfg = {},
      now = 0,
      biome = 'land',
      canDive = false,
      typing = false,
      botMode = '',
      duelState = null,
      rttMs = 60,
      dispatchMs = 8
    } = ctx;
    const is1v1 = botMode === '1v1' || cfg.botMode === '1v1';
    const prefix = is1v1 ? '1v1' : 'PVP';
    const Solver = ctx.solver === undefined ? DefaultSolver : ctx.solver;
    const Predictor = ctx.predictor === undefined ? DefaultPredictor : ctx.predictor;
    const physLib = ctx.physLib || Phys;

    const picked = acquireTarget(ctx);
    if (!picked) {
      if (duelState && duelState.targetId) resetDuelState(duelState, '', now);
      return empty;
    }

    const target = picked.ent;
    const myHp = pct(p.hp, p.maxHp);
    const oppHp = pct(target.hp, target.maxHp);
    const myWater = pct(p.water, p.maxWater);
    const oppWater = pct(target.water, target.maxWater);
    const myR = p.radius || 43;
    const oppR = target.radius || 43;
    const rSum = myR + oppR;
    const dx = target.x - p.x;
    const dy = target.y - p.y;
    const d12 = Math.hypot(dx, dy);
    const toOpp = Math.atan2(dy, dx);
    const tag = classifyTargetTag(target, p);
    const friendsSet = ctx.friends instanceof Set ? ctx.friends : null;
    const myVel = velOf(p);
    const oppVel = velOf(target);

    // 1. 3-я сторона и старшие хищники в радиусе 380 px.
    const isRivalSide = (e) => String(e.id) === String(target.id) || e.kind !== 'prey';
    let enemyPlayersNear = 0;
    let higherPred = null;
    let higherPredDist = Infinity;
    for (const e of entities) {
      if (!isCombatEntity(e, friendsSet, p.id)) continue;
      const de = Math.hypot(e.x - p.x, e.y - p.y);
      if (de <= THIRD_PARTY_RADIUS && isRivalSide(e)) enemyPlayersNear++;
      if ((e.tier || 0) > (p.tier || 1) && de < higherPredDist) {
        higherPredDist = de;
        higherPred = e;
      }
    }
    const thirdParty = (higherPred && higherPredDist <= THIRD_PARTY_RADIUS) || enemyPlayersNear >= 2;
    const lowHpVsHigher = Boolean(higherPred && higherPredDist <= THIRD_PARTY_RADIUS && myHp < 55);
    const outnumberedLowHp = enemyPlayersNear >= 2 && myHp < 50;
    // В явном 1v1 не разворачиваемся спиной к одному врагу из-за низкого HP (отходим только от 3-й стороны).
    const badHpDiff = !is1v1 && myHp < 22 && (oppHp - myHp) > 25;

    // 2. Реальная дальность укуса (reachScale <= 1) и защитный нырок (X).
    const reachSc = physLib?.reachScale ? physLib.reachScale(myR, oppR) : clamp(rSum / 86, 0.4, 1);
    const biteBase = physLib?.getBiteMaxDist
      ? physLib.getBiteMaxDist(String(p.species || ''), physLib.DEFAULT_PHYSICS)
      : (physLib?.DEFAULT_PHYSICS?.biteMaxDist || 32);
    const biteMax = biteBase * reachSc;
    const faceErr = Math.abs(angleDiff(toOpp, p.angle || 0));
    const rearErr = Math.abs(angleDiff(toOpp, (p.angle || 0) + Math.PI));
    const foeOnTail = rearErr < 1.15 && d12 < Math.max(biteMax * 2.2, rSum * 0.9);
    const duelRange = Math.max(300, rSum * 3.8);

    let higherRushing = false;
    if (higherPred && higherPredDist < 290) {
      const hv = velOf(higherPred);
      const ux = (p.x - higherPred.x) / Math.max(1, higherPredDist);
      const uy = (p.y - higherPred.y) / Math.max(1, higherPredDist);
      const closing = hv.vx * ux + hv.vy * uy;
      higherRushing = closing > 35 || Boolean(higherPred.boosting) || Boolean(higherPred.usingAbility1);
    }
    const diveAllowed = !is1v1 && !typing && cfg.worldAutoDive !== false && Boolean(p.diveReady) && !p.diving && (canDive || biome === 'ocean' || biome === 'volcano');
    const shouldDive = diveAllowed && ((myHp < 40 && foeOnTail) || higherRushing);

    // 3. Anti-3rd-Party и Disengage. В явном 1v1 отхода нет: бой до смерти.
    if (!is1v1 && (lowHpVsHigher || outnumberedLowHp || badHpDiff)) {
      let awayX = 0;
      let awayY = 0;
      if (higherPred && higherPredDist <= THIRD_PARTY_RADIUS) {
        awayX += (p.x - higherPred.x) / Math.max(1, higherPredDist) * 1.6;
        awayY += (p.y - higherPred.y) / Math.max(1, higherPredDist) * 1.6;
      }
      for (const e of entities) {
        if (!isCombatEntity(e, friendsSet, p.id) || !isRivalSide(e)) continue;
        const de = Math.hypot(e.x - p.x, e.y - p.y);
        if (de > THIRD_PARTY_RADIUS + 80) continue;
        awayX += (p.x - e.x) / Math.max(1, de);
        awayY += (p.y - e.y) / Math.max(1, de);
      }
      const retreatAngle = (awayX !== 0 || awayY !== 0) ? Math.atan2(awayY, awayX) : normAngle(toOpp + Math.PI);
      return {
        active: true,
        mode: 'WORLD_PVP',
        statusText: (lowHpVsHigher || outnumberedLowHp) ? `${prefix}: Отход (3-я сторона)` : `${prefix}: Отход (мало HP)`,
        angle: retreatAngle,
        throttle: 1.0,
        boost: !typing && myWater > 8,
        boostDurationMs: 180,
        ability: false,
        dive: shouldDive,
        target,
        leadPos: null,
        targetTag: tag,
        reason: (lowHpVsHigher || outnumberedLowHp) ? 'anti_3rd_party' : 'disengage'
      };
    }

    // Мунволк — отход, а не замена боя. В 1v1 не включается.
    if (!is1v1 && cfg.worldMoonwalkRetreat) {
      const oppRear = Math.abs(angleDiff(Math.atan2(p.y - target.y, p.x - target.x), target.angle || 0));
      const tailOpen = oppRear > 2.15 && d12 < Math.max(duelRange, 280) && myHp > 30 && oppHp > 0;
      if (!tailOpen) {
      const ux = (p.x - target.x) / Math.max(1, d12);
      const uy = (p.y - target.y) / Math.max(1, d12);
      const closing = oppVel.vx * ux + oppVel.vy * uy;
      const safeGap = rSum * (closing > 35 ? 2.85 : 2.25);
      if (d12 <= safeGap) {
        const side = Math.sin(now / 640) >= 0 ? 1 : -1;
        return {
          active: true,
          mode: 'WORLD_PVP',
          statusText: `${prefix}: Отход в сторону`,
          angle: normAngle(toOpp + side * 2.15),
          throttle: 0.92,
          boost: false,
          boostDurationMs: 0,
          ability: false,
          dive: shouldDive,
          target,
          leadPos: null,
          targetTag: tag,
          reason: 'moonwalk_retreat'
        };
      }
      const boostAway = !typing && d12 > rSum * 2.8 && myWater > 18;
      return {
        active: true,
        mode: 'WORLD_PVP',
        statusText: `${prefix}: Отход (дистанция)`,
        angle: normAngle(toOpp + Math.PI),
        throttle: 1.0,
        boost: boostAway,
        boostDurationMs: boostAway ? 160 : 0,
        ability: false,
        dive: shouldDive,
        target,
        leadPos: null,
        targetTag: tag,
        reason: 'moonwalk_retreat_step'
      };
      }
    }

    // Хил только вне 1v1 и только на безопасной дистанции.
    const healSafeDist = biteMax * 2.5;
    const needHeal = !is1v1 && d12 > healSafeDist && ((myHp < 35) || myWater < 18);
    if (needHeal) {
      const stone = findNearestHealingStone(p, terrain, entities, HEAL_ORBIT_RADIUS);
      if (stone && stone.d > stone.radius + myR + 18) {
        const toStone = Math.atan2(stone.y - p.y, stone.x - p.x);
        const guardBlend = d12 < rSum * 2.2 ? clamp(angleDiff(toOpp, toStone), -0.35, 0.35) : 0;
        return {
          active: true,
          mode: 'WORLD_PVP',
          statusText: `${prefix}: Отход к хилу`,
          angle: normAngle(toStone + guardBlend),
          throttle: d12 < 120 * reachSc ? 0.72 : 0.95,
          boost: !typing && myHp < 28 && myWater > 8,
          boostDurationMs: 160,
          ability: false,
          dive: shouldDive,
          target,
          leadPos: null,
          targetTag: tag,
          reason: 'heal_orbit',
          healStone: stone
        };
      }
    }

    // 5. Ближний бой в открытом мире: полноценный 2-слойный решатель MopeArenaSolver (без сужающейся стены).
    const ab = evaluateAbility(p, target, d12, toOpp, cfg, foeOnTail);
    if (d12 <= duelRange && Solver && physLib?.packState) {
      const midX = (p.x + target.x) * 0.5;
      const midY = (p.y + target.y) * 0.5;
      const vArena = { id: `ow:${target.id}`, cx: midX, cy: midY, r: VIRTUAL_ARENA_R, shrinkRate: 0 };
      const basePhys = physLib.mergePhysics({ ...(ctx.physics || {}), wallShrinkRate: 0, wallDamagePerSec: 0 });
      const worldBase = estimateWorldBaseSpeed(duelState, basePhys.baseSpeed, p, myVel);
      const openPhys = worldBase !== basePhys.baseSpeed ? { ...basePhys, baseSpeed: worldBase } : basePhys;

      let solveState = null;
      let foeCursor = target.angle || 0;
      let foeThrottle = 0.8;
      let gain = openPhys.turnGain;
      let prevAngle = NaN;
      let prevTurnSign = 0;
      let prevTurnLock = 0;
      let canBoost = !typing && ctx.canBoost !== false && myWater > 6;

      if (duelState) {
        const tid = String(target.id);
        if (duelState.targetId !== tid || (now - (duelState.lastAt || 0) > DUEL_STALE_MS)) {
          resetDuelState(duelState, tid, now);
        }
        duelState.lastAt = now;
        if (!duelState.tracker && Predictor?.createTracker) duelState.tracker = Predictor.createTracker();
        if (!duelState.projBuf && physLib.createState) duelState.projBuf = physLib.createState();
        prevAngle = duelState.prevAngle;
        prevTurnSign = duelState.prevTurnSign || 0;
        prevTurnLock = duelState.prevTurnLock || 0;
        canBoost = canBoost && (now - (duelState.lastBoostAt || -Infinity) >= Math.max(400, (openPhys.boostCdSec || 1.5) * 1000));
        if (physLib.getBiteMaxDist) {
          openPhys.biteMaxP1 = physLib.getBiteMaxDist(String(p.species || ''), openPhys);
          openPhys.biteMaxP2 = physLib.getBiteMaxDist(String(target.species || ''), openPhys);
        }

        if (duelState.tracker && duelState.projBuf) {
          duelState.tracker.observe(
            now,
            { id: String(p.id || 'me'), x: p.x, y: p.y, angle: p.angle || 0, hp: myHp, radius: myR, water: myWater, biteCombo: Number(p.biteCombo) || 0, boosting: Boolean(p.boosting) },
            { id: tid, x: target.x, y: target.y, angle: target.angle || 0, hp: oppHp, radius: oppR, water: oppWater, biteCombo: Number(target.biteCombo) || 0, boosting: Boolean(target.boosting) },
            vArena,
            { phys: openPhys, rttMs, dispatchMs }
          );
          const pr = duelState.tracker.project(now, vArena, { me: myWater, opp: oppWater }, openPhys, duelState.projBuf);
          if (pr) {
            solveState = pr.state;
            foeCursor = pr.foeCursor;
            foeThrottle = pr.foeThrottle;
            gain = pr.gain;
          }
        }
      }
      if (!solveState) {
        solveState = physLib.packState(
          { x: p.x, y: p.y, vx: myVel.vx, vy: myVel.vy, angle: p.angle || 0, angularVel: p.angularVel || 0, radius: myR, hp: myHp, water: myWater, boosting: Boolean(p.boosting) },
          { x: target.x, y: target.y, vx: oppVel.vx, vy: oppVel.vy, angle: target.angle || 0, angularVel: target.angularVel || 0, radius: oppR, hp: oppHp, water: oppWater, boosting: Boolean(target.boosting) },
          vArena,
          openPhys
        );
      }

      const sp = String(p.species || '').toLowerCase();
      const oppSp = String(target.species || '').toLowerCase();
      const noRegen = Boolean(p.resourceType === 'lava' || (Solver.NO_REGEN_SPECIES && Solver.NO_REGEN_SPECIES.has(sp)));
      if (physLib.getBiteMaxDist) {
        openPhys.biteMaxP1 = physLib.getBiteMaxDist(sp, openPhys);
        openPhys.biteMaxP2 = physLib.getBiteMaxDist(oppSp, openPhys);
      }
      const sRes = Solver.solve(solveState, {
        style: cfg.arenaStyle || 'balanced',
        power: (is1v1 || cfg.powerMode === 'rage') ? 'rage' : 'legit',
        weights: ctx.weights || undefined,
        physics: { ...openPhys, turnGain: gain },
        solver: { cpuBudgetMs: 12 },
        foeCursor,
        foeThrottle,
        prevAngle,
        prevTurnSign,
        prevTurnLock,
        species: sp,
        oppSpecies: oppSp,
        oppId: String(target.id || ''),
        noRegen,
        canBoost
      });

      if (duelState && Number.isFinite(sRes.angle)) {
        if (sRes.turnSign) duelState.prevTurnSign = sRes.turnSign;
        duelState.prevTurnLock = Number.isFinite(sRes.turnLock) ? sRes.turnLock : 0;
      }

      if (Number.isFinite(sRes.angle)) {
        const phaseLbl = sRes.phase === 'free' ? 'атака' : sRes.phase === 'guard' ? 'защита' : 'бой';
        let angle = sRes.angle;
        let throttle = sRes.throttle;
        let shot = false;
        if (!is1v1) {
          const proj = PROJECTILES[sp];
          shot = ab.aimAngle != null && proj && d12 >= proj.minRange && d12 > rSum * 1.65 && !foeOnTail;
          if (shot) { angle = ab.aimAngle; throttle = 0.72; }
        }
        if (duelState) {
          duelState.prevAngle = sRes.angle;
          if (!ctx.deferCommand) {
            duelState.tracker?.command?.(now, { angle, throttle, boost: Boolean(sRes.boost && canBoost) });
            if (sRes.boost && canBoost) duelState.lastBoostAt = now;
          }
        }
        return {
          active: true,
          mode: 'WORLD_PVP',
          statusText: `${prefix}: ${shot ? 'выстрел' : phaseLbl}${!is1v1 && ab.ability ? ' + W' : ''}`,
          angle,
          throttle,
          boost: !typing && Boolean(sRes.boost && canBoost),
          boostDurationMs: sRes.boost ? 160 : 0,
          ability: !is1v1 && !typing && ab.ability,
          dive: !is1v1 && shouldDive,
          target,
          leadPos: ab.leadPos,
          targetTag: tag,
          reason: 'duel_solver',
          phase: sRes.phase,
          actionId: sRes.actionId,
          macroPhase: sRes.macroPhase || 'ENGAGE',
          urgent: true
        };
      }
    }

    // 6. Резервная быстрая защита хвоста (если решатель недоступен) — честный разворот ±2.95 rad, без буста спиной.
    if (is1v1) { ab.ability = false; ab.aimAngle = null; }
    if (foeOnTail || (d12 < 75 * reachSc && faceErr > 1.45)) {
      const turnSign = angleDiff(toOpp, p.angle || 0) >= 0 ? 1 : -1;
      return {
        active: true,
        mode: 'WORLD_PVP',
        statusText: `${prefix}: Разворот к врагу`,
        angle: normAngle((p.angle || 0) + turnSign * 2.95),
        throttle: 0.40,
        boost: false,
        boostDurationMs: 0,
        ability: false,
        dive: shouldDive,
        target,
        leadPos: null,
        targetTag: tag,
        reason: 'tail_guard'
      };
    }

    // 7. Сближение / перехват хвоста на средней и дальней дистанции с учётом скорости цели.
    const killConfirm = oppHp < 30 && !thirdParty;
    const tAng = target.angle || 0;
    const oppFacingMe = Math.abs(angleDiff(Math.atan2(p.y - target.y, p.x - target.x), tAng)) < 0.72;
    let steerAngle = ab.aimAngle;
    let reason = ab.reason || 'engage';
    if (steerAngle === null) {
      const leadT = clamp(d12 / 190, 0.08, 0.45);
      const tailX = target.x + oppVel.vx * leadT - Math.cos(tAng) * (oppR * TAIL_OFFSET);
      const tailY = target.y + oppVel.vy * leadT - Math.sin(tAng) * (oppR * TAIL_OFFSET);
      if (oppFacingMe && d12 < rSum * 2.1) {
        const side = angleDiff(Math.atan2(tailY - p.y, tailX - p.x), p.angle || 0) >= 0 ? 1 : -1;
        steerAngle = normAngle(toOpp + side * 0.85);
        reason = killConfirm ? 'kill_confirm_flank' : 'flank_dance';
      } else {
        steerAngle = Math.atan2(tailY - p.y, tailX - p.x);
        reason = killConfirm ? 'kill_confirm' : 'chase_tail';
      }
    }

    const aligned = Math.abs(angleDiff(steerAngle, p.angle || 0)) < 0.5;
    const throttle = aligned ? 1.0 : (reason === 'flank_dance' ? 0.7 : 0.55);
    // Не влетаем бустом прямо в морду врагу: буст только на добивании или в открытый хвост.
    const boost = !typing && aligned && d12 > biteMax * 1.4 && ((killConfirm && myWater > 12) || (!oppFacingMe && d12 < 360 && myWater > 35));

    return {
      active: true,
      mode: 'WORLD_PVP',
      statusText: killConfirm ? `${prefix}: Добивание!` : ab.ability ? `${prefix}: Способность W` : `${prefix}: Сближение`,
      angle: steerAngle,
      throttle,
      boost,
      boostDurationMs: boost ? 165 : 0,
      ability: !is1v1 && !typing && ab.ability,
      dive: shouldDive,
      target,
      leadPos: ab.leadPos,
      targetTag: tag,
      reason
    };
  }

  return {
    PROJECTILES,
    MELEE_GRAB,
    UTILITY_COMBAT,
    SELF_DEFENSE_WINDOW_MS,
    HEAL_ORBIT_RADIUS,
    THIRD_PARTY_RADIUS,
    computeLead,
    findNearestHealingStone,
    classifyTargetTag,
    acquireTarget,
    decide
  };
});
