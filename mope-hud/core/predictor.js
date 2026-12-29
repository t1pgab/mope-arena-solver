// Трекер боя: снимки приходят раз в ~100 мс и с задержкой, команды доходят до сервера ещё позже.
// Хранит историю снимков и отправленных команд и отвечает, где бойцы будут, когда новая команда подействует.
(function (root, factory) {
  const api = factory(typeof module === 'object' && module.exports ? require('./arena-physics.js') : root.MopeArenaPhysics);
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.MopeArenaPredictor = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, (Phys) => {
  'use strict';

  const TICK_MS = 100;       // сервер шлёт позиции 10 раз в секунду
  const BITE_HP_HARD = 8.5;  // вне овертайма чистый укус (9..10 HP) всегда даёт 3с щит
  const BITE_HP_OT_HARD = 12; // в овертайме (r <= 86) тики доходят до -10 HP: нужен признак укуса
  const BITE_HP_SOFT = 6;    // 6..8.4 HP (или 6..11.9 в овертайме) — только с подтверждением
  const OVERTIME_RADIUS = 86;
  const OVERTIME_SEC = 320;
  const STEP = 0.025;
  // Сетка задержки и отклика расширена по живому логу (бои 193, 4124, 1252, 5568, 3477, 2362, 1751).
  const DELAYS = [20, 40, 60, 80, 100, 130, 160, 200, 250, 300];
  const GAINS = [2.2, 2.6, 3.2, 4.0, 5.5];
  const ERR_SIZE = DELAYS.length * GAINS.length;
  const tmpErr = new Float64Array(ERR_SIZE);
  const { angleDiff, clamp } = Phys;

  function defaultDelayMs(rttMs, dispatchMs) {
    const rtt = Number.isFinite(rttMs) && rttMs > 0 ? rttMs : 60;
    const disp = Number.isFinite(dispatchMs) && dispatchMs > 0 ? dispatchMs : 8;
    // Более точный старт: команда -> сервер -> снимок без лишнего завышения +50 мс (калибратор доуточнит сам).
    return clamp(rtt * 0.65 + disp + 20, 30, 320);
  }

  // Последнее движение за такт: скорость и поворот без сглаживания телеметрии.
  function motion(cur, prev) {
    if (!prev) return { vx: 0, vy: 0, turn: 0, dt: TICK_MS / 1000 };
    const dt = Math.max(0.05, (cur.t - prev.t) / 1000);
    const jump = Math.hypot(cur.x - prev.x, cur.y - prev.y) > 45;
    return jump
      ? { vx: 0, vy: 0, turn: 0, dt }
      : { vx: (cur.x - prev.x) / dt, vy: (cur.y - prev.y) / dt, turn: angleDiff(cur.angle, prev.angle), dt };
  }

  // Куда соперник держит курсор: поворот затухает по известному закону, отсюда виден остаток угла.
  function inferCursor(cur, prev, prev2, gain, maxTurnRate) {
    const m = motion(cur, prev);
    const m0 = motion(prev || cur, prev2);
    const omega = m.turn / m.dt;
    const omega0 = m0.turn / m0.dt;
    const growing = Math.sign(omega) === Math.sign(omega0) ? Math.abs(omega) > Math.abs(omega0) + 0.8 : Math.abs(omega) > 1;
    let rest = m.turn / (Math.exp(gain * m.dt) - 1);
    if (growing) rest *= 1.35;
    if (Math.abs(omega) > maxTurnRate * 0.93) rest = Math.sign(omega) * Math.max(1.6, Math.abs(rest));
    rest = clamp(rest, -2.4, 2.4);
    const speed = Math.hypot(m.vx, m.vy);
    return { angle: Phys.normAngle(cur.angle + rest), omega, speed, vx: m.vx, vy: m.vy };
  }

  // Отличает настоящий укус от тика овертайма (-4..-10 HP каждые 5с без комбо, потери воды и нокбэка).
  function isConfirmedBite(curVic, prevVic, curAtt, prevAtt, dt, phys, overtime) {
    const dHp = prevVic.hp - curVic.hp;
    if (dHp < BITE_HP_SOFT) return false;
    if (overtime ? dHp >= BITE_HP_OT_HARD : dHp >= BITE_HP_HARD) return true;
    const comboUp = Number.isFinite(curAtt?.biteCombo) && Number.isFinite(prevAtt?.biteCombo) && curAtt.biteCombo > prevAtt.biteCombo;
    if (comboUp) return true;
    const waterDrop = Number.isFinite(prevVic.water) && Number.isFinite(curVic.water)
      && prevVic.water !== 15 && curVic.water !== 15
      && !curVic.boosting && prevVic.water - curVic.water >= 1;
    if (waterDrop) return true;
    if (curAtt && prevAtt && dt > 0) {
      const spA = Math.hypot(curAtt.x - prevAtt.x, curAtt.y - prevAtt.y) / dt;
      const spV = Math.hypot(curVic.x - prevVic.x, curVic.y - prevVic.y) / dt;
      const sep0 = Math.hypot(prevAtt.x - prevVic.x, prevAtt.y - prevVic.y);
      const sep1 = Math.hypot(curAtt.x - curVic.x, curAtt.y - curVic.y);
      const base = phys?.baseSpeed || 57;
      if ((!curAtt.boosting && spA >= Math.max(100, base * 1.8) && sep1 - sep0 >= 4)
        || (spA >= Math.max(95, base * 1.65) && spV >= 55 && sep1 - sep0 >= 6)) return true;
    }
    return false;
  }

  function interp1D(xs, idx, yL, yC, yR) {
    if (idx <= 0 || idx >= xs.length - 1) return xs[idx];
    const dL = xs[idx] - xs[idx - 1];
    const dR = xs[idx] - xs[idx + 1];
    const dyR = yC - yR;
    const dyL = yC - yL;
    const denom = dL * dyR - dR * dyL;
    if (Math.abs(denom) <= 1e-12) return xs[idx];
    const xv = xs[idx] - 0.5 * (dL * dL * dyR - dR * dR * dyL) / denom;
    return Number.isFinite(xv) ? clamp(xv, xs[idx - 1], xs[idx + 1]) : xs[idx];
  }

  function createTracker() {
    const T = {
      key: '', snaps: [], cmds: [], lastSig: '', recvAt: 0, startedAt: 0, overtime: false, lastOtAt: 0,
      myImmUntil: -1e9, oppImmUntil: -1e9, myBoostAt: -1e9, oppBoostAt: -1e9, oppBoosting: false,
      errs: new Float64Array(ERR_SIZE), samples: 0, delayMs: 0, gain: 0, pickD: 0, pickG: 0
    };

    function reset(key) {
      T.key = key;
      T.snaps.length = 0;
      T.cmds.length = 0;
      T.lastSig = '';
      T.recvAt = 0;
      T.startedAt = 0;
      T.overtime = false;
      T.lastOtAt = 0;
      T.myImmUntil = T.oppImmUntil = T.myBoostAt = T.oppBoostAt = -1e9;
      T.oppBoosting = false;
      T.errs.fill(0);
      T.samples = 0;
      T.delayMs = 0;
      T.gain = 0;
    }

    function commandAt(time) {
      for (let i = T.cmds.length - 1; i >= 0; i--) if (T.cmds[i].at <= time) return T.cmds[i];
      return null;
    }

    // Сверяем свои команды с тем, как животное повернулось на самом деле: пустые такты не размывают таблицу.
    function calibrate(phys) {
      const n = T.snaps.length;
      if (n < 3) return;
      const a = T.snaps[n - 2];
      const b = T.snaps[n - 1];
      const dt = (b.t - a.t) / 1000;
      if (dt > 0.16 || a.t < T.myImmUntil - phys.biteCdSec * 1000 + 300) return;
      if (!T.cmds.length || T.cmds[0].at > a.t - DELAYS[DELAYS.length - 1]) return;
      const real = b.me.angle;
      const moved = Math.abs(angleDiff(real, a.me.angle));
      if (moved <= 0.10) return;
      const learnGain = moved > 0.15 && moved < 0.72;
      T.freezeGain = !learnGain;
      let k = 0;
      let minE = Infinity;
      let maxE = 0;
      for (let d = 0; d < DELAYS.length; d++) {
        for (let g = 0; g < GAINS.length; g++, k++) {
          let ang = a.me.angle;
          // Мелкий шаг 10 мс устраняет ступеньки квантования 25 мс между узлами задержки 20/40/60 мс.
          const calStep = 0.01;
          for (let s = calStep / 2; s < dt; s += calStep) {
            const c = commandAt(a.t + s * 1000 - DELAYS[d]);
            if (c) ang += clamp(angleDiff(c.angle, ang) * GAINS[g], -phys.maxTurnRate, phys.maxTurnRate) * calStep;
          }
          const e = Math.min(1, Math.abs(angleDiff(ang, real)));
          if (e < minE) minE = e;
          if (e > maxE) maxE = e;
          tmpErr[k] = e;
        }
      }
      if (maxE - minE < 0.04) return;
      if (!learnGain) {
        const nG = GAINS.length;
        for (let d = 0; d < DELAYS.length; d++) {
          let sum = 0;
          for (let g = 0; g < nG; g++) sum += tmpErr[d * nG + g];
          const mean = sum / nG;
          for (let g = 0; g < nG; g++) tmpErr[d * nG + g] = mean;
        }
      }
      for (let i = 0; i < k; i++) {
        T.errs[i] = T.samples ? T.errs[i] * 0.94 + tmpErr[i] * 0.06 : tmpErr[i];
      }
      T.samples++;
    }

    function pick(rttMs, dispatchMs, phys) {
      const base = defaultDelayMs(rttMs, dispatchMs);
      if (T.samples < 18) {
        T.delayMs = base;
        T.gain = phys.turnGain;
        return;
      }
      const nG = GAINS.length;
      const scoreAt = (d, g) => T.errs[d * nG + g] + Math.abs(DELAYS[d] - base) * 0.00008 + Math.abs(GAINS[g] - phys.turnGain) * 0.004;
      let best = Infinity;
      let bd = 0;
      let bg = 0;
      for (let d = 0; d < DELAYS.length; d++) {
        for (let g = 0; g < nG; g++) {
          const sc = scoreAt(d, g);
          if (sc < best) { best = sc; bd = d; bg = g; }
        }
      }
      // Уточняем только задержку между узлами сетки; gain оставляем дискретным, чтобы отсечка maxTurnRate не уводила его вверх.
      let pickD = DELAYS[bd];
      if (bd > 0 && bd < DELAYS.length - 1) {
        pickD = interp1D(DELAYS, bd, scoreAt(bd - 1, bg), best, scoreAt(bd + 1, bg));
      }
      const pickG = GAINS[bg];
      T.pickD = pickD;
      T.pickG = pickG;
      T.delayMs += (pickD - T.delayMs) * 0.2;
      if (!T.freezeGain) T.gain += (pickG - T.gain) * 0.2;
    }

    return {
      state: T,
      reset,

      // me/opp: { x, y, angle, hp, radius }; вызывается каждый кадр, новый снимок узнаём сами.
      observe(now, me, opp, arena, opts) {
        const phys = opts.phys;
        const key = `${arena.id || ''}:${me.id || ''}:${opp.id || ''}`;
        const gapMs = now - T.recvAt;
        if (key !== T.key || gapMs > 1500) reset(key);
        const sig = `${me.x},${me.y},${me.angle},${me.hp}|${opp.x},${opp.y},${opp.angle},${opp.hp}`;
        const last = T.snaps[T.snaps.length - 1];
        // Если ничего не сдвинулось дольше такта — это тоже снимок: бойцы стоят.
        if (sig === T.lastSig && last && now - last.t < TICK_MS * 1.35) return false;
        T.lastSig = sig;
        T.recvAt = now;
        // Дрожание сети не должно превращаться в ложную скорость.
        let t = now;
        if (last && now - last.t > 55 && now - last.t < 160) t = last.t + TICK_MS + clamp(now - last.t - TICK_MS, -12, 12);
        else if (last && now - last.t <= 55) { last.t = now; last.me = { ...me, t: now }; last.opp = { ...opp, t: now }; return false; }
        const snap = { t, me: { ...me, t }, opp: { ...opp, t } };
        if (!T.startedAt) T.startedAt = t;
        const elapsedSec = Number.isFinite(opts.elapsedSec) ? opts.elapsedSec : Math.max(0, (t - T.startedAt) / 1000);
        T.overtime = Boolean(arena.r <= OVERTIME_RADIUS && elapsedSec > OVERTIME_SEC);
        T.snaps.push(snap);
        if (T.snaps.length > 12) T.snaps.shift();
        if (last) {
          const dt = Math.max(0.05, (t - last.t) / 1000);
          const bite = phys.biteCdSec * 1000;
          const dMe = last.me.hp - me.hp;
          const dOp = last.opp.hp - opp.hp;
          const bothDropped = dMe >= 1 && dOp >= 1;
          const nearOtCadence = T.lastOtAt > 0 && Math.abs((t - T.lastOtAt) - 5000) <= 650;
          const otLike = Boolean(arena.r <= OVERTIME_RADIUS && (elapsedSec > OVERTIME_SEC || bothDropped || nearOtCadence));
          const myBite = isConfirmedBite(me, last.me, opp, last.opp, dt, phys, otLike);
          const oppBite = isConfirmedBite(opp, last.opp, me, last.me, dt, phys, otLike);
          if (arena.r <= OVERTIME_RADIUS && !myBite && !oppBite && (bothDropped || (elapsedSec > OVERTIME_SEC && (dMe >= 4 || dOp >= 4)))) {
            T.lastOtAt = t;
            T.overtime = true;
          }
          if (myBite) T.myImmUntil = t + bite - TICK_MS / 2;
          if (oppBite) T.oppImmUntil = t + bite - TICK_MS / 2;
          const m = motion(snap.opp, last.opp);
          const speed = Math.hypot(m.vx, m.vy);
          const knocked = Math.max(T.myImmUntil, T.oppImmUntil) - bite > t - 450;
          T.oppBoosting = !knocked && speed > phys.baseSpeed * 1.35;
          if (T.oppBoosting && t - T.oppBoostAt > 900) T.oppBoostAt = t - TICK_MS / 2;
        }
        calibrate(phys);
        pick(opts.rttMs, opts.dispatchMs, phys);
        return true;
      },

      command(now, cmd) {
        T.cmds.push({ at: now, angle: cmd.angle, throttle: cmd.throttle, boost: Boolean(cmd.boost) });
        if (cmd.boost) T.myBoostAt = now;
        while (T.cmds.length > 60) T.cmds.shift();
      },

      // Состояние к моменту, когда подействует команда, отправленная сейчас.
      project(now, arena, water, phys, out) {
        const n = T.snaps.length;
        if (!n) return null;
        const cur = T.snaps[n - 1];
        const prev = T.snaps[n - 2];
        const prev2 = T.snaps[n - 3];
        const p = { ...phys, turnGain: T.gain || phys.turnGain };
        const my = motion(cur.me, prev?.me);
        const foe = inferCursor(cur.opp, prev?.opp, prev2?.opp, phys.turnGain, phys.maxTurnRate);
        const left = (until) => Math.max(0, (until - cur.t) / 1000);
        const sinceBoost = (cur.t - T.oppBoostAt) / 1000;
        const s = Phys.packState(
          { ...cur.me, vx: my.vx, vy: my.vy, angularVel: my.turn / my.dt, water: water.me, boostTimer: 0,
            boostCd: Math.max(0, phys.boostCdSec - (cur.t - (T.myBoostAt + T.delayMs)) / 1000), iframe: left(T.myImmUntil),
            kbTimer: Math.max(0, left(T.myImmUntil) - phys.biteCdSec + 0.1) },
          { ...cur.opp, vx: foe.vx, vy: foe.vy, angularVel: foe.omega, water: water.opp,
            boostTimer: T.oppBoosting ? clamp(phys.boostDurationSec - sinceBoost, 0, phys.boostDurationSec) : 0,
            boostCd: Math.max(0, phys.boostCdSec - sinceBoost), iframe: left(T.oppImmUntil),
            kbTimer: Math.max(0, left(T.oppImmUntil) - phys.biteCdSec + 0.1) },
          arena, p, out
        );
        const leadMs = clamp(now + T.delayMs - cur.t, 0, 420);
        const dOpp = Math.hypot((cur.opp.x || 0) - (cur.me.x || 0), (cur.opp.y || 0) - (cur.me.y || 0));
        const foeLeadMs = dOpp < 30 ? 70 + (dOpp / 30) * 30 : leadMs;
        const foeAct = { cursorAngle: foe.angle, throttle: clamp(foe.speed / phys.baseSpeed, 0.15, 1), boost: false };
        const myAct = { cursorAngle: cur.me.angle, throttle: 0.5, boost: false };
        let boostUsed = T.myBoostAt + T.delayMs <= cur.t;
        const steps = Math.max(1, Math.round(leadMs / 1000 / STEP));
        const h = leadMs / 1000 / steps;
        for (let i = 0; i < steps; i++) {
          const at = cur.t + (i + 0.5) * h * 1000;
          const c = commandAt(at - T.delayMs);
          if (c) { myAct.cursorAngle = c.angle; myAct.throttle = c.throttle; }
          myAct.boost = false;
          if (!boostUsed && at >= T.myBoostAt + T.delayMs) { myAct.boost = true; boostUsed = true; s[Phys.P1 + Phys.EBCD] = 0; }
          const simMs = (i + 0.5) * h * 1000;
          if (simMs > foeLeadMs) foeAct.throttle = Math.min(foeAct.throttle, 0.35);
          Phys.stepArena(s, myAct, foeAct, h, p, s);
        }
        // Не подставляем фантомный 3с щит из экстраполяции: используем только подтверждённый observe().
        const endAt = cur.t + leadMs;
        s[Phys.P1_IFRAME] = Math.max(0, (T.myImmUntil - endAt) / 1000);
        s[Phys.P2_IFRAME] = Math.max(0, (T.oppImmUntil - endAt) / 1000);
        return { state: s, leadMs, foeCursor: foe.angle, foeThrottle: foeAct.throttle, gain: p.turnGain, delayMs: T.delayMs, overtime: T.overtime };
      }
    };
  }

  return { TICK_MS, BITE_HP_HARD, BITE_HP_OT_HARD, BITE_HP_SOFT, OVERTIME_RADIUS, OVERTIME_SEC, DELAYS, GAINS, isConfirmedBite, createTracker, inferCursor, motion, defaultDelayMs };
});
