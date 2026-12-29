// Проверка переработанного 1v1 в открытом мире и неуязвимости к чату (Enter): node mope-solver/test-openworld-chat.js
'use strict';
const fs = require('fs');
const path = require('path');
const { Phys, Solver, Predictor, HUD } = require('./lib.js');
const WC = require(path.join(HUD, 'core/world-combat.js'));

let fail = 0;
const ok = (c, name, info = '') => { if (!c) fail++; console.log(`${c ? 'ok  ' : 'FAIL'} ${name} ${info}`); };
const mkP = (o = {}) => ({ id: '1', species: 'dragon', tier: 15, x: 1000, y: 1000, vx: 0, vy: 0, combatVx: 0, combatVy: 0, angle: 0, angularVel: 0, radius: 43, hp: 100, maxHp: 100, water: 90, maxWater: 100, abilityReady: false, diveReady: false, boosting: false, ...o });

// 1. В режиме 1v1 открытого мира ближний бой идёт через 2-слойный MopeArenaSolver (duel_solver).
{
  const ds = { targetId: '', tracker: null, projBuf: null, prevAngle: NaN, prevTurnSign: 0, prevTurnLock: 0, lastBoostAt: -Infinity, lastAt: 0 };
  const p = mkP({ id: '1', x: 1000, y: 1000, angle: 0, hp: 60 });
  const foe = mkP({ id: '2', x: 1045, y: 1010, angle: Math.PI, hp: 80 });
  const stone = { id: 'hs1', type: 'healing_stone', x: 1120, y: 1000, radius: 30 };
  const r = WC.decide({
    player: p, entities: [foe], terrain: [stone], cfg: { botMode: '1v1', arenaStyle: 'balanced' },
    botMode: '1v1', now: 1000, duelState: ds, solver: Solver, predictor: Predictor, physLib: Phys
  });
  ok(r.active && r.reason === 'duel_solver' && Number.isFinite(r.angle) && ds.targetId === '2',
    '1v1 открытый мир: ближний бой через duel_solver и НЕ убегает к хилу при 60% HP',
    `reason=${r.reason} ph=${r.phase} id=${r.actionId} ang=${r.angle?.toFixed(2)}`);
}

// 2. В 1v1 открытого мира нет отхода к хилу даже при низком HP.
{
  const pLow = mkP({ hp: 30, water: 80 });
  const foeFar = mkP({ id: '2', x: 1180, y: 1000, hp: 90 });
  const stone = { id: 'hs1', type: 'healing_stone', x: 850, y: 1000, radius: 30 };
  const r = WC.decide({ player: pLow, entities: [foeFar], terrain: [stone], cfg: { botMode: '1v1' }, botMode: '1v1', now: 2000, solver: Solver, predictor: Predictor, physLib: Phys, duelState: { targetId: '', tracker: null, projBuf: null, prevAngle: NaN, prevTurnSign: 0, prevTurnLock: 0, lastBoostAt: -Infinity, lastAt: 0 } });
  ok(r.active && r.reason === 'duel_solver', '1v1 не уходит к хилу даже при HP=30%', `reason=${r.reason}`);
}

// 3. Fallback tail_guard (без решателя): честный разворот ±2.95 rad, без буста спиной.
{
  const p = mkP({ x: 1000, y: 1000, angle: 0, hp: 90 });
  const foeBehind = mkP({ id: '2', x: 965, y: 1008, angle: 0, hp: 90 });
  const r = WC.decide({ player: p, entities: [foeBehind], terrain: [], cfg: { botMode: '1v1' }, botMode: '1v1', now: 3000, solver: null });
  const turn = Math.abs(Phys.angleDiff(r.angle, p.angle));
  ok(r.active && r.reason === 'tail_guard' && turn >= 2.8 && r.boost === false,
    'fallback tail_guard разворачивается на ±2.95 rad без буста спиной',
    `reason=${r.reason} turn=${turn.toFixed(2)} boost=${r.boost}`);
}

// 4. В 1v1 открытого мира бот сам не жмёт W, даже если способность готова.
{
  const p = mkP({ x: 1000, y: 1000, angle: 0, abilityReady: true, hp: 20 });
  const foe = mkP({ id: '2', x: 1200, y: 1000, angle: Math.PI, vx: 0, vy: 0 });
  const third = mkP({ id: '3', tier: 16, kind: 'predator', x: 1100, y: 1080 });
  const r = WC.decide({ player: p, entities: [foe, third], terrain: [], cfg: { botMode: '1v1', worldAutoAbility: true }, botMode: '1v1', now: 4000, solver: Solver, predictor: Predictor, physLib: Phys, duelState: { targetId: '', tracker: null, projBuf: null, prevAngle: NaN, prevTurnSign: 0, prevTurnLock: 0, lastBoostAt: -Infinity, lastAt: 0 } });
  ok(r.active && r.ability === false && r.dive === false && r.reason === 'duel_solver',
    '1v1: ability === false, без отхода при низком HP и втором игроке',
    `reason=${r.reason} ab=${r.ability} dive=${r.dive}`);
}

// 5. Игнорирует diving/holeId врагов, находит равного тира T10 и вышестоящий rival.
{
  const p = mkP({ tier: 10, species: 'tiger', x: 1000, y: 1000 });
  const div = mkP({ id: 'd1', tier: 10, x: 1050, y: 1000, diving: true });
  const holed = mkP({ id: 'h1', tier: 10, x: 1060, y: 1000, holeId: '99' });
  const eq = mkP({ id: 'e1', tier: 10, x: 1120, y: 1000 });
  const t = WC.acquireTarget({ player: p, entities: [div, holed, eq], cfg: { botMode: '1v1' }, botMode: '1v1', now: 5000 });
  ok(t && t.ent.id === 'e1', 'acquireTarget выбирает равного T10 и пропускает diving/holeId', `got=${t?.ent?.id}`);
}

// 6. В 1v1 нет отхода ни от добычи, ни от старшего хищника: бой до смерти.
{
  const p = mkP({ hp: 45, tier: 15 });
  const foe = mkP({ id: '2', tier: 15, x: 1050, y: 1000 });
  const prey = mkP({ id: 'm1', kind: 'prey', tier: 1, x: 1040, y: 1020 });
  const rPrey = WC.decide({ player: p, entities: [foe, prey], cfg: { botMode: '1v1' }, botMode: '1v1', now: 6000, solver: Solver, predictor: Predictor, physLib: Phys });
  ok(rPrey.reason === 'duel_solver', 'добыча рядом не вызывает anti_3rd_party', `reason=${rPrey.reason}`);

  const bd = mkP({ id: 'bd', tier: 16, kind: 'predator', x: 1150, y: 1000 });
  const rPred = WC.decide({ player: p, entities: [foe, bd], cfg: { botMode: '1v1' }, botMode: '1v1', now: 6100, solver: Solver, predictor: Predictor, physLib: Phys });
  ok(rPred.reason === 'duel_solver', '1v1 не отходит от старшего хищника, дерётся до смерти', `reason=${rPred.reason}`);
}

// 7. Чат (Enter): typing=true НЕ отменяет руление в открытом мире, но глушит Space/W/X.
{
  const p = mkP({ x: 1000, y: 1000, angle: 0, abilityReady: true, diveReady: true });
  const foe = mkP({ id: '2', x: 1180, y: 1000, angle: Math.PI });
  const r = WC.decide({
    player: p, entities: [foe], cfg: { botMode: '1v1', worldAutoAbility: true, worldAutoDive: true },
    botMode: '1v1', typing: true, now: 7000, solver: Solver, predictor: Predictor, physLib: Phys
  });
  ok(r.active && Number.isFinite(r.angle) && r.boost === false && r.ability === false && r.dive === false,
    'typing=true: руление активно, boost/ability/dive заглушены',
    `active=${r.active} bst=${r.boost} ab=${r.ability} dive=${r.dive}`);
}

// 8. Проверка связки в hud.js, adapter.js, automation.js, telemetry.js.
{
  const hud = fs.readFileSync(path.join(HUD, 'hud.js'), 'utf8');
  const adp = fs.readFileSync(path.join(HUD, 'adapter.js'), 'utf8');
  const auto = fs.readFileSync(path.join(HUD, 'automation.js'), 'utf8');
  const tel = fs.readFileSync(path.join(HUD, 'telemetry.js'), 'utf8');

  ok(!/return\s+'чат'/.test(hud) && !/return\s+'ввод текста'/.test(hud) && /isUserTyping\(/.test(hud),
    'hud.js не ставит бота на паузу при открытом чате / вводе текста');
  ok(/isTypingFocused\(/.test(adp) && /if \(isTypingFocused\(\)\) return Promise\.resolve/.test(adp),
    'adapter.js глушит клавиши (Space/W/X/Digit), пока фокус в чате');
  ok(!/if \(!inArena && WC && cfg\.botMode !== '1v1'\)/.test(auto) && /cfg\.botMode === '1v1'/.test(auto) && !/arenaBlocked = inArena && \(pauseReason === 'чат'/.test(auto),
    'automation.js включает 1v1 в открытом мире и не блокирует арену чатом');
  ok(/combatVx:\s*e\.combatVx/.test(tel) && /diving:\s*Boolean\(e\.diving\)/.test(tel) && /holeId:\s*e\.holeId/.test(tel),
    'telemetry.js отдаёт combatVx/combatVy/diving/holeId для животных');
}

// 9. Живая дуэль MopeWorldCombat (botMode='1v1') без стен против scripted merlock (12 боёв, со сменой сторон).
{
  const { scripted } = require('./duel-sim.js');
  const phys = Phys.mergePhysics({ wallShrinkRate: 0, wallDamagePerSec: 0 });
  let w = 0; let l = 0; let d = 0; let b1 = 0; let b2 = 0;
  for (let i = 0; i < 12; i++) {
    const rng = Solver.createRng(991 + (i >> 1) * 7919);
    const s = Phys.packState(
      { x: -120, y: 0, angle: 0, radius: 43, hp: 100, water: 100 },
      { x: 120, y: 0, angle: Math.PI, radius: 43, hp: 100, water: 100 },
      { cx: 0, cy: 0, r: 900, shrinkRate: 0 }, phys, Phys.createState()
    );
    const ds = { targetId: '', tracker: null, projBuf: null, prevAngle: NaN, prevTurnSign: 0, prevTurnLock: 0, lastBoostAt: -Infinity, lastAt: 0 };
    const swap = i % 2 === 1;
    const foeFn = scripted('merlock', swap ? 'p1' : 'p2', rng, true);
    let c1 = { cursorAngle: 0, throttle: 0.5, boost: false };
    let c2 = { cursorAngle: Math.PI, throttle: 0.5, boost: false };
    for (let step = 0; step < 60 / 0.05; step++) {
      const now = step * 50;
      if (step % 2 === 0) {
        const u = Phys.unpackState(s);
        const me = swap ? { ...u.p2, id: '1', tier: 15, species: 'dragon', maxHp: 100, maxWater: 100 } : { ...u.p1, id: '1', tier: 15, species: 'dragon', maxHp: 100, maxWater: 100 };
        const op = swap ? { ...u.p1, id: '2', tier: 15, species: 'dragon', maxHp: 100, maxWater: 100 } : { ...u.p2, id: '2', tier: 15, species: 'dragon', maxHp: 100, maxWater: 100 };
        const r = WC.decide({ player: me, entities: [op], terrain: [], cfg: { botMode: '1v1', worldAutoAbility: false }, botMode: '1v1', now, duelState: ds, solver: Solver, predictor: Predictor, physLib: Phys });
        const wcCmd = { cursorAngle: r.angle, throttle: r.throttle, boost: r.boost };
        const fc = foeFn(now, { p1: u.p1, p2: u.p2, arena: { cx: 0, cy: 0, r: 900 } });
        c1 = swap ? fc : wcCmd; c2 = swap ? wcCmd : fc;
      }
      const ev = Phys.stepArena(s, c1, c2, 0.05, phys, s);
      c1 = { ...c1, boost: false }; c2 = { ...c2, boost: false };
      if (ev & Phys.EV_P1_BIT_P2) { if (swap) b2++; else b1++; }
      if (ev & Phys.EV_P2_BIT_P1) { if (swap) b1++; else b2++; }
      if (s[Phys.P1 + Phys.EHP] <= 0 || s[Phys.P2 + Phys.EHP] <= 0) break;
    }
    const df = swap ? (s[Phys.P2 + Phys.EHP] - s[Phys.P1 + Phys.EHP]) : (s[Phys.P1 + Phys.EHP] - s[Phys.P2 + Phys.EHP]);
    if (Math.abs(df) < 3) d++; else if (df > 0) w++; else l++;
  }
  ok(w >= 9 && l === 0, 'открытый мир 1v1 (MopeWorldCombat) побеждает merlock без стен', `${w}-${l}-${d}, укусы ${b1}:${b2}`);
}

{
  const cfgSrc = fs.readFileSync(path.join(HUD, 'config.js'), 'utf8');
  const autoSrc = fs.readFileSync(path.join(HUD, 'automation.js'), 'utf8');
  const guardSrc = fs.readFileSync(path.join(HUD, 'core/spatial-guard.js'), 'utf8');
  ok(!cfgSrc.includes('autoSpitWater') && !autoSrc.includes('WATER_SPIT') && !autoSrc.includes('pickWaterSpitTarget'),
    'полив вырезан из config.js и automation.js');
  ok(cfgSrc.includes("evolutionPath: 'own_biome'") && cfgSrc.includes("afk: 'АФК'") && !cfgSrc.includes('desert_speedrun'),
    'evolutionPath только own_biome/adaptive, режим АФК есть');
  ok(/lavaType && mob\.lavaSafe/.test(guardSrc) && /cactus_small/.test(guardSrc),
    'spatial-guard пропускает лаву при lavaSafe и cactus_small при allowCactus');
}

console.log(`TOTAL_FAIL=${fail}`);
process.exitCode = fail ? 1 : 0;
