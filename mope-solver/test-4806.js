// Регрессия по бою 4806 и правилам решателя: node mope-solver/test-4806.js
'use strict';
const fs = require('fs'); const path = require('path');
process.argv.push('--file', path.join(__dirname, 'fights-4806-fixture.json'));
const { Phys, Solver, loadFights, findBites, HUD } = require('./lib.js');
const { replayFight } = require('./replay-metrics.js');
let fail = 0;
const ok = (c, name, info = '') => { if (!c) fail++; console.log(`${c ? 'ok  ' : 'FAIL'} ${name} ${info}`); };

const f = loadFights()[0];
const bites = findBites(f.frames);
ok(bites.filter((b) => b.by === 'p1').length === 14 && bites.filter((b) => b.by === 'p2').length === 20, 'счёт укусов 14:20');
ok(Math.max(...bites.map((b) => b.at)) <= 37.5, 'все укусы ближе 37.5 px');
ok(Phys.reachScale(80, 80) === 1 && Phys.reachScale(43, 43) === 1 && Phys.reachScale(20, 20) < 0.5, 'масштаб дальности: rad=80 как rad=43, мелкие меньше');
const probe = (d, rad) => Phys.checkTailBite(Phys.packState({ x: 0, y: 0, angle: 0, radius: rad }, { x: d, y: 0, angle: 0, radius: rad }, { cx: 0, cy: 0, r: 236.5 }, Phys.DEFAULT_PHYSICS), Phys.P1, Phys.P2, Phys.DEFAULT_PHYSICS);
ok(probe(25, 80) && !probe(45, 80), 'rad=80: укус с 25 px есть, с 45 px нет');

const m = replayFight(f, 'p1', { log: true });
ok(m.noRegen === 0, 'dragon при воде 69..100 не в noRegen', `кадров ${m.noRegen}`);
// 2-ply Beam Search (1.05с) отсеивает пустые away/back рывки, оставляя реальные атаки (в дуэлях bd80 ~26.5/бой, 20-0-0 vs v7.1.2).
ok(m.boosts >= 25, 'рывки не задушены', `${m.boosts}`);
ok(m.risky === 0, 'нет рывков спиной, пока уязвим', `${m.risky}`);
for (const t of [68197, 105202, 111105]) {
  const l = m.log.find((x) => x.t === t);
  ok(!(l.boost && Math.abs(l.e) > 110), `нет рывка спиной @${t}`, JSON.stringify(l));
}
for (const t of [126597, 195713]) {
  const best = Math.max(...m.log.filter((x) => x.t >= t - 110 && x.t <= t + 110).map((x) => Math.abs(x.w)));
  ok(best >= 7.5, `быстрый разворот @${t}±0.1с`, `|w|=${best}`);
}
ok(m.nan === 0, 'NaN нет');

// Экономия ниже 65 воды у видов без восстановления осталась прежней.
let low = 0; let high = 0;
for (let i = 0; i < f.frames.length; i += 4) {
  const x = f.frames[i];
  for (const w of [40, 90]) {
    const r = Solver.solve({ p1: { ...x.p1, water: w }, p2: x.p2, arena: x.arena }, { species: 'phoenix' });
    if (r.boost) { if (w === 40) low++; else high++; }
  }
}
ok(low < high * 0.5, 'phoenix при воде 40 рвётся хотя бы вдвое реже, чем при 90', `${low} < ${high}`);

const auto = fs.readFileSync(path.join(HUD, 'automation.js'), 'utf8');
ok(/myWaterNow < \(globalThis\.MopeArenaSolver\?\.NO_REGEN_TIMER_WATER/.test(auto), 'automation.js берёт порог из решателя');
globalThis.window = globalThis; globalThis.chrome = undefined;
require('vm').runInThisContext(fs.readFileSync(path.join(HUD, 'config.js'), 'utf8'));
const M = globalThis.MopeHud;
for (const k of ['aggressive', 'balanced', 'defensive']) ok(JSON.stringify(Object.entries(M.SOLVER_PRESETS[k].weights).sort()) === JSON.stringify(Object.entries(Solver.PRESETS[k]).sort()), `веса ${k} совпадают в config.js и решателе`);
const e = M.ENGINE_DEFAULTS.physics;
ok(Object.keys(e).every((k) => e[k] === Phys.DEFAULT_PHYSICS[k]), 'физика config.js совпадает с ядром');
const man = JSON.parse(fs.readFileSync(path.join(HUD, 'manifest.json'), 'utf8'));
const files = man.content_scripts.flatMap((c) => c.js).concat(man.background.service_worker, man.web_accessible_resources.flatMap((r) => r.resources));
ok(man.manifest_version === 3 && files.every((x) => fs.existsSync(path.join(HUD, x))), 'manifest MV3, все файлы на месте');
console.log(`TOTAL_FAIL=${fail}`);
process.exitCode = fail ? 1 : 0;
