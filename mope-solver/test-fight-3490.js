// Регрессия по боям 3490 (Merlock), 2548 и 3491: node mope-solver/test-fight-3490.js
// Проверяет решения на записанных кадрах. Исход живого боя этим не проверяется.
'use strict';
const fs = require('fs'); const path = require('path');
const { findBites } = require('./lib.js');
const { replayFight } = require('./replay-metrics.js');
let fail = 0;
const ok = (c, name, info = '') => { if (!c) fail++; console.log(`${c ? 'ok  ' : 'FAIL'} ${name} ${info}`); };
const FIGHTS = [
  // v8.1: снят зажим внешнего края в r=84.8 против кемперов, поэтому безопасных рывков (fire=0, risky=0) больше.
  { arena: '3490', who: 'p1', score: '4:15', boosts: [14, 52] },
  { arena: '2548', who: 'p2', score: '18:7', boosts: [30, 54] },
  { arena: '3491', who: 'p2', score: '27:14', boosts: [30, 75] }
];
for (const c of FIGHTS) {
  const f = JSON.parse(fs.readFileSync(path.join(__dirname, `fights-${c.arena}-fixture.json`), 'utf8')).fights[0];
  const bites = findBites(f.frames);
  const mine = bites.filter((b) => b.by === c.who).length;
  ok(`${mine}:${bites.length - mine}` === c.score, `${c.arena}: укусы, которые находит findBites`, `${mine}:${bites.length - mine}`);
  const m = replayFight(f, c.who, { log: true });
  const rearAway = m.log.filter((x) => x.d < 55 && Math.abs(x.pe) > 112 && x.pd < 54 && x.paway > 115);
  ok(rearAway.length === 0, `${c.arena}: враг сзади вплотную — ни одного хода спиной >115°`, JSON.stringify(rearAway.slice(0, 3)));
  ok(m.nan === 0 && m.fireBoosts === 0 && m.risky === 0, `${c.arena}: нет NaN, рывков в огонь и рывков спиной`, `${m.nan}/${m.fireBoosts}/${m.risky}`);
  ok(m.boosts >= c.boosts[0] && m.boosts <= c.boosts[1], `${c.arena}: рывков не больше прежнего, но атака не задушена`, `${m.boosts}`);
  if (c.arena === '3490') {
    const w = m.log.filter((x) => x.t >= 279831 && x.t <= 284035);
    const bad = w.filter((x) => x.paway > 115);
    ok(w.length > 35 && bad.length === 0, '3490 @279831..284035, r=84.8: нет move_135/158/pivot_180', JSON.stringify(bad.map((x) => [x.t, x.id, x.paway])));
    const p50 = w.map((x) => Math.abs(x.w)).sort((a, b) => a - b)[w.length >> 1];
    ok(p50 >= 5.5, '3490 там же: разворот не вялый', `медиана |w|=${p50}`);
  }
}
console.log(`TOTAL_FAIL=${fail}`);
process.exitCode = fail ? 1 : 0;
