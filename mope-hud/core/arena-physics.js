// Чистая детерминированная кинематика 1v1-арены без DOM-зависимостей (Browser / Web Worker / Node.js).
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.MopeArenaPhysics = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, () => {
  'use strict';

  const TWO_PI = Math.PI * 2;

  // Плоская схема Float64Array для нулевых аллокаций в горячем цикле решателя.
  const S_SIZE = 32;
  const P1 = 0;   // offset игрока 1 (0..11)
  const P2 = 12;  // offset игрока 2 (12..23)
  // Поля сущности (12 чисел):
  const EX = 0;
  const EY = 1;
  const EVX = 2;
  const EVY = 3;
  const EANG = 4;
  const EOMG = 5;    // angularVel rad/s
  const ERAD = 6;
  const EHP = 7;
  const EWATER = 8;
  const EBST = 9;    // remaining boost timer (sec)
  const EBCD = 10;   // boost cooldown (sec)
  const ECOMBO = 11; // biteCombo stacks
  // Поля арены (24..27):
  const ACX = 24;
  const ACY = 25;
  const AR = 26;     // текущий безопасный внутренний радиус
  const ASHRINK = 27;
  // Таймеры i-frames и нокбэка (28..31, совместимость со всеми смещениями 0..27):
  const P1_IFRAME = 28;
  const P2_IFRAME = 29;
  const P1_KB = 30;
  const P2_KB = 31;

  // Битовые флаги событий одного шага stepArena (возвращаются как целое без аллокаций).
  const EV_P1_BIT_P2 = 1;
  const EV_P2_BIT_P1 = 2;
  const EV_P1_WALL = 4;
  const EV_P2_WALL = 8;
  const EV_P1_BOOSTED = 16;
  const EV_P2_BOOSTED = 32;

  // Правила боя, измеренные по 45 записям (mope-solver/measure-rules.js печатает их заново).
  const DEFAULT_PHYSICS = {
    baseSpeed: 57,           // px/s полный ход
    maxTurnRate: 8.6,        // rad/s, потолок поворота
    turnGain: 3.2,           // поворот затухает у цели: omega = err * gain
    turnAccel: 110,          // rad/s^2, инерции поворота почти нет
    velGain: 9,              // 1/s, с какой скоростью ход подстраивается под курсор
    boostMul: 2.4,           // ~137 px/s в рывке
    boostDurationSec: 0.16,
    boostCdSec: 1.5,         // минимальный промежуток между рывками
    boostWaterCost: 2,
    waterRegenPerSec: 0,     // в бою вода сама не растёт
    biteWaterGain: 5,
    victimWaterLoss: 2,      // укушенный теряет ~2 лавы/воды (измерено по бою 5203)
    hpRegenPerSec: 0.45,
    knockbackSpeed: 165,     // отлетает укусивший
    victimKnockback: 62,     // укушенного сдвигает слабее
    knockbackDurSec: 0.15,
    tailOffsetRatio: 0.93,
    biteDistRatio: 1.0,
    biteMinDist: 1.5,
    biteMaxDist: 32,         // расстояние между центрами при радиусе 43
    mouthOffsetRatio: 0.75,
    biteArcRad: 0.75,        // нападающий стоит в заднем секторе жертвы, ±43°
    mouthArcRad: 1.0,        // и смотрит на неё, ±57°
    biteDamage: 9.4,
    comboBonusPerStack: 0,
    biteCdSec: 3.0,          // укушенный неуязвим 3 секунды
    wallDamagePerSec: 1.2,
    wallBurnRatio: 1.0,      // огонь жжёт при касании тела: distFromCenter + radius >= r
    wallShrinkRate: 2.87,
    defaultArenaRadius: 186.5,
    defaultEntityRadius: 43
  };

  function normAngle(a) {
    let r = a % TWO_PI;
    if (r > Math.PI) r -= TWO_PI;
    else if (r < -Math.PI) r += TWO_PI;
    return r;
  }

  function angleDiff(target, current) {
    return normAngle(target - current);
  }

  function clamp(v, lo, hi) {
    return v < lo ? lo : v > hi ? hi : v;
  }

  // Дальность укуса не растёт вместе с телом: на BD-арене (rad=80) все 34 укуса боя 4806 прошли с 2.3–36.9 px,
  // как и при rad=43. Поэтому масштаб только уменьшается для мелких тел и никогда не больше 1.
  // По замерам живых логов у не-драконов реальная дальность укуса хвоста больше 32 px.
  const SPECIES_BITE_MAX_DIST = {
    dragon: 32,
    black_dragon: 35,
    king_dragon: 68,
    phoenix: 62,
    pterodactyl: 64,
    yeti: 62,
    lava_monster: 66,
    land_monster: 60,
    ice_monster: 62,
    sea_monster: 64,
    dino_monster: 64,
    giant_scorpion: 60
  };

  function getBiteMaxDist(species, physics) {
    const base = physics && Number.isFinite(physics.biteMaxDist) ? physics.biteMaxDist : DEFAULT_PHYSICS.biteMaxDist;
    if (!species) return base;
    const key = String(species).toLowerCase().trim().replace(/\s+/g, '_');
    const spMax = SPECIES_BITE_MAX_DIST[key];
    return Number.isFinite(spMax) ? Math.max(base, spMax) : base;
  }

  function reachScale(radA, radB) {
    return clamp((radA + radB) / 86, 0.4, 1);
  }

  function mergePhysics(override) {
    const out = { ...DEFAULT_PHYSICS };
    if (override && typeof override === 'object') {
      const src = override.physics && typeof override.physics === 'object' ? override.physics : override;
      for (const k of Object.keys(out)) {
        const v = src[k];
        if (typeof v === 'number' && Number.isFinite(v)) out[k] = v;
      }
    }
    return out;
  }

  function createState() {
    return new Float64Array(S_SIZE);
  }

  function copyState(dst, src) {
    dst.set(src);
    return dst;
  }

  function writeEntity(dst, off, ent, fallbackR) {
    const x = Number.isFinite(ent?.x) ? ent.x : 0;
    const y = Number.isFinite(ent?.y) ? ent.y : 0;
    const ang = Number.isFinite(ent?.angle) ? normAngle(ent.angle) : 0;
    dst[off + EX] = x;
    dst[off + EY] = y;
    dst[off + EVX] = Number.isFinite(ent?.vx) ? ent.vx : 0;
    dst[off + EVY] = Number.isFinite(ent?.vy) ? ent.vy : 0;
    dst[off + EANG] = ang;
    dst[off + EOMG] = Number.isFinite(ent?.angularVel) ? ent.angularVel : 0;
    dst[off + ERAD] = Math.max(8, Number.isFinite(ent?.radius) ? ent.radius : fallbackR);
    dst[off + EHP] = clamp(Number.isFinite(ent?.hp) ? ent.hp : 100, 0, 100);
    dst[off + EWATER] = clamp(Number.isFinite(ent?.water) ? ent.water : 100, 0, 125);
    dst[off + EBST] = Math.max(0, Number.isFinite(ent?.boostTimer) ? ent.boostTimer : (ent?.boosting ? 0.2 : 0));
    dst[off + EBCD] = Math.max(0, Number.isFinite(ent?.boostCd) ? ent.boostCd : 0);
    dst[off + ECOMBO] = Math.max(0, Number.isFinite(ent?.biteCombo) ? ent.biteCombo : 0);
  }

  function packState(p1, p2, arena, physics, out) {
    const phys = physics || DEFAULT_PHYSICS;
    const s = out || new Float64Array(S_SIZE);
    writeEntity(s, P1, p1, phys.defaultEntityRadius);
    writeEntity(s, P2, p2, phys.defaultEntityRadius);
    s[ACX] = Number.isFinite(arena?.cx) ? arena.cx : (s[P1 + EX] + s[P2 + EX]) * 0.5;
    s[ACY] = Number.isFinite(arena?.cy) ? arena.cy : (s[P1 + EY] + s[P2 + EY]) * 0.5;
    s[AR] = Math.max(50, Number.isFinite(arena?.r) ? arena.r : phys.defaultArenaRadius);
    s[ASHRINK] = Math.max(0, Number.isFinite(arena?.shrinkRate) ? arena.shrinkRate : phys.wallShrinkRate);
    s[P1_IFRAME] = Math.max(0, Number.isFinite(p1?.iframe) ? p1.iframe : 0);
    s[P2_IFRAME] = Math.max(0, Number.isFinite(p2?.iframe) ? p2.iframe : 0);
    s[P1_KB] = Math.max(0, Number.isFinite(p1?.kbTimer) ? p1.kbTimer : 0);
    s[P2_KB] = Math.max(0, Number.isFinite(p2?.kbTimer) ? p2.kbTimer : 0);
    return s;
  }

  function unpackEntity(s, off) {
    return {
      x: s[off + EX],
      y: s[off + EY],
      vx: s[off + EVX],
      vy: s[off + EVY],
      angle: s[off + EANG],
      angularVel: s[off + EOMG],
      radius: s[off + ERAD],
      hp: s[off + EHP],
      water: s[off + EWATER],
      boosting: s[off + EBST] > 0,
      boostTimer: s[off + EBST],
      boostCd: s[off + EBCD],
      biteCombo: s[off + ECOMBO]
    };
  }

  function unpackState(s) {
    return {
      p1: unpackEntity(s, P1),
      p2: unpackEntity(s, P2),
      arena: { cx: s[ACX], cy: s[ACY], r: s[AR], shrinkRate: s[ASHRINK] }
    };
  }

  // Геометрия хвоста (совпадает с C7lLomsL.js: tail.x = -size / 2.15).
  function getTailPos(s, off, physics, out) {
    const dist = s[off + ERAD] * physics.tailOffsetRatio;
    const ang = s[off + EANG];
    out.x = s[off + EX] - Math.cos(ang) * dist;
    out.y = s[off + EY] - Math.sin(ang) * dist;
    return out;
  }

  // Укус: нападающий внутри заднего сектора жертвы, смотрит на неё, центры почти совпали.
  function checkTailBite(s, offA, offD, physics) {
    const scale = reachScale(s[offA + ERAD], s[offD + ERAD]) * (physics.biteDistRatio || 1);
    const dx = s[offD + EX] - s[offA + EX];
    const dy = s[offD + EY] - s[offA + EY];
    const d2 = dx * dx + dy * dy;
    const minD = physics.biteMinDist * scale;
    const cap = offA === P1
      ? (Number.isFinite(physics.biteMaxP1) ? physics.biteMaxP1 : physics.biteMaxDist)
      : (Number.isFinite(physics.biteMaxP2) ? physics.biteMaxP2 : physics.biteMaxDist);
    const maxD = cap * scale;
    if (d2 > maxD * maxD || d2 < minD * minD) return false;
    const toD = Math.atan2(dy, dx);
    return Math.abs(angleDiff(toD, s[offD + EANG])) <= physics.biteArcRad
      && Math.abs(angleDiff(toD, s[offA + EANG])) <= physics.mouthArcRad;
  }

  // Морда поворачивается к курсору с затуханием, а тяга направлена сразу на курсор, не на морду.
  function stepEntity(s, off, cursorAngle, wantBoost, dt, physics, throttle, kbLeft) {
    let boosted = false;
    let boostTimer = s[off + EBST];
    let boostCd = s[off + EBCD];
    let water = s[off + EWATER];
    let omega = s[off + EOMG];
    let vx = s[off + EVX];
    let vy = s[off + EVY];

    if (boostCd > 0) boostCd = Math.max(0, boostCd - dt);
    if (boostTimer > 0) boostTimer = Math.max(0, boostTimer - dt);
    if (wantBoost && boostCd <= 1e-6 && water >= physics.boostWaterCost) {
      boostTimer = physics.boostDurationSec;
      boostCd = physics.boostCdSec;
      water -= physics.boostWaterCost;
      boosted = true;
    } else if (physics.waterRegenPerSec > 0 && water < 100) {
      water = Math.min(100, water + physics.waterRegenPerSec * dt);
    }

    const cAng = Number.isFinite(cursorAngle) ? cursorAngle : s[off + EANG];
    const err = angleDiff(cAng, s[off + EANG]);
    const wantOmega = clamp(err * physics.turnGain, -physics.maxTurnRate, physics.maxTurnRate);
    const maxDw = physics.turnAccel * dt;
    omega += clamp(wantOmega - omega, -maxDw, maxDw);

    const thr = Number.isFinite(throttle) ? clamp(throttle, 0, 1) : 1;
    const dirX = Math.cos(cAng);
    const dirY = Math.sin(cAng);
    if (kbLeft > 0) {
      // Отскок после укуса: курсор не управляет ходом.
    } else if (boosted || boostTimer > 0) {
      vx = dirX * physics.baseSpeed * physics.boostMul;
      vy = dirY * physics.baseSpeed * physics.boostMul;
    } else {
      const k = 1 - Math.exp(-physics.velGain * dt);
      vx += (dirX * physics.baseSpeed * thr - vx) * k;
      vy += (dirY * physics.baseSpeed * thr - vy) * k;
    }

    s[off + EX] += vx * dt;
    s[off + EY] += vy * dt;
    s[off + EVX] = vx;
    s[off + EVY] = vy;
    s[off + EANG] = normAngle(s[off + EANG] + omega * dt);
    s[off + EOMG] = omega;
    s[off + EWATER] = water;
    s[off + EBST] = boostTimer;
    s[off + EBCD] = boostCd;
    if (physics.hpRegenPerSec > 0 && s[off + EHP] > 0) s[off + EHP] = Math.min(100, s[off + EHP] + physics.hpRegenPerSec * dt);
    return boosted;
  }

  function resolveCursorAngle(s, off, act) {
    if (!act) return s[off + EANG];
    if (Number.isFinite(act.cursorAngle)) return act.cursorAngle;
    if (Number.isFinite(act.angle)) return act.angle;
    // Обратная совместимость со старым { turn } форматом.
    const t = Number(act.turn) || 0;
    return normAngle(s[off + EANG] + clamp(t, -1, 1) * 1.6);
  }

  function stepWall(s, off, cx, cy, r, dt, phys) {
    const dx = s[off + EX] - cx;
    const dy = s[off + EY] - cy;
    const d = Math.sqrt(dx * dx + dy * dy);
    if (d <= r - s[off + ERAD] * phys.wallBurnRatio) return false;
    s[off + EHP] = Math.max(0, s[off + EHP] - phys.wallDamagePerSec * dt);
    const lim = r + s[off + ERAD] * 0.3;
    if (d > lim) {
      s[off + EX] = cx + dx * lim / d;
      s[off + EY] = cy + dy * lim / d;
    }
    return true;
  }

  function applyBite(s, a, d, aKb, dKb, dImm, phys) {
    const dx = s[d + EX] - s[a + EX];
    const dy = s[d + EY] - s[a + EY];
    const len = Math.sqrt(dx * dx + dy * dy) || 1;
    s[d + EHP] = Math.max(0, s[d + EHP] - phys.biteDamage - Math.min(5, s[a + ECOMBO]) * phys.comboBonusPerStack);
    s[a + ECOMBO] = Math.min(7, s[a + ECOMBO] + 1);
    s[d + ECOMBO] = 0;
    s[a + EWATER] = Math.min(100, s[a + EWATER] + phys.biteWaterGain);
    if (phys.victimWaterLoss > 0) s[d + EWATER] = Math.max(0, s[d + EWATER] - phys.victimWaterLoss);
    s[dImm] = phys.biteCdSec;
    s[a + EVX] = -dx / len * phys.knockbackSpeed;
    s[a + EVY] = -dy / len * phys.knockbackSpeed;
    s[d + EVX] = dx / len * phys.victimKnockback;
    s[d + EVY] = dy / len * phys.victimKnockback;
    s[a + EBST] = 0;
    s[aKb] = phys.knockbackDurSec;
    s[dKb] = phys.knockbackDurSec;
  }

  // Быстрый шаг арены. Принимает action = { cursorAngle (или angle), throttle, boost } либо legacy { turn, throttle, boost }.
  function stepArena(state, actionP1, actionP2, dt, physics, out) {
    const phys = physics || DEFAULT_PHYSICS;
    let s;
    const isFlat = state instanceof Float64Array;
    if (isFlat) {
      s = out && out !== state ? (out.set(state), out) : (out || state);
    } else {
      s = packState(state.p1, state.p2, state.arena, phys, out);
    }

    const c1 = resolveCursorAngle(s, P1, actionP1);
    const b1 = actionP1 ? Boolean(actionP1.boost) : false;
    const th1 = actionP1 && Number.isFinite(actionP1.throttle) ? actionP1.throttle : 1.0;
    const c2 = resolveCursorAngle(s, P2, actionP2);
    const b2 = actionP2 ? Boolean(actionP2.boost) : false;
    const th2 = actionP2 && Number.isFinite(actionP2.throttle) ? actionP2.throttle : 1.0;

    let flags = 0;
    if (stepEntity(s, P1, c1, b1, dt, phys, th1, s[P1_KB])) flags |= EV_P1_BOOSTED;
    if (stepEntity(s, P2, c2, b2, dt, phys, th2, s[P2_KB])) flags |= EV_P2_BOOSTED;

    // Реальный свободный зазор до стены (работает на 186.5/43 и BD 236.5/80).
    // Свободное перекрытие корпусов (упругого отталкивания нет).
    if (s[P1_IFRAME] > 0) s[P1_IFRAME] = Math.max(0, s[P1_IFRAME] - dt);
    if (s[P2_IFRAME] > 0) s[P2_IFRAME] = Math.max(0, s[P2_IFRAME] - dt);
    if (s[P1_KB] > 0) s[P1_KB] = Math.max(0, s[P1_KB] - dt);
    if (s[P2_KB] > 0) s[P2_KB] = Math.max(0, s[P2_KB] - dt);

    // Сужение кольца арены.
    const cx = s[ACX];
    const cy = s[ACY];
    const r = Math.max(50, s[AR] - s[ASHRINK] * dt);
    s[AR] = r;

    if (stepWall(s, P1, cx, cy, r, dt, phys)) flags |= EV_P1_WALL;
    if (stepWall(s, P2, cx, cy, r, dt, phys)) flags |= EV_P2_WALL;

    // Оба укуса проверяем до применения: взаимный укус возможен.
    const bite12 = s[P2_IFRAME] <= 1e-6 && checkTailBite(s, P1, P2, phys);
    const bite21 = s[P1_IFRAME] <= 1e-6 && checkTailBite(s, P2, P1, phys);
    if (bite12) { flags |= EV_P1_BIT_P2; applyBite(s, P1, P2, P1_KB, P2_KB, P2_IFRAME, phys); }
    if (bite21) { flags |= EV_P2_BIT_P1; applyBite(s, P2, P1, P2_KB, P1_KB, P1_IFRAME, phys); }

    if (isFlat) return flags;
    // Объектный режим (для тестов/удобных вызовов).
    state.p1 = unpackEntity(s, P1);
    state.p2 = unpackEntity(s, P2);
    state.arena.r = s[AR];
    state.events = flags;
    return state;
  }

  function freeWallGap(s, off) {
    const dx = s[off + EX] - s[ACX];
    const dy = s[off + EY] - s[ACY];
    const d = Math.sqrt(dx * dx + dy * dy);
    return s[AR] - s[off + ERAD] - d;
  }

  return {
    S_SIZE, P1, P2,
    EX, EY, EVX, EVY, EANG, EOMG, ERAD, EHP, EWATER, EBST, EBCD, ECOMBO,
    ACX, ACY, AR, ASHRINK, P1_IFRAME, P2_IFRAME, P1_KB, P2_KB,
    EV_P1_BIT_P2, EV_P2_BIT_P1, EV_P1_WALL, EV_P2_WALL, EV_P1_BOOSTED, EV_P2_BOOSTED,
    DEFAULT_PHYSICS, SPECIES_BITE_MAX_DIST, getBiteMaxDist,
    normAngle, angleDiff, clamp, reachScale, mergePhysics, freeWallGap,
    createState, copyState, packState, unpackState, getTailPos, checkTailBite, stepEntity, stepArena
  };
});
