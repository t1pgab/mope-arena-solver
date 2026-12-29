// Авто-майнер сложных моментов и офлайн-самообучение на записях боёв (fights-*.json).
// Использование:
//   node mope-solver/self-learn.js [--file path/to/fights.json] [--out mope-solver/mined-hard-windows.json] [--horizon 2500]
//   node mope-solver/self-learn.js --file fights.json --tune   (запускает подбор весов через train-value.js)
'use strict';
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { Phys, Solver, loadFights, findBites, argValue, dist } = require('./lib.js');

const outPath = argValue('out', path.join(__dirname, 'mined-hard-windows.json'));
const horizonMs = Math.max(800, Number(argValue('horizon', 2500)));
const runTune = process.argv.includes('--tune');

function extractFeatures(fr, who) {
  const op = who === 'p1' ? 'p2' : 'p1';
  const me = fr[who];
  const foe = fr[op];
  const ar = fr.arena;
  const dx = foe.x - me.x;
  const dy = foe.y - me.y;
  const d = Math.hypot(dx, dy) || 1;
  const toFoe = Math.atan2(dy, dx);
  const toMe = Phys.normAngle(toFoe + Math.PI);
  const myRearOpen = Math.abs(Phys.angleDiff(toFoe, me.angle)) / Math.PI;   // 1 = враг за спиной
  const foeRearOpen = Math.abs(Phys.angleDiff(toMe, foe.angle)) / Math.PI; // 1 = я за спиной врага
  const safeR1 = Math.max(12, ar.r - (me.radius || 43));
  const safeR2 = Math.max(12, ar.r - (foe.radius || 43));
  const dc1 = Math.hypot(me.x - ar.cx, me.y - ar.cy) / safeR1;
  const dc2 = Math.hypot(foe.x - ar.cx, foe.y - ar.cy) / safeR2;
  const wAdv = ((me.water ?? 100) - (foe.water ?? 100)) / 100;
  const smallRing = ar.r < 120 ? 1 : 0;
  return [
    1,                              // bias
    Phys.clamp(d / 120, 0, 2),      // normDist
    foeRearOpen - myRearOpen,       // angleAdvantage (+ хорошо мне)
    dc2 - dc1,                      // centerAdvantage (+ я ближе к центру)
    Math.max(0, dc1 - 0.8),         // myWallPressure
    Math.max(0, dc2 - 0.8),         // foeWallPressure
    wAdv,                           // waterAdvantage
    smallRing                       // smallRing
  ];
}

const FEAT_NAMES = ['bias', 'dist', 'angleAdv', 'centerAdv', 'myWall', 'foeWall', 'waterAdv', 'smallRing'];

// Решение (X^T X + lambda*I) w = X^T y методом Гаусса (0 зависимостей).
function solveRidge(X, y, lambda = 1.0) {
  const n = X.length;
  const d = X[0].length;
  const A = Array.from({ length: d }, () => new Float64Array(d));
  const b = new Float64Array(d);
  for (let i = 0; i < n; i++) {
    const xi = X[i];
    const yi = y[i];
    for (let r = 0; r < d; r++) {
      b[r] += xi[r] * yi;
      for (let c = 0; c < d; c++) A[r][c] += xi[r] * xi[c];
    }
  }
  for (let r = 0; r < d; r++) A[r][r] += r === 0 ? 1e-4 : lambda;

  // Гаусс с частичным выбором ведущего элемента.
  const M = A.map((row, r) => [...row, b[r]]);
  for (let col = 0; col < d; col++) {
    let piv = col;
    for (let r = col + 1; r < d; r++) if (Math.abs(M[r][col]) > Math.abs(M[piv][col])) piv = r;
    [M[col], M[piv]] = [M[piv], M[col]];
    const div = M[col][col] || 1e-9;
    for (let c = col; c <= d; c++) M[col][c] /= div;
    for (let r = 0; r < d; r++) {
      if (r === col) continue;
      const f = M[r][col];
      for (let c = col; c <= d; c++) M[r][c] -= f * M[col][c];
    }
  }
  return M.map((row) => row[d]);
}

function mineFight(f) {
  const fr = f.frames || [];
  const bites = findBites(fr);
  const hardWindows = [];
  let p1Bites = 0;
  let p2Bites = 0;
  let fireTicksP1 = 0;
  let stallFrames = 0;

  for (const b of bites) {
    if (b.by === 'p1') p1Bites++;
    else p2Bites++;
    // Вырезаем окна [-1200мс .. +300мс] вокруг каждого пропущенного p1 укуса (основной источник роста).
    if (b.victim === 'p1') {
      const win = fr.filter((x) => x.t >= b.t - 1200 && x.t <= b.t + 300);
      if (win.length >= 4) {
        hardWindows.push({
          arenaId: f.arenaId || f.id || 'unknown',
          speciesP1: f.p1Meta?.species || '',
          speciesP2: f.p2Meta?.species || '',
          biteAt: b.t,
          distAtBite: Math.round(b.at * 10) / 10,
          arenaR: Math.round((win[win.length - 1].arena?.r || 0) * 10) / 10,
          frames: win.length,
          botSummary: win.filter((x) => x.bot).slice(-3).map((x) => ({
            t: x.t, act: x.bot.act, mp: x.bot.mp || 'ENGAGE', os: x.bot.os || '', dly: x.bot.dly || 0, dsp: x.bot.dsp || 0
          }))
        });
      }
    }
  }
  for (const x of fr) {
    const ar = x.arena;
    if (ar && x.p1) {
      const dc = Math.hypot(x.p1.x - ar.cx, x.p1.y - ar.cy);
      if (dc + (x.p1.radius || 43) >= ar.r - 1) fireTicksP1++;
    }
    if (x.bot && x.bot.age > 260) stallFrames++;
  }
  return { arenaId: f.arenaId || f.id, p1Bites, p2Bites, fireTicksP1, stallFrames, hardWindows };
}

function main() {
  const fights = loadFights();
  if (!fights.length) {
    console.log('Нет боёв для анализа. Передайте --file path/to/fights.json');
    process.exit(1);
  }
  const allHard = [];
  const X = [];
  const y = [];

  console.log(`=== SELF-LEARN: анализ ${fights.length} боёв (горизонт оценки ${horizonMs}мс) ===`);
  for (const f of fights) {
    const rep = mineFight(f);
    allHard.push(...rep.hardWindows);
    console.log(`  бой ${rep.arenaId}: укусы p1:p2=${rep.p1Bites}:${rep.p2Bites} | огонь(p1)=${rep.fireTicksP1} тик | залипаний=${rep.stallFrames} | вырезано окон=${rep.hardWindows.length}`);

    // Формируем обучающие пары (состояние -> исход по укусам в ближайшие horizonMs).
    const fr = f.frames || [];
    const bites = findBites(fr);
    for (let i = 0; i < fr.length; i += 2) {
      const t = fr[i].t;
      let score = 0;
      for (const b of bites) {
        if (b.t > t && b.t <= t + horizonMs) {
          const decay = 1 - 0.5 * ((b.t - t) / horizonMs);
          score += (b.by === 'p1' ? 1 : -1) * decay;
        }
      }
      if (Math.abs(score) < 0.05) continue;
      X.push(extractFeatures(fr[i], 'p1'));
      y.push(Phys.clamp(score, -1.5, 1.5));
      // Симметричное зеркало со стороны p2 удваивает датасет без переобучения.
      X.push(extractFeatures(fr[i], 'p2'));
      y.push(Phys.clamp(-score, -1.5, 1.5));
    }
  }

  // Сохраняем авто-намайненные сложные окна.
  const outPayload = {
    generatedAt: new Date().toISOString(),
    sourceFights: fights.length,
    totalHardWindows: allHard.length,
    windows: allHard
  };
  fs.writeFileSync(outPath, JSON.stringify(outPayload, null, 2));
  console.log(`\nСохранено сложных окон: ${allHard.length} -> ${outPath}`);

  if (X.length >= 40) {
    // 80/20 split по порядку (без утечки соседних кадров).
    const split = Math.floor(X.length * 0.8);
    const w = solveRidge(X.slice(0, split), y.slice(0, split), 4.0);
    let okTrain = 0; let okVal = 0;
    const pred = (xi) => xi.reduce((acc, v, j) => acc + v * w[j], 0);
    for (let i = 0; i < split; i++) if (Math.sign(pred(X[i])) === Math.sign(y[i])) okTrain++;
    for (let i = split; i < X.length; i++) if (Math.sign(pred(X[i])) === Math.sign(y[i])) okVal++;
    console.log(`\nОбучена TD-модель оценки позиции на ${X.length} размеченных кадрах:`);
    console.log(`  точность знака исхода: train=${(100 * okTrain / split).toFixed(1)}%  val=${(100 * okVal / Math.max(1, X.length - split)).toFixed(1)}%`);
    const summary = FEAT_NAMES.map((name, i) => `${name}=${w[i].toFixed(3)}`).join('  ');
    console.log(`  веса TD-оценки: ${summary}`);

    const modelPath = path.join(__dirname, 'learned-value-model.json');
    fs.writeFileSync(modelPath, JSON.stringify({
      trainedAt: new Date().toISOString(),
      samples: X.length,
      horizonMs,
      valAcc: Number((okVal / Math.max(1, X.length - split)).toFixed(4)),
      features: FEAT_NAMES,
      weights: w.map((v) => Number(v.toFixed(5)))
    }, null, 2));
    console.log(`  модель сохранена -> ${modelPath}`);
  } else {
    console.log(`Недостаточно размеченных кадров (${X.length}) для обучения TD-модели.`);
  }

  if (runTune) {
    console.log('\nЗапуск офлайн-дообучения весов (train-value.js)...');
    execFileSync(process.execPath, [path.join(__dirname, 'train-value.js'), '--iters', '6', '--screen', '20', '--eval', '100'], { stdio: 'inherit' });
  }
}

if (require.main === module) main();
module.exports = { extractFeatures, solveRidge, mineFight };
