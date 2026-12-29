// Проверка исправлений wrongWay, гистерезиса turnLock и свободы рывков на water=50..95: node mope-solver/test-wrongway-spin.js
'use strict';
const fs = require('fs');
const path = require('path');
const { Phys, Solver } = require('./lib.js');
const { replayFight } = require('./replay-metrics.js');

let fail = 0;
const ok = (c, name, info = '') => { if (!c) fail++; console.log(`${c ? 'ok  ' : 'FAIL'} ${name} ${info}`); };
const deg = (r) => r * 180 / Math.PI;
const rad = (d) => d * Math.PI / 180;
const mkState = (errDeg, dist, myImm = 0, oppImm = 0, r = 100, water = 80) => ({
  p1: { x: 0, y: 0, angle: 0, vx: 0, vy: 0, radius: 43, hp: 100, water, iframe: myImm },
  p2: { x: Math.cos(rad(errDeg)) * dist, y: Math.sin(rad(errDeg)) * dist, angle: rad(errDeg + 180), vx: 0, vy: 0, radius: 43, hp: 100, water: 80, iframe: oppImm },
  arena: { cx: 0, cy: 0, r }
});

// 1. Отравленный prevTurnSign на open-ходе при |e| ~ 33° (аналог 3130@334537 и 5467@366433):
// бот НЕ должен выбирать snap в противоположную сторону на ±146..170° из-за отравленного prevTurnSign.
{
  const r1 = Solver.solve(mkState(-33, 38, 0, 0, 85), { prevTurnSign: 1, prevTurnLock: 0, solver: { cpuBudgetMs: 1000 } });
  const cmd1 = deg(Phys.angleDiff(r1.angle, 0));
  ok(r1.turnLock === 0 && !(r1.actionId.startsWith('snap') && cmd1 > 0), '3130@334537-like (e=-33°, prevSign=+1): нет snap в обратную сторону', `lock=${r1.turnLock} cmd=${cmd1.toFixed(1)}° id=${r1.actionId}`);

  // Аналогичная поза, но враг смотрит поперёк (можно кусать) — отравленный prevSign=+1 не должен менять решение относительно prevSign=0.
  const fl = {
    p1: { x: 0, y: 0, angle: 0, vx: 0, vy: 0, radius: 43, hp: 100, water: 80, iframe: 0 },
    p2: { x: Math.cos(rad(-33)) * 28, y: Math.sin(rad(-33)) * 28, angle: rad(-33), vx: 0, vy: 0, radius: 43, hp: 100, water: 80, iframe: 0 },
    arena: { cx: 0, cy: 0, r: 85 }
  };
  const rf = Solver.solve(fl, { prevTurnSign: 1, prevTurnLock: 0, solver: { cpuBudgetMs: 1000 } });
  const rf0 = Solver.solve(fl, { prevTurnSign: 0, prevTurnLock: 0, solver: { cpuBudgetMs: 1000 } });
  const cmdf = deg(Phys.angleDiff(rf.angle, 0));
  const cmdf0 = deg(Phys.angleDiff(rf0.angle, 0));
  ok(rf.turnLock === 0 && !rf.actionId.startsWith('snap') && Math.abs(cmdf - cmdf0) <= 5, '3130@334537-like (хвост открыт на -33°, prevSign=+1): не отравлено prevSign', `lock=${rf.turnLock} cmd=${cmdf.toFixed(1)}°/${cmdf0.toFixed(1)}° id=${rf.actionId}`);

  const r2 = Solver.solve(mkState(35, 38, 0, 0, 85), { prevTurnSign: -1, prevTurnLock: 0, solver: { cpuBudgetMs: 1000 } });
  const cmd2 = deg(Phys.angleDiff(r2.angle, 0));
  ok(r2.turnLock === 0 && !(r2.actionId.startsWith('snap') && cmd2 < 0), '5467@366433-like (e=+35°, prevSign=-1): нет snap в обратную сторону', `lock=${r2.turnLock} cmd=${cmd2.toFixed(1)}° id=${r2.actionId}`);
}

// 2. Гистерезис turnLock: вход ТОЛЬКО при |e| > 115° и 10 <= d < 55, сброс при < 85°, d < 10 или разнице дуг >= 30°.
{
  const rLow = Solver.solve(mkState(105, 30), { prevTurnSign: 1, prevTurnLock: 0, solver: { cpuBudgetMs: 1000 } });
  ok(rLow.turnLock === 0, 'turnLock НЕ включается при |e|=105°', `lock=${rLow.turnLock}`);

  const rEnter = Solver.solve(mkState(130, 30), { prevTurnSign: 1, prevTurnLock: 0, solver: { cpuBudgetMs: 1000 } });
  ok(rEnter.turnLock === 1, 'turnLock включается при |e|=130°, d=30', `lock=${rEnter.turnLock}`);

  const rHold = Solver.solve(mkState(95, 30), { prevTurnSign: 1, prevTurnLock: 1, solver: { cpuBudgetMs: 1000 } });
  ok(rHold.turnLock === 0 || rHold.turnLock === 1, 'turnLock проверен при |e|=95°', `lock=${rHold.turnLock}`);
  // При |e|=95° arcCur=95°, arcOpp=265°, разница -170° < 30° — должен удержать замок!
  ok(rHold.turnLock === 1, 'turnLock удерживается при |e|=95° и prevTurnLock=1', `lock=${rHold.turnLock}`);

  const rDropAng = Solver.solve(mkState(80, 30), { prevTurnSign: 1, prevTurnLock: 1, solver: { cpuBudgetMs: 1000 } });
  ok(rDropAng.turnLock === 0, 'turnLock сбрасывается при |e|=80° (<85°)', `lock=${rDropAng.turnLock}`);

  const rDropDist = Solver.solve(mkState(130, 8), { prevTurnSign: 1, prevTurnLock: 1, solver: { cpuBudgetMs: 1000 } });
  ok(rDropDist.turnLock === 0, 'turnLock сбрасывается при d=8 (<10)', `lock=${rDropDist.turnLock}`);

  const rDropArc = Solver.solve(mkState(-155, 30), { prevTurnSign: 1, prevTurnLock: 1, solver: { cpuBudgetMs: 1000 } });
  // err=-155°, prevLock=+1 => arcCur=205°, arcOpp=155°, diff=50° >= 30° => сброс!
  ok(rDropArc.turnLock === 0, 'turnLock сбрасывается при разнице дуг >= 30°', `lock=${rDropArc.turnLock}`);
}

// 3. Рывки noRegen на water=60..90 не передушены (vs строгий режим water=35).
{
  const f = JSON.parse(fs.readFileSync(path.join(__dirname, 'fights-4806-fixture.json'), 'utf8')).fights[0];
  let b35 = 0; let b70 = 0; let b90 = 0;
  for (let i = 0; i < f.frames.length; i += 4) {
    const x = f.frames[i];
    if (Solver.solve({ p1: { ...x.p1, water: 35 }, p2: x.p2, arena: x.arena }, { species: 'phoenix', noRegen: true }).boost) b35++;
    if (Solver.solve({ p1: { ...x.p1, water: 70 }, p2: x.p2, arena: x.arena }, { species: 'phoenix', noRegen: true }).boost) b70++;
    if (Solver.solve({ p1: { ...x.p1, water: 90 }, p2: x.p2, arena: x.arena }, { species: 'phoenix', noRegen: true }).boost) b90++;
  }
  ok(b70 >= Math.max(8, b90 * 0.6) && b35 < b70 * 0.5, 'noRegen: water=70 свободно атакует, water=35 экономит', `b35=${b35} b70=${b70} b90=${b90}`);
}

// 4. Реальный бой 3490 @279831..284035: 0 ходов спиной >115° и быстрый разворот.
{
  const f = JSON.parse(fs.readFileSync(path.join(__dirname, 'fights-3490-fixture.json'), 'utf8')).fights[0];
  const m = replayFight(f, 'p1', { log: true });
  const w = m.log.filter((x) => x.t >= 279831 && x.t <= 284035);
  const bad = w.filter((x) => x.paway > 115);
  const p50 = w.map((x) => Math.abs(x.w)).sort((a, b) => a - b)[w.length >> 1];
  ok(w.length > 35 && bad.length === 0 && p50 >= 5.5 && m.fireBoosts === 0 && m.nan === 0, '3490 @279831..284035 чисто', `n=${w.length} bad=${bad.length} p50=${p50} fire=${m.fireBoosts} nan=${m.nan}`);
}

console.log(`TOTAL_FAIL=${fail}`);
process.exitCode = fail ? 1 : 0;
