// Дуэли на измеренной физике. Мир один для всех, пилоты берут решатель из своей папки, поэтому версии сравнимы.
// node mope-solver/duel-sim.js --scen normal|r85|big|bd80|overtime|noregen|ptero|bignoregen [--foe trickster|rush|whip|sharp|merlock|feinter|old|mirror] [--fights 6] [--seed 1]
// Парный турнир: node mope-solver/duel-sim.js --paired --old <папка mope-hud> [--fights 120] [--only r85,overtime] [--lag 60] [--seed 1]
// MOPE_HUD_DIR — версия пилота; --old <папка mope-hud> — соперник old/mirror.
'use strict';
const path = require('path');
const { Phys: World, argValue } = require('./lib.js');
const NEW_WORLD = require('../mope-hud/core/arena-physics.js');
const load = (d) => ({ P: require(path.resolve(d, 'core/arena-physics.js')), S: require(path.resolve(d, 'core/arena-solver.js')), T: require(path.resolve(d, 'core/predictor.js')) });
const W = NEW_WORLD;
const STEP = 0.05;

function pilot(kit, side, sc) {
  const tr = kit.T.createTracker(); const buf = kit.P.createState(); const phys = kit.P.mergePhysics({});
  const prof = kit.S.createOppProfiler ? kit.S.createOppProfiler() : null;
  const weights = kit.w; let pa = NaN; let ps = 0; let pl = 0; let lb = -1e9;
  return (now, view) => {
    const me = view[side]; const foe = view[side === 'p1' ? 'p2' : 'p1'];
    tr.observe(now, me, foe, view.arena, { phys, rttMs: 60, dispatchMs: 8, elapsedSec: sc.overtime ? 330 + now / 1000 : now / 1000 });
    const pr = tr.project(now, view.arena, { me: me.water, opp: foe.water }, phys, buf);
    const oppProfile = prof ? prof.update(now, me, foe, view.arena) : null;
    const r = kit.S.solve(pr.state, { weights, physics: { ...phys, turnGain: pr.gain }, solver: { cpuBudgetMs: 1000 }, foeCursor: pr.foeCursor, foeThrottle: pr.foeThrottle,
      prevAngle: pa, prevTurnSign: ps, prevTurnLock: pl, noRegen: Boolean(sc.species), species: sc.species || '', oppSpecies: sc.oppSpecies || '', oppProfile, nowMs: now, overtime: Boolean(pr.overtime || sc.overtime), canBoost: now - lb >= 1500 && me.water > 6 });
    pa = r.angle; if (r.turnSign) ps = r.turnSign; pl = Number.isFinite(r.turnLock) ? r.turnLock : 0; if (r.boost) lb = now;
    const c = { cursorAngle: r.angle, throttle: r.throttle, boost: r.boost };
    tr.command(now, { angle: r.angle, throttle: r.throttle, boost: r.boost });
    return c;
  };
}

// Простые и про-архетипы соперников.
// Сильный пассивный топ: защитный решатель (высокий care/worst + контроль центра и терпение на чужом щите).
function passiveTopPilot(kit, side, sc) {
  const tr = kit.T.createTracker(); const buf = kit.P.createState(); const phys = kit.P.mergePhysics({});
  const weights = { ...kit.S.PRESETS.defensive, care: 1.85, worst: 0.68, center: 1.4, boost: 0.85 };
  let pa = NaN; let ps = 0; let pl = 0; let lb = -1e9;
  return (now, view) => {
    const me = view[side]; const foe = view[side === 'p1' ? 'p2' : 'p1'];
    tr.observe(now, me, foe, view.arena, { phys, rttMs: 40, dispatchMs: 5, elapsedSec: sc.overtime ? 330 + now / 1000 : now / 1000 });
    const pr = tr.project(now, view.arena, { me: me.water, opp: foe.water }, phys, buf);
    const r = kit.S.solve(pr.state, { weights, physics: { ...phys, turnGain: pr.gain }, solver: { cpuBudgetMs: 1000 }, foeCursor: pr.foeCursor, foeThrottle: pr.foeThrottle,
      prevAngle: pa, prevTurnSign: ps, prevTurnLock: pl, noRegen: Boolean(sc.species), species: sc.species || '', overtime: Boolean(pr.overtime || sc.overtime), canBoost: now - lb >= 1500 && me.water > 8 });
    pa = r.angle; if (r.turnSign) ps = r.turnSign; pl = Number.isFinite(r.turnLock) ? r.turnLock : 0; if (r.boost) lb = now;
    const c = { cursorAngle: r.angle, throttle: r.throttle, boost: r.boost };
    tr.command(now, { angle: r.angle, throttle: r.throttle, boost: r.boost });
    return c;
  };
}
function scripted(kind, side, rng, sharp) {
  const s = W.createState(); let lb = -1e9; let feintDir = 1; let feintAt = 0;
  return (now, view) => {
    W.packState(view.p1, view.p2, view.arena, W.DEFAULT_PHYSICS, s);
    const [a, b] = side === 'p1' ? [W.P1, W.P2] : [W.P2, W.P1];
    s[a + W.EBCD] = now - lb >= 1500 ? 0 : 1;
    const out = { cursorAngle: 0, throttle: 1, boost: false };
    if (kind === 'merlock') return merlock(s, a, b, rng, out, () => { lb = now; });
    if (kind === 'feinter') {
      if (now - feintAt >= 150) { feintAt = now; feintDir = -feintDir; }
      return feinter(s, a, b, rng, feintDir, out, () => { lb = now; });
    }
    if (kind === 'trickster') return trickster(s, a, b, now, rng, out, () => { lb = now; });
    if (kind === 'passive_top') return passiveTop(s, a, b, now, rng, out, () => { lb = now; });
    NEW_POLICY(kind, s, a, b, out, { angle: 0, throttle: 1 });
    out.cursorAngle += (rng() - 0.5) * (sharp ? 0.08 : 0.4);
    if (out.boost) lb = now;
    return out;
  };
}
// Манера Merlock из боя 3490: медленный ход, доворот 8.5 rad/s на хвост, кемп r=85 и ожидание конца щита.
function merlock(s, a, b, rng, out, boosted) {
  const dx = s[b + W.EX] - s[a + W.EX]; const dy = s[b + W.EY] - s[a + W.EY]; const d = Math.hypot(dx, dy); const to = Math.atan2(dy, dx);
  const tail = Math.atan2(dy - Math.sin(s[b + W.EANG]) * 18, dx - Math.cos(s[b + W.EANG]) * 18);
  const e = W.angleDiff(d < 25 ? to : tail, s[a + W.EANG]);
  const shield = s[b === W.P1 ? W.P1_IFRAME : W.P2_IFRAME];
  out.throttle = 0.4;
  if (Math.abs(e) > 0.45) out.cursorAngle = s[a + W.EANG] + Math.sign(e) * 2.95;
  else if (d > 60 && s[W.AR] < 120) out.cursorAngle = Math.atan2(s[W.ACY] - s[a + W.EY], s[W.ACX] - s[a + W.EX]);
  else { out.cursorAngle = tail; out.throttle = shield > 0.35 && d < 32 ? 0.15 : 0.55; }
  const rear = Math.abs(W.angleDiff(to, s[b + W.EANG]));
  out.boost = shield < 0.2 && rear < 0.85 && Math.abs(e) < 0.6 && d > 25 && d < 62 && s[a + W.EBCD] <= 0 && s[a + W.EWATER] > 6;
  if (out.boost) boosted();
  out.cursorAngle += (rng() - 0.5) * 0.12;
  return out;
}
// Trickster: агрессивный кросс-ап бустом и доворот 8.6 rad/s на будущий хвост.
function trickster(s, a, b, now, rng, out, boosted) {
  const dx = s[b + W.EX] - s[a + W.EX]; const dy = s[b + W.EY] - s[a + W.EY]; const d = Math.hypot(dx, dy); const to = Math.atan2(dy, dx);
  const bAng = s[b + W.EANG] + W.clamp(s[b + W.EOMG], -8.6, 8.6) * 0.12;
  const tx = s[b + W.EX] + s[b + W.EVX] * 0.12 - Math.cos(bAng) * 18;
  const ty = s[b + W.EY] + s[b + W.EVY] * 0.12 - Math.sin(bAng) * 18;
  const toTail = Math.atan2(ty - s[a + W.EY], tx - s[a + W.EX]);
  const e = W.angleDiff(toTail, s[a + W.EANG]);
  const rear = Math.abs(W.angleDiff(to, s[b + W.EANG]));
  const shield = s[b === W.P1 ? W.P1_IFRAME : W.P2_IFRAME];
  if (shield > 0.6 && Math.floor(now / 1200) % 2 === 1 && d < 55) {
    out.cursorAngle = Math.atan2(s[W.ACY] - s[a + W.EY] - dy * 0.4, s[W.ACX] - s[a + W.EX] - dx * 0.4);
    out.throttle = 0.85;
    out.boost = false;
  } else {
    out.cursorAngle = Math.abs(e) > 0.3 ? s[a + W.EANG] + W.clamp(e * 2.8, -2.95, 2.95) : toTail;
    out.throttle = rear < 1.1 ? 1 : (Math.abs(e) > 0.9 ? 0.5 : 0.9);
    out.boost = shield < 0.25 && s[a + W.EBCD] <= 0 && s[a + W.EWATER] > 6 && d > 18 && d < 78 && (rear < 1.3 || Math.abs(e) < 0.85);
  }
  if (out.boost) boosted();
  out.cursorAngle += (rng() - 0.5) * 0.08;
  return out;
}
// Feinter: меняет знак финта каждые ~150 мс в клинче, затем резко бьёт по хвосту.
function feinter(s, a, b, rng, feintDir, out, boosted) {
  const dx = s[b + W.EX] - s[a + W.EX]; const dy = s[b + W.EY] - s[a + W.EY]; const d = Math.hypot(dx, dy); const to = Math.atan2(dy, dx);
  const tail = Math.atan2(dy - Math.sin(s[b + W.EANG]) * 18, dx - Math.cos(s[b + W.EANG]) * 18);
  const rear = Math.abs(W.angleDiff(to, s[b + W.EANG]));
  const shield = s[b === W.P1 ? W.P1_IFRAME : W.P2_IFRAME];
  if (d >= 26 && d <= 68 && rear > 1.0 && shield < 0.5) {
    out.cursorAngle = W.normAngle(s[a + W.EANG] + feintDir * 2.65);
    out.throttle = 0.55;
    out.boost = false;
  } else {
    const e = W.angleDiff(tail, s[a + W.EANG]);
    out.cursorAngle = Math.abs(e) > 0.3 ? s[a + W.EANG] + W.clamp(e * 2.7, -2.95, 2.95) : tail;
    out.throttle = shield > 0.35 && d < 32 ? 0.25 : 0.95;
    out.boost = shield < 0.2 && rear < 1.1 && d > 18 && d < 66 && s[a + W.EBCD] <= 0 && s[a + W.EWATER] > 6;
  }
  if (out.boost) boosted();
  out.cursorAngle += (rng() - 0.5) * 0.1;
  return out;
}
// Passive Top: держит безопасную дистанцию/центр, не лезет в чужой щит, байтом ловит чужой заход и жёстко контрит бустом.
function passiveTop(s, a, b, now, rng, out, boosted) {
  const dx = s[b + W.EX] - s[a + W.EX];
  const dy = s[b + W.EY] - s[a + W.EY];
  const d = Math.hypot(dx, dy) || 1;
  const to = Math.atan2(dy, dx);
  const myAng = s[a + W.EANG];
  const foeAng = s[b + W.EANG];
  const rear = Math.abs(W.angleDiff(to, foeAng)); // < 0.8 => мы со спины врага
  const myBackOpen = Math.abs(W.angleDiff(to, myAng)); // > 1.7 => враг за моей спиной
  const shield = s[b === W.P1 ? W.P1_IFRAME : W.P2_IFRAME];
  const myShield = s[a === W.P1 ? W.P1_IFRAME : W.P2_IFRAME];
  const cx = s[W.ACX] - s[a + W.EX];
  const cy = s[W.ACY] - s[a + W.EY];
  const dc = Math.hypot(cx, cy);
  const toCenter = Math.atan2(cy, cx);
  const safeR = Math.max(12, s[W.AR] - s[a + W.ERAD]);
  const foeSpd = Math.hypot(s[b + W.EVX], s[b + W.EVY]);
  const closing = ((s[b + W.EVX] - s[a + W.EVX]) * (-dx / d) + (s[b + W.EVY] - s[a + W.EVY]) * (-dy / d));
  const bAngLead = foeAng + W.clamp(s[b + W.EOMG], -8.6, 8.6) * 0.13;
  const tx = s[b + W.EX] + s[b + W.EVX] * 0.13 - Math.cos(bAngLead) * 18;
  const ty = s[b + W.EY] + s[b + W.EVY] * 0.13 - Math.sin(bAngLead) * 18;
  const toTail = Math.atan2(ty - s[a + W.EY], tx - s[a + W.EX]);
  const eTail = W.angleDiff(toTail, myAng);
  const eFace = W.angleDiff(to, myAng);

  // 1. Защита спины в клинче — мгновенный снэп 8.6 rad/s без паники.
  if (myShield <= 0.25 && d < 54 && myBackOpen > 1.65) {
    out.cursorAngle = W.normAngle(myAng + Math.sign(eFace || 1) * 2.95);
    out.throttle = dc > safeR * 0.78 ? 0.85 : 0.45;
    out.boost = false;
  // 2. Явное окно контратаки (враг промахнулся/подставил спину или влетает бустом).
  } else if (shield <= 0.22 && (rear < 1.05 || (closing > 35 && d < 66 && Math.abs(eTail) < 1.2))) {
    out.cursorAngle = Math.abs(eTail) > 0.25 ? W.normAngle(myAng + W.clamp(eTail * 2.9, -2.95, 2.95)) : toTail;
    out.throttle = rear < 0.95 ? 1.0 : 0.75;
    out.boost = s[a + W.EBCD] <= 0 && s[a + W.EWATER] > 8 && d > 16 && d < 68 && rear < 1.1 && Math.abs(eTail) < 0.75 && dc < safeR * 0.92;
  // 3. Чужой щит или нейтрал: откат к центру и держание пассивного спейсинга (60..85 px), не лезем первыми.
  } else if (shield > 0.35 || d > 72 || (dc > safeR * 0.72 && d > 42)) {
    const blendX = (dc > safeR * 0.45 ? (cx / (dc || 1)) * 1.15 : 0) + (d < 62 ? (-dx / d) * 0.7 : (dx / d) * 0.25);
    const blendY = (dc > safeR * 0.45 ? (cy / (dc || 1)) * 1.15 : 0) + (d < 62 ? (-dy / d) * 0.7 : (dy / d) * 0.25);
    // Но держим морду в сторону врага (медленный стрейф/пивот, не отворачиваем спину).
    const moveAng = Math.atan2(blendY, blendX);
    if (d < 68 && Math.abs(W.angleDiff(moveAng, to)) > 1.6) {
      out.cursorAngle = W.normAngle(myAng + W.clamp(eFace * 2.4, -2.6, 2.6));
      out.throttle = 0.28;
    } else {
      out.cursorAngle = moveAng;
      out.throttle = dc > safeR * 0.75 ? 0.75 : 0.38;
    }
    out.boost = false;
  // 4. Пассивный байт на средней дистанции (42..72 px): мелкое покачивание, ждём, пока враг сам дёрнется.
  } else {
    const sway = (Math.floor(now / 650) % 2 === 0 ? 1 : -1) * 0.55;
    out.cursorAngle = W.normAngle(to + sway);
    out.throttle = foeSpd > 65 ? 0.55 : 0.30;
    out.boost = false;
  }
  if (out.boost) boosted();
  out.cursorAngle += (rng() - 0.5) * 0.06;
  return out;
}
const NEW_POLICY = require('../mope-hud/core/arena-solver.js').policy;

function duel(seed, sc, p1f, p2f, lagMs) {
  const rng = require('../mope-hud/core/arena-solver.js').createRng(seed * 7919 + 13);
  const R = sc.r || (sc.rad === 80 ? 236.5 : 186.5); const phys = W.mergePhysics({ wallShrinkRate: sc.r ? 0 : 0.3 });
  const a0 = rng() * 6.28; const ent = (an) => ({ x: Math.cos(an) * R * 0.45, y: Math.sin(an) * R * 0.45, angle: an + Math.PI + (rng() - 0.5), radius: sc.rad, hp: 100, water: 100 });
  const s = W.packState(ent(a0), ent(a0 + Math.PI), { cx: 0, cy: 0, r: R, shrinkRate: phys.wallShrinkRate }, phys, W.createState());
  if (sc.r) s[W.ASHRINK] = 0;
  const A = p1f(rng); const B = p2f(rng); const hist = []; const q1 = []; const q2 = []; const res = { b1: 0, b2: 0, boosts: 0, low: 0, wall: 0 };
  const idle = { cursorAngle: a0, throttle: 0, boost: false }; let c1 = idle; let c2 = idle; let nextOtMs = 5000; let otStep = 0;
  const lagSteps = Number.isFinite(lagMs) && lagMs >= 0 ? Math.round(lagMs / (STEP * 1000)) : 1;
  for (let i = 0; i < 90 / STEP; i++) {
    const now = i * STEP * 1000;
    // Овертайм по бою 1751: каждые 5.0с одновременные тики с ростом урона -4 -> -10 HP без комбо/воды/нокбэка.
    if (sc.overtime && now >= nextOtMs) {
      nextOtMs += 5000;
      const baseDmg = Math.min(10, 4 + Math.floor(otStep / 2));
      const dmg1 = Math.min(10, baseDmg + (rng() < 0.35 ? 1 : 0));
      const dmg2 = Math.min(10, Math.max(2, baseDmg - (rng() < 0.35 ? 2 : 0)));
      otStep++;
      s[W.P1 + W.EHP] = Math.max(0, s[W.P1 + W.EHP] - dmg1);
      s[W.P2 + W.EHP] = Math.max(0, s[W.P2 + W.EHP] - dmg2);
    }
    if (i % 2 === 0) {
      const u = W.unpackState(s); u.arena.id = `s${seed}`; hist.push(u);
      q1.push([i + lagSteps, A(now, u)]); q2.push([i + lagSteps, B(now, u)]);
    }
    while (q1.length && q1[0][0] <= i) c1 = q1.shift()[1];
    while (q2.length && q2[0][0] <= i) c2 = q2.shift()[1];
    const w0 = s[W.P1 + W.EWATER];
    const ev = W.stepArena(s, c1, c2, STEP, phys, s);
    c1 = { ...c1, boost: false }; c2 = { ...c2, boost: false };
    if (ev & W.EV_P1_BIT_P2) res.b1++;
    if (ev & W.EV_P2_BIT_P1) res.b2++;
    if (ev & W.EV_P1_WALL) res.wall += STEP;
    if (ev & W.EV_P1_BOOSTED) { res.boosts++; if (w0 < 65) res.low++; }
    if (s[W.P1 + W.EHP] <= 0 || s[W.P2 + W.EHP] <= 0) break;
  }
  res.hp1 = s[W.P1 + W.EHP]; res.hp2 = s[W.P2 + W.EHP]; res.water = s[W.P1 + W.EWATER];
  return res;
}

const SC = {
  normal: { rad: 43 },
  r85: { rad: 43, r: 85 },
  big: { rad: 80 },
  bd80: { rad: 80, r: 236.5 },
  overtime: { rad: 43, r: 85, overtime: true },
  ptero85: { rad: 43, r: 85, species: 'pterodactyl', overtime: true },
  noregen: { rad: 43, species: 'phoenix' },
  ptero: { rad: 43, species: 'pterodactyl' },
  bignoregen: { rad: 80, species: 'phoenix' }
};
const scen = argValue('scen', 'normal'); const foe = argValue('foe', 'trickster');
const n = Number(argValue('fights', 6)); const seed0 = Number(argValue('seed', 1));
const lagArg = argValue('lag', '');
const lagMs = lagArg !== '' ? Number(lagArg) : NaN;
const onlyList = argValue('only', '').split(',').map((s) => s.trim()).filter(Boolean);
const paired = process.argv.includes('--paired');
const me = load(process.env.MOPE_HUD_DIR || path.join(__dirname, '../mope-hud'));
if (argValue('w', '')) me.w = Object.fromEntries(argValue('w').split(',').map((x) => [x.split('=')[0], Number(x.split('=')[1])]));
function runSeries(scName, sc, foeName, count, baseSeed, oldKit) {
  const T = { w: 0, l: 0, d: 0, b1: 0, b2: 0, boosts: 0, low: 0, wall: 0, water: 0 };
  for (let i = 0; i < count; i++) {
    const swap = i % 2 === 1;
    const mine = (side) => () => pilot(me, side, sc);
    const his = (side) => (rng) => (foeName === 'old' ? pilot(oldKit, side, sc) : foeName === 'mirror' ? pilot(me, side, sc) : foeName === 'passive_top' ? passiveTopPilot(oldKit || me, side, sc) : scripted(foeName === 'sharp' ? 'whip' : foeName, side, rng, foeName === 'sharp'));
    const seed = baseSeed + (i >> 1);
    let r = swap ? duel(seed, sc, his('p1'), mine('p2'), lagMs) : duel(seed, sc, mine('p1'), his('p2'), lagMs);
    if (swap) r = { ...r, b1: r.b2, b2: r.b1, hp1: r.hp2, hp2: r.hp1, boosts: 0, low: 0, wall: 0, water: 0 };
    const df = r.hp1 - r.hp2;
    if (Math.abs(df) < 3) T.d++; else if (df > 0) T.w++; else T.l++;
    for (const k of ['b1', 'b2', 'boosts', 'low', 'wall', 'water']) T[k] += r[k];
  }
  const h = Math.max(1, Math.ceil(count / 2));
  const lagTag = Number.isFinite(lagMs) ? ` [lag=${lagMs}мс]` : '';
  console.log(`${scName}/${foeName}${lagTag}: победы ${T.w}-${T.l}-${T.d}  укусы ${T.b1}:${T.b2}  рывков/бой ${(T.boosts / h).toFixed(1)}  ниже 65: ${(T.low / h).toFixed(1)}  огонь ${(T.wall / h).toFixed(1)}с  вода ${(T.water / h).toFixed(0)}`);
  return T;
}
if (require.main === module) {
  if (paired) {
    const oldKit = load(argValue('old'));
    const full = [['normal', SC.normal], ['r85', SC.r85], ['bd80', SC.bd80], ['overtime', SC.overtime], ['ptero85', SC.ptero85], ['noregen', SC.noregen]];
    const suite = onlyList.length ? full.filter(([sn]) => onlyList.includes(sn)) : full;
    const per = Math.max(2, Math.ceil(n / Math.max(1, suite.length) / 2) * 2);
    const tot = { w: 0, l: 0, d: 0, b1: 0, b2: 0 };
    suite.forEach(([sn, scObj], idx) => {
      const r = runSeries(sn, scObj, 'old', per, seed0 + idx * 1000, oldKit);
      for (const k of ['w', 'l', 'd', 'b1', 'b2']) tot[k] += r[k];
    });
    const played = tot.w + tot.l;
    console.log(`PAIRED TOTAL (${tot.w + tot.l + tot.d}): ${tot.w}-${tot.l}-${tot.d}  win%=${played ? ((100 * tot.w) / played).toFixed(1) : '—'}%  укусы ${tot.b1}:${tot.b2}`);
  } else {
    runSeries(scen, SC[scen], foe, n, seed0, foe === 'old' ? load(argValue('old')) : null);
  }
}
module.exports = { SC, duel, pilot, scripted, load };
void World;
