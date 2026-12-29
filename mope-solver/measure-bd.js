// Замер по записям: дистанция укуса, расход и прирост воды, частота рывков, скорости для rad=43 и rad=80.
// node mope-solver/measure-bd.js [--file fights-xxx.json]
'use strict';
const { Phys, loadFights, findBites, boostStarts, pct, r1, stat } = require('./lib.js');

const fights = loadFights();
const byRad = { 43: { before: [], at: [], back: [], mouth: [] }, 80: { before: [], at: [], back: [], mouth: [] } };
const speed = { 43: [], 80: [] };
const turn = { 43: [], 80: [] };
const water = new Map();
console.log('бой        вид            рад  сек   рывки р/с   вода(min..end)');
for (const f of fights) {
  const fr = f.frames;
  const rad = fr[fr.length - 1].p1.radius >= 60 ? 80 : 43;
  const bites = findBites(fr);
  for (const b of bites) {
    // Кадр «до»: последний, где тела ещё не разлетелись от отскока.
    const p = fr[b.k - 1];
    const a = p[b.by];
    const v = p[b.victim];
    if (p[b.by].radius !== rad && rad === 80) continue;
    const to = Math.atan2(v.y - a.y, v.x - a.x);
    byRad[rad].before.push(b.before);
    byRad[rad].at.push(b.at);
    byRad[rad].back.push(Math.abs(Phys.angleDiff(to, v.angle)) * 57.3);
    byRad[rad].mouth.push(Math.abs(Phys.angleDiff(to, a.angle)) * 57.3);
  }
  for (const who of ['p1', 'p2']) {
    const sp = f[`${who}Meta`].species;
    const st = boostStarts(fr, who);
    const sec = fr[fr.length - 1].t / 1000;
    const ws = fr.map((x) => x[who].water);
    console.log(`${f.arenaId.padEnd(6)}#${String(f.index).padEnd(3)} ${sp.padEnd(14)} ${rad}  ${String(r1(sec)).padEnd(6)} ${String(st.length).padEnd(4)} ${(st.length / sec).toFixed(2)}   ${Math.min(...ws)}..${ws[ws.length - 1]}`);
    if (!water.has(sp)) water.set(sp, { sec: 0, pass: 0, passN: 0, low: 0, loss: [], bite: [], lastGain: 0, maxGap: 0, noBiteSec: 0 });
    const w = water.get(sp);
    let lastGain = fr[0].t;
    for (let k = 1; k < fr.length; k++) {
      const dt = (fr[k].t - fr[k - 1].t) / 1000;
      const dw = ws[k] - ws[k - 1];
      const near = bites.some((b) => Math.abs(b.t - fr[k].t) < 450);
      const moved = Math.hypot(fr[k][who].x - fr[k - 1][who].x, fr[k][who].y - fr[k - 1][who].y);
      if (dt > 0.05 && dt < 0.2 && moved > 0) speed[rad].push(moved / dt);
      if (moved > 0) turn[rad].push(Math.abs(fr[k][who].angularVel));
      if (near) { if (dw > 0) w.bite.push(dw); continue; }
      if (ws[k - 1] < 98) {
        w.noBiteSec += dt;
        if (dw > 0) { w.pass += dw; w.passN++; }
      }
      if (dw > 0) { w.maxGap = Math.max(w.maxGap, (fr[k].t - lastGain) / 1000); lastGain = fr[k].t; }
      if (dw < 0) w.loss.push(-dw);
    }
  }
}
console.log('\nУКУС (центр-центр, px)');
for (const rad of [43, 80]) {
  const b = byRad[rad];
  console.log(`rad=${rad} до:  ${stat(b.before)}\n       в кадре: ${stat(b.at)}\n       угол к хвосту: ${stat(b.back)}  угол пасти: ${stat(b.mouth)}`);
  console.log(`       модель biteMaxDist: ${r1(32 * Math.max(0.4, rad * 2 / 86))} (старая) / ${typeof Phys.reachScale === 'function' ? r1(32 * Phys.reachScale(rad, rad)) : '—'} (reachScale)`);
  console.log(`       ход px/s p50=${r1(pct(speed[rad], 0.5))} p95=${r1(pct(speed[rad], 0.95))}; |w| p50=${r1(pct(turn[rad], 0.5))} p95=${r1(pct(turn[rad], 0.95))}`);
}
console.log('\nВОДА вне укусов (кадры с water < 98)');
for (const [sp, w] of water) {
  console.log(`${sp.padEnd(14)} ${r1(w.noBiteSec)}с  прирост ${w.pass} за ${w.passN} шагов = ${(w.pass / Math.max(1, w.noBiteSec)).toFixed(2)}/с; maxGap=${r1(w.maxGap)}с; трата p50=${pct(w.loss, 0.5)} сумма=${w.loss.reduce((a, b) => a + b, 0)}; за укус p50=${pct(w.bite, 0.5)}`);
}
