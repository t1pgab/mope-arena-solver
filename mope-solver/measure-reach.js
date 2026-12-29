// Какая дальность укуса верна: в кадрах, где геометрия «должна» дать укус, как часто он случается на самом деле.
// node mope-solver/measure-reach.js [--file fights-xxx.json]
'use strict';
const { Phys, loadFights, findBites, dist } = require('./lib.js');
const bins = [0, 10, 20, 30, 40, 50, 60, 80, 110];
const acc = { 43: bins.map(() => [0, 0]), 80: bins.map(() => [0, 0]) };
for (const f of loadFights()) {
  const fr = f.frames;
  const bites = findBites(fr);
  for (let k = 0; k + 1 < fr.length; k++) {
    if (fr[k].p1.radius !== fr[k].p2.radius || (fr[k].p1.radius !== 43 && fr[k].p1.radius !== 80)) continue;
    const rad = fr[k].p1.radius;
    for (const [me, op] of [['p1', 'p2'], ['p2', 'p1']]) {
      const imm = bites.some((b) => b.victim === op && fr[k].t >= b.t && fr[k].t < b.t + 3100);
      const kb = bites.some((b) => fr[k].t >= b.t && fr[k].t < b.t + 250);
      if (imm || kb) continue;
      const a = fr[k][me];
      const v = fr[k][op];
      const to = Math.atan2(v.y - a.y, v.x - a.x);
      if (Math.abs(Phys.angleDiff(to, v.angle)) > 0.75 || Math.abs(Phys.angleDiff(to, a.angle)) > 1) continue;
      const d = dist(fr[k]);
      let i = bins.length - 1;
      while (d < bins[i]) i--;
      acc[rad][i][0]++;
      if (bites.some((b) => b.by === me && b.t > fr[k].t && b.t <= fr[k].t + 220)) acc[rad][i][1]++;
    }
  }
}
for (const rad of [43, 80]) {
  console.log(`rad=${rad}: ` + bins.map((b, i) => `${b}+px ${acc[rad][i][1]}/${acc[rad][i][0]}`).join('  '));
}
