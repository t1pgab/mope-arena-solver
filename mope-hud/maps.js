// Расширяемый реестр пресетов карт. Координаты moscow строго сверены с _D из BUM2pg4Z.js (8500x7500).
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.MopeMaps = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, () => {
  'use strict';

  const DEFAULT_MAP_ID = 'moscow';

  // Точная формула из BUM2pg4Z.js _D:
  // arctic: y 0..1350 (z=1 поверх land), desert: y 6150..7500 (z=1 поверх land),
  // land: x 1550..6950 y 1300..6200 (видимая часть y 1350..6150), left/right ocean z=0.
  const MAPS = {
    moscow: {
      id: 'moscow',
      name: 'Moscow',
      worldW: 8500,
      worldH: 7500,
      biomes: {
        arctic: { x1: 0, y1: 0, x2: 1, y2: 1350 / 7500, biome: 'arctic' },
        desert: { x1: 0, y1: 6150 / 7500, x2: 1, y2: 1, biome: 'desert' },
        ocean_left: { x1: 0, y1: 1350 / 7500, x2: 1550 / 8500, y2: 6150 / 7500, biome: 'ocean' },
        ocean_right: { x1: 6950 / 8500, y1: 1350 / 7500, x2: 1, y2: 6150 / 7500, biome: 'ocean' },
        land: { x1: 1550 / 8500, y1: 1350 / 7500, x2: 6950 / 8500, y2: 6150 / 7500, biome: 'land' }
      },
      rivers: [
        { id: 'river_top', x1: 1550 / 8500, y1: 0.36, x2: 6950 / 8500, y2: 0.395 },
        { id: 'river_bottom', x1: 1550 / 8500, y1: 0.64, x2: 6950 / 8500, y2: 0.675 }
      ],
      pois: {
        volcano: [{ id: 'volcano_0', type: 'volcano', x: 0.50, y: 0.51, r: 0.075, biome: 'land' }],
        mud: [
          { id: 'mud_0', type: 'mud', x: 0.24, y: 0.28, r: 0.032, biome: 'land' },
          { id: 'mud_1', type: 'mud', x: 0.27, y: 0.50, r: 0.032, biome: 'land' },
          { id: 'mud_2', type: 'mud', x: 0.37, y: 0.58, r: 0.032, biome: 'land' },
          { id: 'mud_3', type: 'mud', x: 0.60, y: 0.45, r: 0.032, biome: 'land' },
          { id: 'mud_4', type: 'mud', x: 0.60, y: 0.57, r: 0.032, biome: 'land' },
          { id: 'mud_5', type: 'mud', x: 0.76, y: 0.49, r: 0.032, biome: 'land' }
        ],
        lakes: [
          { id: 'lake_0', type: 'lake', x: 0.41, y: 0.26, r: 0.038, biome: 'land' },
          { id: 'lake_1', type: 'lake', x: 0.54, y: 0.29, r: 0.038, biome: 'land' },
          { id: 'lake_2', type: 'lake', x: 0.67, y: 0.28, r: 0.038, biome: 'land' },
          { id: 'lake_3', type: 'lake', x: 0.70, y: 0.56, r: 0.038, biome: 'land' },
          { id: 'lake_4', type: 'lake', x: 0.48, y: 0.75, r: 0.038, biome: 'land' },
          { id: 'lake_5', type: 'lake', x: 0.69, y: 0.74, r: 0.038, biome: 'land' }
        ],
        arctic_spots: [
          { id: 'arc_0', type: 'lake', x: 0.22, y: 0.09, r: 0.04, biome: 'arctic' },
          { id: 'arc_1', type: 'lake', x: 0.50, y: 0.085, r: 0.04, biome: 'arctic' },
          { id: 'arc_2', type: 'lake', x: 0.78, y: 0.09, r: 0.04, biome: 'arctic' }
        ],
        desert_spots: [
          { id: 'des_0', type: 'oasis', x: 0.26, y: 0.91, r: 0.045, biome: 'desert' },
          { id: 'des_1', type: 'oasis', x: 0.50, y: 0.91, r: 0.045, biome: 'desert' },
          { id: 'des_2', type: 'oasis', x: 0.74, y: 0.91, r: 0.045, biome: 'desert' }
        ],
        ocean_spots: [
          { id: 'oc_l0', type: 'ocean', x: 0.09, y: 0.34, r: 0.05, biome: 'ocean' },
          { id: 'oc_l1', type: 'ocean', x: 0.09, y: 0.64, r: 0.05, biome: 'ocean' },
          { id: 'oc_r0', type: 'ocean', x: 0.91, y: 0.34, r: 0.05, biome: 'ocean' },
          { id: 'oc_r1', type: 'ocean', x: 0.91, y: 0.64, r: 0.05, biome: 'ocean' }
        ]
      }
    }
  };

  const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);

  function getMap(mapId) {
    const k = String(mapId || DEFAULT_MAP_ID).toLowerCase();
    return MAPS[k] || MAPS[DEFAULT_MAP_ID];
  }

  function listMaps() {
    return Object.values(MAPS).map((m) => ({ id: m.id, name: m.name }));
  }

  function getBiomeRects(mapId, worldW, worldH) {
    const m = getMap(mapId);
    const W = worldW > 0 ? worldW : m.worldW;
    const H = worldH > 0 ? worldH : m.worldH;
    const out = {};
    for (const [k, b] of Object.entries(m.biomes)) {
      out[k] = {
        key: k,
        biome: b.biome,
        x0: b.x1 * W,
        y0: b.y1 * H,
        x1: b.x2 * W,
        y1: b.y2 * H
      };
    }
    return out;
  }

  function biomeAt(mapId, x, y, worldW, worldH) {
    const m = getMap(mapId);
    const W = worldW > 0 ? worldW : m.worldW;
    const H = worldH > 0 ? worldH : m.worldH;
    const nx = x / W;
    const ny = y / H;
    const b = m.biomes;
    if (ny < b.arctic.y2) return 'arctic';
    if (ny > b.desert.y1) return 'desert';
    if (nx < b.land.x1) return 'ocean';
    if (nx > b.land.x2) return 'ocean';
    return 'land';
  }

  function inRiver(mapId, x, y, worldW, worldH) {
    const m = getMap(mapId);
    const W = worldW > 0 ? worldW : m.worldW;
    const H = worldH > 0 ? worldH : m.worldH;
    const nx = x / W;
    const ny = y / H;
    for (const r of m.rivers || []) {
      if (nx >= r.x1 && nx <= r.x2 && ny >= r.y1 && ny <= r.y2) return true;
    }
    return false;
  }

  function getPois(mapId, worldW, worldH, refinedMap) {
    const m = getMap(mapId);
    const W = worldW > 0 ? worldW : m.worldW;
    const H = worldH > 0 ? worldH : m.worldH;
    const scale = Math.min(W, H);
    const out = [];
    for (const group of Object.keys(m.pois || {})) {
      for (const p of m.pois[group] || []) {
        const ref = refinedMap && refinedMap.get ? refinedMap.get(p.id) : null;
        out.push({
          id: p.id,
          type: p.type,
          group,
          biome: p.biome || 'land',
          x: ref ? ref.x : p.x * W,
          y: ref ? ref.y : p.y * H,
          r: ref ? ref.r : p.r * scale,
          refined: Boolean(ref)
        });
      }
    }
    return out;
  }

  function refinePoisFromTerrain(mapId, terrain, worldW, worldH, refinedMap) {
    if (!Array.isArray(terrain) || !refinedMap || typeof refinedMap.set !== 'function') return;
    const m = getMap(mapId);
    const W = worldW > 0 ? worldW : m.worldW;
    const H = worldH > 0 ? worldH : m.worldH;
    const snapMax = Math.max(W, H) * 0.11;

    for (const obj of terrain) {
      if (!obj || !Number.isFinite(obj.x) || !Number.isFinite(obj.y)) continue;
      const b = biomeAt(mapId, obj.x, obj.y, W, H);
      let group = null;
      if (obj.type === 'mud') group = 'mud';
      else if (obj.type === 'lake') group = b === 'arctic' ? 'arctic_spots' : 'lakes';
      else if (obj.type === 'volcano') group = 'volcano';
      else if (obj.type === 'puddle' && b === 'desert') group = 'desert_spots';
      else continue;

      const list = m.pois[group] || [];
      let best = null;
      let bestD = snapMax;
      for (const p of list) {
        const d = Math.hypot(obj.x - p.x * W, obj.y - p.y * H);
        if (d < bestD) { bestD = d; best = p; }
      }
      if (best) {
        refinedMap.set(best.id, {
          x: obj.x,
          y: obj.y,
          r: Math.max(40, obj.radius || (best.r * Math.min(W, H)))
        });
      }
    }
  }

  function nearestPointInRect(rect, x, y, margin) {
    const mx = Math.min(margin, Math.max(0, (rect.x1 - rect.x0) * 0.45));
    const my = Math.min(margin, Math.max(0, (rect.y1 - rect.y0) * 0.45));
    return {
      x: clamp(x, rect.x0 + mx, rect.x1 - mx),
      y: clamp(y, rect.y0 + my, rect.y1 - my)
    };
  }

  function biomeClearance(mapId, rect, x, y) {
    return Math.min(x - rect.x0, rect.x1 - x, y - rect.y0, rect.y1 - y);
  }

  function nearestPointForBiomes(mapId, allowedBiomes, x, y, worldW, worldH, margin) {
    const rects = getBiomeRects(mapId, worldW, worldH);
    const m = margin >= 0 ? margin : 180;
    let best = null;
    for (const r of Object.values(rects)) {
      if (!allowedBiomes.includes(r.biome)) continue;
      const pt = nearestPointInRect(r, x, y, m);
      const d = Math.hypot(pt.x - x, pt.y - y);
      if (!best || d < best.dist) best = { ...pt, biome: r.biome, rectKey: r.key, dist: d };
    }
    return best;
  }

  function registerMap(def) {
    if (!def || !def.id || !def.biomes) throw new Error('Invalid map preset');
    MAPS[String(def.id).toLowerCase()] = def;
  }

  return {
    DEFAULT_MAP_ID,
    MAPS,
    getMap,
    listMaps,
    registerMap,
    getBiomeRects,
    biomeAt,
    inRiver,
    getPois,
    refinePoisFromTerrain,
    nearestPointInRect,
    nearestPointForBiomes,
    biomeClearance
  };
});
