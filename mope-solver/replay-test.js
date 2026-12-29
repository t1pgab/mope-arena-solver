// Замкнутый прогон: мной управляет решатель, соперник идёт по записи и на меня не реагирует.
// bite — окна вокруг реальных укусов (старт за 0.8 с), free — остальные. Формат: [-получил/+нанёс : окон].
// node mope-solver/replay-test.js [--file f.json] [--arena 4806] [--who p1]
'use strict';
const { Phys, Solver, Predictor, loadFights, argValue, findBites } = require('./lib.js');
const W = require('../mope-hud/core/arena-physics.js'); // мир всегда новый, пилот — из MOPE_HUD_DIR
const STEP = 0.05;

const WEIGHTS = argValue('w', '') ? Object.fromEntries(argValue('w').split(',').map((x) => [x.split('=')[0], Number(x.split('=')[1])])) : undefined;
function runWindow(f, who, k0, sec, bites) {
  const op = who === 'p1' ? 'p2' : 'p1'; const fr = f.frames; const t0 = fr[k0].t;
  const phys = W.mergePhysics({}); const mine = Phys.mergePhysics({}); const s = W.createState(); const buf = Phys.createState();
  const imm = (v) => Math.max(0, ...bites.filter((b) => b.victim === v && b.t <= t0).map((b) => 3 - (t0 - b.t) / 1000));
  W.packState({ ...fr[k0][who], iframe: imm(who), boosting: false }, { ...fr[k0][op], iframe: imm(op), boosting: false }, { ...fr[k0].arena, shrinkRate: 0 }, phys, s);
  s[W.ASHRINK] = 0;
  const tr = Predictor.createTracker(); let k = k0; let took = 0; let gave = 0; let pa = NaN; let ps = 0; let pl = 0; let lb = -1e9;
  let cmd = { cursorAngle: fr[k0][who].angle, throttle: 0.5, boost: false }; let next = null;
  for (let i = 0; i < sec / STEP; i++) {
    const t = t0 + i * STEP * 1000;
    while (k + 2 < fr.length && fr[k + 1].t <= t) k++;
    const a = fr[k][op]; const b = fr[k + 1][op]; const u = Math.max(0, Math.min(1, (t - fr[k].t) / Math.max(1, fr[k + 1].t - fr[k].t)));
    const h = Math.max(0.05, (fr[k + 1].t - fr[k].t) / 1000);
    s[W.P2 + W.EX] = a.x + (b.x - a.x) * u; s[W.P2 + W.EY] = a.y + (b.y - a.y) * u; s[W.P2 + W.EANG] = a.angle + W.angleDiff(b.angle, a.angle) * u;
    s[W.P2 + W.EVX] = (b.x - a.x) / h; s[W.P2 + W.EVY] = (b.y - a.y) / h; s[W.P2 + W.EHP] = 100; s[W.P2_KB] = 0.05; // ход задаёт запись
    if (next) { cmd = next; next = null; }
    if (i % 2 === 0) {
      const v = W.unpackState(s); v.arena.id = 'r'; const foe = { ...v.p2, hp: s[W.P2_IFRAME] > 2.9 ? 90 : 100 };
      tr.observe(t, v.p1, foe, v.arena, { phys: mine, rttMs: 60, dispatchMs: 8 });
      const pr = tr.project(t, v.arena, { me: v.p1.water, opp: v.p2.water }, mine, buf);
      const r = Solver.solve(pr.state, { weights: WEIGHTS, physics: { ...mine, turnGain: pr.gain }, solver: { cpuBudgetMs: 1000 }, foeCursor: pr.foeCursor, foeThrottle: pr.foeThrottle, prevAngle: pa, prevTurnSign: ps, prevTurnLock: pl, canBoost: t - lb >= 1500 && v.p1.water > 6 });
      pa = r.angle; if (r.turnSign) ps = r.turnSign; pl = Number.isFinite(r.turnLock) ? r.turnLock : 0; if (r.boost) lb = t;
      next = { cursorAngle: r.angle, throttle: r.throttle, boost: r.boost };
      tr.command(t, { angle: r.angle, throttle: r.throttle, boost: r.boost });
    }
    const ev = W.stepArena(s, cmd, { cursorAngle: s[W.P2 + W.EANG], throttle: 0, boost: false }, STEP, phys, s);
    cmd = { ...cmd, boost: false };
    if (ev & W.EV_P1_BIT_P2) gave++;
    if (ev & W.EV_P2_BIT_P1) took++;
  }
  return [took, gave];
}

const sum = { bite: [0, 0, 0], free: [0, 0, 0] };
const arena = argValue('arena', ''); const only = argValue('who', '');
for (const f of loadFights()) {
  if (f.frames.length < 60 || (arena && f.arenaId !== arena)) continue;
  const bites = findBites(f.frames); const fr = f.frames; const end = fr[fr.length - 1].t;
  const at = (t) => fr.findIndex((x) => x.t >= t);
  for (const who of only ? [only] : ['p1', 'p2']) {
    const jobs = bites.filter((b) => b.t > 1000 && b.t + 700 < end).map((b) => ['bite', at(b.t - 800), 1.5]);
    for (let t = 500; t + 3000 < end; t += 3000) if (!bites.some((b) => b.t > t - 300 && b.t < t + 3000)) jobs.push(['free', at(t), 3]);
    for (const [kind, k0, sec] of jobs) { const [x, y] = runWindow(f, who, k0, sec, bites); sum[kind][0] += x; sum[kind][1] += y; sum[kind][2]++; }
  }
}
console.log(`${arena || 'all'} ${only || 'обе стороны'}: bite[-${sum.bite[0]}/+${sum.bite[1]}:${sum.bite[2]}] free[-${sum.free[0]}/+${sum.free[1]}:${sum.free[2]}]`);
