// Живая сетка плотности XP и опасности 16x16 без DOM-зависимостей (Browser / Node.js).
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.MopeFarmGrid = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, () => {
  'use strict';

  const GRID_N = 16;
  const DANGER_DECAY_MS = 42000; // хищник, который ушёл, не должен жечь клетку полторы минуты
  const VISIT_COOLDOWN_MS = 25000;
  const EMPTY_MEMORY_MS = 45000; // столько помним, что клетка на виду оказалась пустой

  function createGrid(worldW = 8500, worldH = 7500) {
    const count = GRID_N * GRID_N;
    return {
      n: GRID_N,
      worldW: worldW > 0 ? worldW : 8500,
      worldH: worldH > 0 ? worldH : 7500,
      xpDensity: new Float32Array(count),
      dangerHeat: new Float32Array(count),
      lastVisitedAt: new Float64Array(count),
      lastDangerAt: new Float64Array(count),
      lastXpAt: new Float64Array(count)
    };
  }

  function cellIndex(grid, x, y) {
    const cw = grid.worldW / grid.n;
    const ch = grid.worldH / grid.n;
    const cx = Math.max(0, Math.min(grid.n - 1, Math.floor(x / cw)));
    const cy = Math.max(0, Math.min(grid.n - 1, Math.floor(y / ch)));
    return cy * grid.n + cx;
  }

  function cellCenter(grid, idx) {
    const cw = grid.worldW / grid.n;
    const ch = grid.worldH / grid.n;
    const cx = idx % grid.n;
    const cy = Math.floor(idx / grid.n);
    return { x: (cx + 0.5) * cw, y: (cy + 0.5) * ch };
  }

  function update(grid, player, foods, threats, now, viewRadius = 900) {
    if (!grid || !player) return;
    const n = grid.n;
    const cw = grid.worldW / n;
    const ch = grid.worldH / n;

    // 1. Помечаем клетку игрока посещённой.
    const selfIdx = cellIndex(grid, player.x, player.y);
    grid.lastVisitedAt[selfIdx] = now;

    // 2. Агрегируем видимую еду по клеткам с экспоненциальным сглаживанием.
    const sumXp = new Float32Array(n * n);
    if (Array.isArray(foods)) {
      for (const f of foods) {
        if (!f || !Number.isFinite(f.x) || !Number.isFinite(f.y)) continue;
        const idx = cellIndex(grid, f.x, f.y);
        sumXp[idx] += Math.max(0, f.xpValue || 0);
      }
    }

    const minCx = Math.max(0, Math.floor((player.x - viewRadius) / cw));
    const maxCx = Math.min(n - 1, Math.floor((player.x + viewRadius) / cw));
    const minCy = Math.max(0, Math.floor((player.y - viewRadius) / ch));
    const maxCy = Math.min(n - 1, Math.floor((player.y + viewRadius) / ch));

    for (let cy = minCy; cy <= maxCy; cy++) {
      for (let cx = minCx; cx <= maxCx; cx++) {
        const idx = cy * n + cx;
        const obs = sumXp[idx];
        const prev = grid.xpDensity[idx];
        // Клетка видна не целиком: еду из видимой части учитываем, но пустой её не считаем.
        const farX = Math.max(Math.abs(cx * cw - player.x), Math.abs((cx + 1) * cw - player.x));
        const farY = Math.max(Math.abs(cy * ch - player.y), Math.abs((cy + 1) * ch - player.y));
        if (Math.hypot(farX, farY) > viewRadius) {
          // Край обзора раньше только рос: призрак еды тянул бота в пустоту.
          if (obs > 0) {
            grid.xpDensity[idx] = Math.max(prev * 0.85, obs);
            grid.lastXpAt[idx] = now;
          } else if (prev > 0) grid.xpDensity[idx] = prev * 0.94;
          continue;
        }
        grid.xpDensity[idx] = prev > 0 ? prev * 0.65 + obs * 0.35 : obs;
        grid.lastXpAt[idx] = now;
      }
    }

    // 3. Тепловая карта опасности от хищников.
    if (Array.isArray(threats)) {
      for (const t of threats) {
        if (!t || !Number.isFinite(t.x) || !Number.isFinite(t.y)) continue;
        const idx = cellIndex(grid, t.x, t.y);
        const weight = t.level === 'critical' ? 3.0 : t.level === 'high' ? 2.0 : 1.0;
        const stamp = (i, wgt) => {
          grid.dangerHeat[i] = Math.min(5, Math.max(decayedDanger(grid, i, now), 0) + wgt);
          grid.lastDangerAt[i] = now;
        };
        stamp(idx, weight * 0.35);
        const tcx = idx % n;
        const tcy = (idx / n) | 0;
        for (const [ox, oy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
          const nx = tcx + ox;
          const ny = tcy + oy;
          if (nx < 0 || ny < 0 || nx >= n || ny >= n) continue;
          stamp(ny * n + nx, weight * 0.12);
        }
      }
    }
  }

  function decayedDanger(grid, idx, now) {
    const dt = now - grid.lastDangerAt[idx];
    if (dt <= 0) return grid.dangerHeat[idx];
    if (dt >= DANGER_DECAY_MS) return 0;
    return grid.dangerHeat[idx] * (1 - dt / DANGER_DECAY_MS);
  }

  function getDangerAt(grid, x, y, now) {
    if (!grid) return 0;
    return decayedDanger(grid, cellIndex(grid, x, y), now);
  }

  // Выбор лучшей свежей безопасной клетки внутри родного биома.
  function pickBestCell(grid, x, y, isSafeFn, now, minDist = 260) {
    if (!grid) return null;
    const count = grid.n * grid.n;
    let best = null;
    for (let idx = 0; idx < count; idx++) {
      const c = cellCenter(grid, idx);
      if (isSafeFn && !isSafeFn(c.x, c.y)) continue;
      const dist = Math.hypot(c.x - x, c.y - y);
      if (dist < minDist) continue;

      // Неразведанной клетке даём небольшой аванс, недавно виденной пустой — почти ничего.
      const seenEmpty = grid.lastXpAt[idx] > 0 && now - grid.lastXpAt[idx] < EMPTY_MEMORY_MS && grid.xpDensity[idx] < 4;
      const xp = seenEmpty ? 2 : Math.max(8, grid.xpDensity[idx]);
      const danger = decayedDanger(grid, idx, now);
      const sinceVisit = now - (grid.lastVisitedAt[idx] || 0);
      const freshBonus = grid.lastVisitedAt[idx] === 0 ? 1.25 : (sinceVisit > VISIT_COOLDOWN_MS ? 1.1 : 0.45);
      const score = (xp * freshBonus) / (dist + 300) - danger * 0.35;
      if (!best || score > best.score) best = { idx, x: c.x, y: c.y, score, xp, danger };
    }
    return best;
  }

  return {
    GRID_N,
    DANGER_DECAY_MS,
    createGrid,
    cellIndex,
    cellCenter,
    update,
    getDangerAt,
    pickBestCell
  };
});
