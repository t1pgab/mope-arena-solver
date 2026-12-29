// Общие помощники офлайн-инструментов: чтение записей, укусы, рывки, статистика.
'use strict';
const fs = require('fs');
const path = require('path');

const HUD = process.env.MOPE_HUD_DIR ? path.resolve(process.env.MOPE_HUD_DIR) : path.join(__dirname, '..', 'mope-hud');
const Phys = require(path.join(HUD, 'core/arena-physics.js'));
const Solver = require(path.join(HUD, 'core/arena-solver.js'));
const Predictor = require(path.join(HUD, 'core/predictor.js'));

function argValue(name, def) {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 && process.argv[i + 1] !== undefined ? process.argv[i + 1] : def;
}

// Файлы записей: --file <путь>, иначе все fights-*.json рядом со скриптами.
function loadFights() {
  const one = argValue('file', '');
  const files = one ? [path.resolve(one)]
    : fs.readdirSync(__dirname).filter((f) => /^fights-.*\.json$/.test(f)).map((f) => path.join(__dirname, f));
  const out = [];
  for (const f of files) {
    JSON.parse(fs.readFileSync(f, 'utf8')).fights.forEach((x, i) => out.push({ ...x, index: i, file: path.basename(f) }));
  }
  return out;
}

const dist = (f) => Math.hypot(f.p1.x - f.p2.x, f.p1.y - f.p2.y);

function findBites(frames) {
  const bites = [];
  for (let k = 1; k < frames.length; k++) {
    const a = frames[k - 1];
    const b = frames[k];
    for (const [me, op] of [['p1', 'p2'], ['p2', 'p1']]) {
      const drop = a[op].hp - b[op].hp;
      // Чистый укус: здоровье упало на 6..14 и у нападающего вырос biteCombo в этом или соседнем кадре.
      if (drop < 6 || drop > 14) continue;
      const c = frames[Math.min(frames.length - 1, k + 1)];
      if (Math.max(b[me].biteCombo, c[me].biteCombo) <= frames[Math.max(0, k - 2)][me].biteCombo && a[me].biteCombo < 7) continue;
      const prev = bites.filter((x) => x.by === me).pop();
      if (prev && b.t - prev.t < 1500) continue;
      bites.push({ k, t: b.t, by: me, victim: op, drop, before: dist(a), at: dist(b), radius: b[me].radius });
    }
  }
  return bites;
}

function boostStarts(frames, who) {
  const out = [];
  for (let k = 1; k < frames.length; k++) {
    if (frames[k][who].boosting && !frames[k - 1][who].boosting) out.push(k);
  }
  return out;
}

function pct(arr, q) {
  if (!arr.length) return NaN;
  const s = [...arr].sort((x, y) => x - y);
  return s[Math.min(s.length - 1, Math.floor(q * s.length))];
}
const r1 = (v) => Math.round(v * 10) / 10;
const stat = (a) => `n=${a.length} min=${r1(pct(a, 0))} p50=${r1(pct(a, 0.5))} p90=${r1(pct(a, 0.9))} max=${r1(pct(a, 1))}`;

module.exports = { HUD, Phys, Solver, Predictor, argValue, loadFights, dist, findBites, boostStarts, pct, r1, stat };
