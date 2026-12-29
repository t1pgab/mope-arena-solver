// Проверка фильтра ложного щита на овертайме и телеметрии bot: node mope-solver/test-overtime-imm.js
'use strict';
const fs = require('fs');
const path = require('path');
const { Phys, Predictor, HUD } = require('./lib.js');

let fail = 0;
const ok = (c, name, info = '') => { if (!c) fail++; console.log(`${c ? 'ok  ' : 'FAIL'} ${name} ${info}`); };
const phys = Phys.DEFAULT_PHYSICS;
const mk = (o = {}) => ({ id: '1', x: 0, y: 0, angle: 0, hp: 100, radius: 43, water: 80, biteCombo: 0, boosting: false, ...o });

// 1. Тик овертайма -6 / -7 HP без комбо, потери воды и нокбэка НЕ даёт щит.
for (const dHp of [6, 7]) {
  const tr = Predictor.createTracker();
  const arena = { id: 'ot', cx: 0, cy: 0, r: 84.8 };
  tr.observe(1000, mk({ id: '1', hp: 60 }), mk({ id: '2', x: 10, hp: 60 }), arena, { phys, elapsedSec: 335 });
  tr.observe(1100, mk({ id: '1', hp: 60 - dHp }), mk({ id: '2', x: 12, hp: 60 }), arena, { phys, elapsedSec: 335.1 });
  const pr = tr.project(1100, arena, { me: 80, opp: 80 }, phys, Phys.createState());
  ok(pr.state[Phys.P1_IFRAME] === 0 && pr.overtime === true, `овертайм -${dHp} HP без подтверждения не даёт myImm`, `imm=${pr.state[Phys.P1_IFRAME]} ot=${pr.overtime}`);
}

// 2. -7 HP при собственном рывке (падение воды от буста) НЕ даёт ложный щит.
{
  const tr = Predictor.createTracker();
  const arena = { id: 'otb', cx: 0, cy: 0, r: 84.8 };
  tr.observe(1000, mk({ id: '1', hp: 60, water: 80 }), mk({ id: '2', x: 10 }), arena, { phys, elapsedSec: 335 });
  tr.observe(1100, mk({ id: '1', hp: 53, water: 78, boosting: true }), mk({ id: '2', x: 12 }), arena, { phys, elapsedSec: 335.1 });
  const pr = tr.project(1100, arena, { me: 78, opp: 80 }, phys, Phys.createState());
  ok(pr.state[Phys.P1_IFRAME] === 0, 'овертайм -7 HP на своём бусте (-2 воды) не даёт myImm', `imm=${pr.state[Phys.P1_IFRAME]}`);
}

// 3. -6 HP с подтверждением (рост комбо, потеря воды без буста, или скачок нокбэка) ДАЁТ ~3с щит.
{
  const tr = Predictor.createTracker();
  const arena = { id: 'c1', cx: 0, cy: 0, r: 84.8 };
  tr.observe(1000, mk({ id: '1', hp: 60 }), mk({ id: '2', x: 10, biteCombo: 2 }), arena, { phys });
  tr.observe(1100, mk({ id: '1', hp: 54 }), mk({ id: '2', x: 10, biteCombo: 3 }), arena, { phys });
  const pr = tr.project(1100, arena, { me: 80, opp: 80 }, phys, Phys.createState());
  ok(pr.state[Phys.P1_IFRAME] > 2.5, '-6 HP с ростом комбо врага даёт щит', `imm=${pr.state[Phys.P1_IFRAME].toFixed(2)}`);
}
{
  const tr = Predictor.createTracker();
  const arena = { id: 'c2', cx: 0, cy: 0, r: 84.8 };
  tr.observe(1000, mk({ id: '1', hp: 60, water: 80 }), mk({ id: '2', x: 10 }), arena, { phys });
  tr.observe(1100, mk({ id: '1', hp: 54, water: 78 }), mk({ id: '2', x: 10 }), arena, { phys });
  const pr = tr.project(1100, arena, { me: 78, opp: 80 }, phys, Phys.createState());
  ok(pr.state[Phys.P1_IFRAME] > 2.5, '-6 HP с потерей воды (без буста) даёт щит', `imm=${pr.state[Phys.P1_IFRAME].toFixed(2)}`);
}
{
  const tr = Predictor.createTracker();
  const arena = { id: 'c3', cx: 0, cy: 0, r: 84.8 };
  tr.observe(1000, mk({ id: '1', x: 0, hp: 60 }), mk({ id: '2', x: 10 }), arena, { phys });
  tr.observe(1100, mk({ id: '1', x: -5, hp: 54 }), mk({ id: '2', x: 24 }), arena, { phys });
  const pr = tr.project(1100, arena, { me: 80, opp: 80 }, phys, Phys.createState());
  ok(pr.state[Phys.P1_IFRAME] > 2.5, '-6 HP со скачком нокбэка даёт щит', `imm=${pr.state[Phys.P1_IFRAME].toFixed(2)}`);
}

// 4. -9 HP безусловно даёт ~3с щит.
{
  const tr = Predictor.createTracker();
  const arena = { id: 'hard', cx: 0, cy: 0, r: 120 };
  tr.observe(1000, mk({ id: '1', hp: 80 }), mk({ id: '2', x: 10 }), arena, { phys, elapsedSec: 120 });
  tr.observe(1100, mk({ id: '1', hp: 71 }), mk({ id: '2', x: 10 }), arena, { phys, elapsedSec: 120.1 });
  const pr = tr.project(1100, arena, { me: 80, opp: 80 }, phys, Phys.createState());
  ok(pr.state[Phys.P1_IFRAME] > 2.5 && pr.overtime === false, '-9 HP безусловно даёт 3с щит, overtime=false', `imm=${pr.state[Phys.P1_IFRAME].toFixed(2)} ot=${pr.overtime}`);
}

// 5. Реальные тики овертайма в fights-3491-fixture.json (r=84.8, t > 320с, -5 HP каждые 5с).
{
  const f = JSON.parse(fs.readFileSync(path.join(__dirname, 'fights-3491-fixture.json'), 'utf8')).fights[0];
  const tr = Predictor.createTracker();
  let otSeen = 0; let falseImm = 0;
  for (const fr of f.frames) {
    const arena = { ...fr.arena, id: f.id };
    tr.observe(fr.t, fr.p1, fr.p2, arena, { phys });
    if (fr.t >= 334000 && fr.t <= 345500) {
      if (tr.state.overtime) otSeen++;
      if ([334626, 339625, 344626].some((x) => Math.abs(fr.t - x) < 120) && tr.state.myImmUntil > fr.t) falseImm++;
    }
  }
  ok(otSeen > 80 && falseImm === 0, '3491 реальный овертайм: overtime=true и 0 ложных myImm', `otSeen=${otSeen} falseImm=${falseImm}`);
}

// 6. Реальные кейсы боя 1751 (c:\Users\Gbit\Downloads\fights-1798326271519.json #14):
// овертайм -9..-10 HP (t=374596, 379596, 384604, 389602, 394617, 399614) НЕ дают щит;
// реальные укусы (t=370705, 376996, 390196, 395317) ДАЮТ ~3с щит.
{
  const log1751 = 'c:\\Users\\Gbit\\Downloads\\fights-1798326271519.json';
  if (fs.existsSync(log1751)) {
    const f = JSON.parse(fs.readFileSync(log1751, 'utf8')).fights[14];
    const otTimes = [374596, 379596, 384604, 389602, 394617, 399614];
    const biteTimes = [370705, 376996, 390196, 395317];
    const tr = Predictor.createTracker();
    const otBad = [];
    const biteMiss = [];
    for (const fr of f.frames) {
      const arena = { ...fr.arena, id: 'f1751' };
      const prevImm = tr.state.myImmUntil;
      tr.observe(fr.t, fr.p1, fr.p2, arena, { phys });
      // На 379596 ещё догорает настоящий щит от укуса на 376996 (~0.35с), поэтому проверяем отсутствие ПРОДЛЕНИЯ щита.
      if (otTimes.includes(fr.t) && tr.state.myImmUntil > prevImm + 10) otBad.push(fr.t);
      if (biteTimes.includes(fr.t) && tr.state.myImmUntil <= fr.t + 2000) biteMiss.push(fr.t);
    }
    ok(otBad.length === 0 && biteMiss.length === 0, '1751: -9..-10 HP овертайма не дают щит, реальные укусы дают', `otBad=${JSON.stringify(otBad)} biteMiss=${JSON.stringify(biteMiss)}`);

    // Проверка без таймера (elapsedSec=20, только одновременные тики + r=84.9).
    const trNoTimer = Predictor.createTracker();
    const a85 = { id: 'notimer', cx: 0, cy: 0, r: 84.9 };
    trNoTimer.observe(1000, mk({ id: '1', hp: 69 }), mk({ id: '2', x: 25, hp: 62 }), a85, { phys, elapsedSec: 20 });
    trNoTimer.observe(1100, mk({ id: '1', hp: 60 }), mk({ id: '2', x: 26, hp: 58 }), a85, { phys, elapsedSec: 20.1 });
    ok(trNoTimer.state.myImmUntil <= 1100 && trNoTimer.state.overtime === true, 'овертайм -9/-4 одновременно без таймера не даёт щит', `ot=${trNoTimer.state.overtime}`);
  } else {
    console.log('skip 1751 external log not found');
  }
}

// 7. Проверка крайнего случая в овертайме: combo=7 (потолок), water=15, dHp=9 с нокбэком -> щит есть; без нокбэка -> нет.
{
  const a85 = { id: 'ot_kb', cx: 0, cy: 0, r: 84.9 };
  const tr1 = Predictor.createTracker();
  tr1.observe(1000, mk({ id: '1', x: 0, hp: 50, water: 15 }), mk({ id: '2', x: 10, biteCombo: 7 }), a85, { phys, elapsedSec: 360 });
  tr1.observe(1100, mk({ id: '1', x: -5, hp: 41, water: 15 }), mk({ id: '2', x: 25, biteCombo: 7 }), a85, { phys, elapsedSec: 360.1 });
  ok(tr1.state.myImmUntil > 1100 + 2000, 'овертайм combo=7, water=15, dHp=9 с нокбэком даёт щит');

  const tr2 = Predictor.createTracker();
  tr2.observe(1000, mk({ id: '1', x: 0, hp: 50, water: 15 }), mk({ id: '2', x: 30, biteCombo: 7 }), a85, { phys, elapsedSec: 360 });
  tr2.observe(1100, mk({ id: '1', x: 1, hp: 41, water: 15 }), mk({ id: '2', x: 31, biteCombo: 7 }), a85, { phys, elapsedSec: 360.1 });
  ok(tr2.state.myImmUntil <= 1100, 'овертайм combo=7, water=15, dHp=9 без нокбэка не даёт щит');
}

// 8. Сходимость калибратора задержки на синтетическом потоке (истинные 35 и 75 мс).
{
  for (const trueDelay of [35, 75]) {
    const tr = Predictor.createTracker();
    const arena = { id: `cal${trueDelay}`, cx: 0, cy: 0, r: 186.5 };
    const rng = (() => { let s = trueDelay * 997; return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296); })();
    const cmds = [];
    let ang = 0;
    let curCmd = 0;
    for (let t = 0; t <= 9000; t += 100) {
      if (t % 300 === 0) curCmd = (rng() * 2 - 1) * Math.PI;
      tr.command(t, { angle: curCmd, throttle: 1, boost: false });
      cmds.push({ at: t, angle: curCmd });
      for (let s = 0; s < 0.1; s += 0.005) {
        const at = t + (s + 0.0025) * 1000 - trueDelay;
        let c = 0;
        for (let i = cmds.length - 1; i >= 0; i--) if (cmds[i].at <= at) { c = cmds[i].angle; break; }
        ang = Phys.normAngle(ang + Phys.clamp(Phys.angleDiff(c, ang) * 2.6, -phys.maxTurnRate, phys.maxTurnRate) * 0.005);
      }
      tr.observe(t + 100, mk({ id: '1', angle: ang, x: Math.cos(t / 1000) * 10, y: Math.sin(t / 1000) * 10 }), mk({ id: '2', x: 60 }), arena, { phys, rttMs: 60, dispatchMs: 8 });
    }
    const err = Math.abs(tr.state.delayMs - trueDelay);
    ok(err <= 8, `калибратор сходится к ${trueDelay}мс (±8мс)`, `got=${tr.state.delayMs.toFixed(1)}мс gain=${tr.state.gain.toFixed(2)} n=${tr.state.samples}`);
  }
}

// 9. Поле bot в кадрах isSelf (telemetry.js + automation.js).
{
  const tel = fs.readFileSync(path.join(HUD, 'telemetry.js'), 'utf8');
  const auto = fs.readFileSync(path.join(HUD, 'automation.js'), 'utf8');
  const keys = ['ang', 'thr', 'bst', 'act', 'ph', 'myI', 'opI', 'lead', 'dly', 'tl', 'nr'];
  const telOk = /mope-hud:recorder-bot/.test(tel) && /frameObj\.bot\s*=/.test(tel) && keys.every((k) => tel.includes(`${k}:`));
  const autoOk = /mope-hud:recorder-bot/.test(auto) && keys.every((k) => auto.includes(`${k}:`));
  ok(telOk && autoOk, 'telemetry.js и automation.js передают bot со всеми 11 полями', `tel=${telOk} auto=${autoOk}`);
}

console.log(`TOTAL_FAIL=${fail}`);
process.exitCode = fail ? 1 : 0;
