// Есть ли пассивный прирост воды в 1v1: по боям и видам, без кадров «15 = мало ресурса» (это метка, а не число).
// node mope-solver/measure-water.js [--file fights-xxx.json]
'use strict';
const { loadFights, boostStarts, r1 } = require('./lib.js');
for (const f of loadFights()) {
  const fr = f.frames;
  if (fr.length < 60) continue;
  for (const who of ['p1', 'p2']) {
    let sec = 0; let gain = 0; let steps = 0; let big = 0; let loss = 0; let gap = 0; let maxGap = 0;
    const cost = [];
    for (let k = 1; k < fr.length; k++) {
      const a = fr[k - 1][who]; const b = fr[k][who];
      const dt = (fr[k].t - fr[k - 1].t) / 1000;
      if (a.water === 15 || b.water === 15) continue;
      const dw = b.water - a.water;
      if (dw < 0) { loss -= dw; cost.push(-dw); }
      if (a.water >= 98) { gap = 0; continue; }
      sec += dt; gap += dt; maxGap = Math.max(maxGap, gap);
      if (dw > 0 && dw <= 2) { gain += dw; steps++; gap = 0; } else if (dw > 2) big += dw;
    }
    const w = fr.map((x) => x[who].water);
    const hist = [25, 65, 85, 95, 101].map((hi, i, a) => w.filter((x) => x < hi && x >= (i ? a[i - 1] : 0)).length);
    console.log(`${f.arenaId}#${f.index} ${f[`${who}Meta`].species.padEnd(13)} ${w[0]}→${w[w.length - 1]} мелкий прирост ${gain} за ${r1(sec)}с (${sec > 0 ? (gain / sec).toFixed(2) : '—'}/с), крупный ${big}, потеря ${loss}, рывков ${boostStarts(fr, who).length}, пауза без прироста max ${r1(maxGap)}с, кадров <25/<65/<85/<95/>=95: ${hist.join('/')}`);
  }
}
