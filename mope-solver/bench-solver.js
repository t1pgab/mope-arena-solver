// Время решателя на состояниях боя 4806: node --expose-gc mope-solver/bench-solver.js [--ticks 4000]
'use strict';
const { PerformanceObserver } = require('perf_hooks');
const { Phys, Solver, loadFights, argValue } = require('./lib.js');
const ticks = Number(argValue('ticks', 4000));
const f = loadFights().sort((a, b) => b.frames.length - a.frames.length)[0];
const gc = []; const po = new PerformanceObserver((l) => l.getEntries().forEach((e) => gc.push(e.duration))); po.observe({ entryTypes: ['gc'] });
const times = []; let nan = 0; let fallback = 0;
for (let i = 0; i < ticks + 200; i++) {
  const fr = f.frames[i % f.frames.length];
  const t0 = performance.now();
  const r = Solver.solve({ p1: fr.p1, p2: fr.p2, arena: fr.arena }, { canBoost: i % 3 === 0, prevAngle: fr.p1.angle, noRegen: i % 2 === 0 });
  if (i >= 200) times.push(performance.now() - t0);
  if (!Number.isFinite(r.angle) || !Number.isFinite(r.score)) nan++;
  if (r.fallback) fallback++;
}
times.sort((a, b) => a - b);
setTimeout(() => {
  po.disconnect();
  const avg = times.reduce((a, b) => a + b, 0) / times.length;
  console.log(`тиков ${times.length}: avg=${avg.toFixed(2)}мс p95=${times[Math.floor(times.length * 0.95)].toFixed(2)} max=${times[times.length - 1].toFixed(2)}; NaN=${nan} fallback=${fallback}; GC ${gc.length} раз, сумма ${gc.reduce((a, b) => a + b, 0).toFixed(1)}мс, max ${Math.max(0, ...gc).toFixed(2)}мс`);
  process.exitCode = avg < 3.5 && !nan && !fallback ? 0 : 1;
}, 20);
