// Офлайн-тренер весов V(state): принимает кандидата ТОЛЬКО при >= 58% побед на >= 100 парных дуэлях
// и без ухудшения replay-test.js --set all. Автоматически исходники не перезаписывает.
// node mope-solver/train-value.js [--iters 8] [--screen 20] [--eval 100] [--seed 42]
'use strict';
const path = require('path');
const { execFileSync } = require('child_process');
const { argValue, Phys, Solver } = require('./lib.js');
const { SC, duel, pilot, load } = require('./duel-sim.js');

const iters = Math.max(1, Number(argValue('iters', 6)));
const screenN = Math.max(10, Math.ceil(Number(argValue('screen', 20)) / 2) * 2);
const evalN = Math.max(100, Math.ceil(Number(argValue('eval', 100)) / 2) * 2);
const seed0 = Number(argValue('seed', 42));
const baseDir = process.env.MOPE_HUD_DIR ? path.resolve(process.env.MOPE_HUD_DIR) : path.join(__dirname, '../mope-hud');
const baseKit = load(baseDir);
const rng = Solver.createRng(seed0 * 2654435761 + 17);

const SUITE = [
  ['normal', SC.normal],
  ['r85', SC.r85],
  ['bd80', SC.bd80],
  ['overtime', SC.overtime],
  ['noregen', SC.noregen]
];
const TUNABLE = ['threat', 'care', 'wall', 'boost', 'worst', 'rearIdle', 'backExpose', 'turnCommit'];
if ('center' in Solver.DEFAULT_WEIGHTS) TUNABLE.push('center');
if ('angleAdv' in Solver.DEFAULT_WEIGHTS) TUNABLE.push('angleAdv');
if ('waterAdv' in Solver.DEFAULT_WEIGHTS) TUNABLE.push('waterAdv');

function pairedMatch(candW, refW, count, baseSeed) {
  let w = 0; let l = 0; let d = 0; let b1 = 0; let b2 = 0;
  const candKit = { ...baseKit, w: candW };
  const refKit = { ...baseKit, w: refW };
  const pairs = Math.ceil(count / 2);
  for (let i = 0; i < pairs; i++) {
    const [, sc] = SUITE[i % SUITE.length];
    const seed = baseSeed + i;
    const rA = duel(seed, sc, () => pilot(candKit, 'p1', sc), () => pilot(refKit, 'p2', sc));
    const dA = rA.hp1 - rA.hp2;
    if (Math.abs(dA) < 3) d++; else if (dA > 0) w++; else l++;
    b1 += rA.b1; b2 += rA.b2;

    const rB = duel(seed, sc, () => pilot(refKit, 'p1', sc), () => pilot(candKit, 'p2', sc));
    const dB = rB.hp2 - rB.hp1;
    if (Math.abs(dB) < 3) d++; else if (dB > 0) w++; else l++;
    b1 += rB.b2; b2 += rB.b1;
  }
  const decisive = w + l;
  return { w, l, d, b1, b2, winPct: decisive ? w / decisive : 0.5, total: w + l + d };
}

function mutate(weights, scale) {
  const out = { ...weights };
  for (const k of TUNABLE) {
    if (!Number.isFinite(out[k])) continue;
    const factor = 1 + (rng() * 2 - 1) * scale;
    let v = out[k] * factor;
    if (k === 'worst') v = Phys.clamp(v, 0.25, 0.85);
    else if (k === 'care') v = Phys.clamp(v, 0.85, 1.8);
    else v = Math.max(0.05, v);
    out[k] = Math.round(v * 1000) / 1000;
  }
  return out;
}

const baseW = { ...Solver.DEFAULT_WEIGHTS };
let bestW = baseW;
let bestScreen = 0.5;
console.log(`train-value: база=${baseDir} iters=${iters} screen=${screenN} eval=${evalN}`);
for (let it = 0; it < iters; it++) {
  const cand = mutate(bestW, it < iters / 2 ? 0.20 : 0.10);
  const res = pairedMatch(cand, baseW, screenN, seed0 + it * 100);
  console.log(`  iter ${it + 1}/${iters}: screen ${res.w}-${res.l}-${res.d} (${(res.winPct * 100).toFixed(1)}%) укусы ${res.b1}:${res.b2}`);
  if (res.winPct > bestScreen) { bestScreen = res.winPct; bestW = cand; }
}

if (bestW === baseW) {
  console.log('REJECTED: ни один кандидат не обогнал базу на screening.');
  process.exit(0);
}

console.log(`\nПолная парная проверка лучшего кандидата (${evalN} дуэлей)...`);
const ev = pairedMatch(bestW, baseW, evalN, seed0 + 90000);
console.log(`EVAL: ${ev.w}-${ev.l}-${ev.d} (${(ev.winPct * 100).toFixed(1)}%) укусы ${ev.b1}:${ev.b2}`);

let replayOk = false;
if (ev.winPct >= 0.58) {
  const wArg = Object.entries(bestW).map(([k, v]) => `${k}=${v}`).join(',');
  const parseReplay = (txt) => {
    const m = txt.match(/bite\[-(\d+)\/\+(\d+):(\d+)\]\s+free\[-(\d+)\/\+(\d+):(\d+)\]/);
    return m ? { bt: +m[1], bg: +m[2], ft: +m[4], fg: +m[5] } : null;
  };
  const rBase = parseReplay(execFileSync(process.execPath, [path.join(__dirname, 'replay-test.js')], { encoding: 'utf8' }));
  const rCand = parseReplay(execFileSync(process.execPath, [path.join(__dirname, 'replay-test.js'), '--w', wArg], { encoding: 'utf8' }));
  console.log('replay base:', rBase, 'cand:', rCand);
  replayOk = Boolean(rBase && rCand && rCand.bt <= rBase.bt && rCand.ft <= rBase.ft && (rCand.bg - rCand.bt) >= (rBase.bg - rBase.bt) && (rCand.fg - rCand.ft) >= (rBase.fg - rBase.ft));
}

if (ev.winPct >= 0.58 && replayOk) {
  console.log('ACCEPTED:', JSON.stringify(bestW));
} else {
  console.log(`REJECTED: winPct=${(ev.winPct * 100).toFixed(1)}% (нужно >=58%), replayOk=${replayOk}`);
}
