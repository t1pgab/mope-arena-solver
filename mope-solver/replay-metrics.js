// Открытый прогон: решатель видит каждый записанный кадр и говорит, что сделал бы. На запись это не влияет.
// node mope-solver/replay-metrics.js [--file f.json] [--arena 4806] [--who p1] [--noregen auto|true|false] [--at 126697,195913]
// Прошлая версия расширения для сравнения: переменная среды MOPE_HUD_DIR.
'use strict';
const { Phys, Solver, Predictor, loadFights, argValue, findBites } = require('./lib.js');
const deg = (r) => Math.round(r * 57.2958);

// Правило noRegen берём из automation.js: порог воды и 4 секунды без мелкого прироста.
const TIMER_WATER = process.env.MOPE_NOREGEN_WATER ? Number(process.env.MOPE_NOREGEN_WATER) : Solver.NO_REGEN_TIMER_WATER || 95;

function replayFight(f, who, opt = {}) {
  const op = who === 'p1' ? 'p2' : 'p1';
  const phys = Phys.mergePhysics({});
  const tracker = Predictor.createTracker();
  const buf = Phys.createState();
  const species = f[`${who}Meta`].species;
  const bites = findBites(f.frames);
  const m = { frames: 0, boosts: 0, awayBoosts: 0, backBoosts: 0, risky: 0, lowW65: 0, lowW25: 0, fireBoosts: 0, smallThr: 0, rearFlips: 0, noRegen: 0, face: 0, back: 0, cmdW: [], nan: 0, log: [] };
  let prevAngle = NaN; let prevSign = 0; let prevLock = 0; let lastBoost = -1e9; let lastGain = f.frames[0].t; let lastW = NaN; let lastC = 0; let rearSign = 0;
  for (const fr of f.frames) {
    const me = fr[who]; const foe = fr[op]; const now = fr.t;
    const jump = Number.isFinite(lastW) ? me.water - lastW : 0;
    if (jump > 0 && jump <= 3 && me.biteCombo === lastC) lastGain = now;
    lastW = me.water; lastC = me.biteCombo;
    const arena = { ...fr.arena, id: f.id, shrinkRate: 2.87 };
    tracker.observe(now, me, foe, arena, { phys, rttMs: 60, dispatchMs: 8 });
    const pr = tracker.project(now, arena, { me: me.water, opp: foe.water }, phys, buf);
    if (!pr) continue;
    const noRegen = opt.noRegen !== undefined ? opt.noRegen : Boolean(Solver.NO_REGEN_SPECIES.has(species) || (me.water < TIMER_WATER && now - lastGain > 4000));
    const res = Solver.solve(pr.state, {
      physics: { ...phys, turnGain: pr.gain }, solver: { cpuBudgetMs: 1000 }, foeCursor: pr.foeCursor, foeThrottle: pr.foeThrottle,
      weights: opt.weights, prevAngle, prevTurnSign: prevSign, prevTurnLock: prevLock, species: noRegen ? species : '', noRegen, canBoost: now - lastBoost >= 1500 && me.water > 6
    });
    if (!Number.isFinite(res.angle) || !Number.isFinite(res.throttle)) { m.nan++; continue; }
    const to = Math.atan2(foe.y - me.y, foe.x - me.x);
    const err = Phys.angleDiff(to, me.angle);
    const cmd = Phys.angleDiff(res.angle, me.angle);
    const w = Phys.clamp(cmd * phys.turnGain, -phys.maxTurnRate, phys.maxTurnRate);
    const d = Math.hypot(foe.x - me.x, foe.y - me.y);
    const clinch = d < 60;
    m.frames++;
    if (noRegen) m.noRegen++;
    if (res.throttle < 0.6) m.smallThr++;
    if (clinch && Math.abs(err) > 1.31) m.cmdW.push(Math.abs(w));
    // Смена стороны разворота, пока враг сзади (>90°).
    if (clinch && Math.abs(err) > 1.57 && Math.abs(cmd) > 0.25) {
      if (rearSign && Math.sign(cmd) !== rearSign) m.rearFlips++;
      rearSign = Math.sign(cmd);
    } else rearSign = 0;
    const away = Math.abs(Phys.angleDiff(res.angle, to));
    if (res.boost) {
      lastBoost = now; m.boosts++;
      if (d < 75 && away > 1.8) m.awayBoosts++;
      if (d < 75 && Math.abs(err) > 1.92) m.backBoosts++;
      // Опасный рывок в том состоянии, которое видел решатель: я уязвим, враг скоро сможет кусать, нос или курсор от него.
      const s = pr.state;
      const pTo = Math.atan2(s[Phys.P2 + Phys.EY] - s[Phys.P1 + Phys.EY], s[Phys.P2 + Phys.EX] - s[Phys.P1 + Phys.EX]);
      const pd = Math.hypot(s[Phys.P2 + Phys.EX] - s[Phys.P1 + Phys.EX], s[Phys.P2 + Phys.EY] - s[Phys.P1 + Phys.EY]);
      if (s[Phys.P1_IFRAME] <= 0.25 && s[Phys.P2_IFRAME] <= 2.5 && pd < 75
        && (Math.abs(Phys.angleDiff(pTo, s[Phys.P1 + Phys.EANG])) > 2.2 || Math.abs(Phys.angleDiff(res.angle, pTo)) > 1.8)) m.risky++;
      if (me.water < 65) m.lowW65++;
      if (me.water < 25) m.lowW25++;
      if (Solver.boostHitsWall(pr.state, res.angle, phys)) m.fireBoosts++;
    }
    const last = bites.filter((b) => b.by === who && b.t <= now).pop();
    if (last && now - last.t <= 1100 && now > last.t) { if (away < 1.4) m.face++; else m.back++; }
    // pd, pe, paway — то же в прогнозном состоянии, которое видел решатель; d, e, away — в записанном кадре.
    const Q = pr.state;
    const qx = Q[Phys.P2 + Phys.EX] - Q[Phys.P1 + Phys.EX]; const qy = Q[Phys.P2 + Phys.EY] - Q[Phys.P1 + Phys.EY]; const qTo = Math.atan2(qy, qx);
    if (opt.log) m.log.push({ pd: Math.round(Math.hypot(qx, qy)), pe: deg(Phys.angleDiff(qTo, Q[Phys.P1 + Phys.EANG])), paway: deg(Math.abs(Phys.angleDiff(res.angle, qTo))), imm: Math.round(Q[Phys.P1_IFRAME] * 100) / 100, t: now, d: Math.round(d), e: deg(err), cmd: deg(cmd), away: deg(away), w: Math.round(w * 10) / 10, thr: res.throttle, boost: res.boost, id: res.actionId });
    prevAngle = res.angle;
    if (res.turnSign) prevSign = res.turnSign;
    prevLock = Number.isFinite(res.turnLock) ? res.turnLock : 0;
  }
  return m;
}

function summary(m) {
  const q = [...m.cmdW].sort((a, b) => a - b);
  const p = (x) => (q.length ? q[Math.floor(x * (q.length - 1))].toFixed(2) : '—');
  return `boosts=${m.boosts} away=${m.awayBoosts} back=${m.backBoosts} risky=${m.risky} lowW65=${m.lowW65} lowW25=${m.lowW25} fire=${m.fireBoosts} smallThr=${m.smallThr}/${m.frames} rearFlips=${m.rearFlips} postBiteFace/Back=${m.face}/${m.back} noRegen=${Math.round(100 * m.noRegen / Math.max(1, m.frames))}% cmd|w| p50/p90=${p(0.5)}/${p(0.9)} (враг сзади) NaN=${m.nan}`;
}

if (require.main === module) {
  const arena = argValue('arena', '');
  const who = argValue('who', '');
  const WEIGHTS = argValue('w', '') ? Object.fromEntries(argValue('w').split(',').map((x) => [x.split('=')[0], Number(x.split('=')[1])])) : undefined;
  const nr = argValue('noregen', 'auto');
  const at = argValue('at', '').split(',').filter(Boolean).map(Number);
  for (const f of loadFights()) {
    if (f.frames.length < 60 || (arena && f.arenaId !== arena)) continue;
    for (const side of who ? [who] : ['p1', 'p2']) {
      const m = replayFight(f, side, { weights: WEIGHTS, log: at.length > 0, noRegen: nr === 'auto' ? undefined : nr === 'true' });
      console.log(`${f.arenaId}#${f.index} ${side} ${f[`${side}Meta`].species}: ${summary(m)}`);
      for (const t of at) {
        console.log(`  @${t}`);
        for (const l of m.log.filter((x) => x.t >= t - 450 && x.t <= t + 450)) console.log('   ', JSON.stringify(l));
      }
    }
  }
}
module.exports = { replayFight, summary };
