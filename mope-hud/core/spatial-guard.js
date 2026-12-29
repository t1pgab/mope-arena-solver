// Минимальный пространственный барьер (без DOM): ТОЛЬКО границы мира/чужих биомов и объекты с прямым уроном.
// Озёра, реки, грязь, холмы, камни, кусты и деревья свободно проходимы.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.MopeSpatialGuard = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, () => {
  'use strict';

  const WORLD_MARGIN = 110;
  const BIOME_MARGIN = 100;
  const TARGET_BORDER_MARGIN = 40;
  const RETURN_DEPTH = 200;
  const ZONE_SCAN_RANGE = 750;
  const HAZARD_PAD = 20;
  const BLACKLIST_PAD = 24;
  const NO_BORDER = 1e4;      // запрещённых биомов на карте нет
  const RAY_COUNT = 24;
  const RAY_STEP = (Math.PI * 2) / RAY_COUNT;

  const LETHAL_FOODS = new Set(['cactus', 'cactus_small']);
  const LETHAL_TERRAIN = new Set(['flytrap_head', 'flytrap', 'venus_flytrap', 'lava', 'lava_pool', 'fire', 'poison_lake']);

  const angleDiff = (a, b) => Math.atan2(Math.sin(a - b), Math.cos(a - b));
  const normAngle = (a) => Math.atan2(Math.sin(a), Math.cos(a));

  function pointInOrientedRect(rx, ry, rw, rh, ang, x, y, pad = 0) {
    const c = Math.cos(-ang);
    const s = Math.sin(-ang);
    const dx = x - rx;
    const dy = y - ry;
    const lx = dx * c - dy * s;
    const ly = dx * s + dy * c;
    return Math.abs(lx) <= rw * 0.5 + pad && Math.abs(ly) <= rh * 0.5 + pad;
  }

  // Запас до ближайшего запрещённого биома; снаружи — отрицательная глубина.
  // Общая граница двух разрешённых биомов не считается, край мира проверяется отдельно.
  function biomeClearanceForAllowed(rects, allowed, x, y) {
    let best = -Infinity;
    for (let i = 0; i < rects.length; i++) {
      const r = rects[i];
      if (!allowed.includes(r.biome)) continue;
      const cl = Math.min(x - r.x0, r.x1 - x, y - r.y0, r.y1 - y);
      if (cl > best) best = cl;
    }
    if (best < 0) return best;
    let gap = NO_BORDER;
    for (let i = 0; i < rects.length; i++) {
      const r = rects[i];
      if (allowed.includes(r.biome)) continue;
      const dx = Math.max(r.x0 - x, 0, x - r.x1);
      const dy = Math.max(r.y0 - y, 0, y - r.y1);
      const d = Math.hypot(dx, dy);
      if (d < gap) gap = d;
    }
    return gap;
  }

  function collectAllowedRects(maps, mapId, worldW, worldH) {
    if (maps?.getBiomeRects) {
      return Object.values(maps.getBiomeRects(mapId, worldW, worldH));
    }
    const sx = worldW / 8500;
    const sy = worldH / 7500;
    return [
      { key: 'arctic', biome: 'arctic', x0: 0, y0: 0, x1: worldW, y1: 1350 * sy },
      { key: 'desert', biome: 'desert', x0: 0, y0: 6150 * sy, x1: worldW, y1: worldH },
      { key: 'land', biome: 'land', x0: 1550 * sx, y0: 1350 * sy, x1: 6950 * sx, y1: 6150 * sy },
      { key: 'ocean_left', biome: 'ocean', x0: 0, y0: 1350 * sy, x1: 1550 * sx, y1: 6150 * sy },
      { key: 'ocean_right', biome: 'ocean', x0: 6950 * sx, y0: 1350 * sy, x1: worldW, y1: 6150 * sy }
    ];
  }

  // Только объекты с прямым уроном: cactus/cactus_small, lava/lava_pool, venus_flytrap/flytrap, fire, poison_lake, hazardBlacklist.
  function buildForbiddenZones(opts) {
    const p = opts.player;
    const mob = opts.mob || {};
    const pr = p.radius || 22;
    const terrain = opts.terrain || [];
    const entities = opts.entities || [];
    const hazardBlacklist = opts.hazardBlacklist || null;
    const now = opts.now || 0;
    const lavaPuddleId = opts.lavaPuddleId ?? 3;
    const allowCactus = Boolean(opts.allowCactus);
    const scanRange = opts.scanRange || ZONE_SCAN_RANGE;
    const zones = [];

    for (let i = 0; i < terrain.length; i++) {
      const e = terrain[i];
      if (!e) continue;
      const r = e.radius || Math.max(8, (e.w || 20) * 0.5);
      if (Math.hypot(e.x - p.x, e.y - p.y) - r > scanRange) continue;
      const isLava = (e.type === 'puddle' && e.species === lavaPuddleId) || e.type === 'lava_pool' || e.type === 'lava';
      const lavaType = e.type === 'lava' || e.type === 'lava_pool';
      const lethal = (LETHAL_TERRAIN.has(e.type) && !(lavaType && mob.lavaSafe)) || (isLava && !mob.lavaSafe);
      if (lethal) {
        zones.push({ id: e.id, kind: 'lethal', label: e.type, x: e.x, y: e.y, r, pad: pr + HAZARD_PAD, shape: 'circle' });
      }
    }

    for (let i = 0; i < entities.length; i++) {
      const e = entities[i];
      if (!e || e.id === p.id) continue;
      const sp = String(e.species || '').toLowerCase();
      if (!LETHAL_FOODS.has(sp)) continue;
      if ((sp === 'cactus' || sp === 'cactus_small') && allowCactus) continue;
      const r = e.radius || 22;
      if (Math.hypot(e.x - p.x, e.y - p.y) - r > scanRange) continue;
      zones.push({ id: e.id, kind: 'lethal', label: sp, x: e.x, y: e.y, r, pad: pr + HAZARD_PAD, shape: 'circle' });
    }

    if (hazardBlacklist && typeof hazardBlacklist.forEach === 'function') {
      hazardBlacklist.forEach((item, id) => {
        if (!item || item.until <= now) return;
        zones.push({
          id, kind: 'blacklist', label: item.label || 'pain', x: item.x, y: item.y,
          r: item.r || 24, pad: pr + BLACKLIST_PAD, shape: 'circle'
        });
      });
    }

    return zones;
  }

  function zoneHit(z, x, y, extraPad = 0) {
    if (z.shape === 'rect') {
      return pointInOrientedRect(z.x, z.y, z.w, z.h, z.angle || 0, x, y, z.pad + extraPad);
    }
    return Math.hypot(x - z.x, y - z.y) <= z.r + z.pad + extraPad;
  }

  function isTargetBlocked(x, y, ctx) {
    const W = ctx.worldW;
    const H = ctx.worldH;
    if (x < 40 || y < 40 || x > W - 40 || y > H - 40) return true;

    const rects = ctx.biomeRects;
    const allowed = ctx.allowedBiomes;
    const bBorder = ctx.targetBorderMargin ?? TARGET_BORDER_MARGIN;
    if (rects && allowed) {
      const cl = biomeClearanceForAllowed(rects, allowed, x, y);
      if (cl < bBorder) return true;
    }

    const zones = ctx.zones || [];
    for (let i = 0; i < zones.length; i++) {
      const z = zones[i];
      if (z.kind !== 'lethal' && z.kind !== 'blacklist') continue;
      if (zoneHit(z, x, y, 0)) return true;
    }
    return false;
  }

  // Пропускает desiredAngle БЕЗ ИЗМЕНЕНИЙ, если прямо по курсу нет границы мира, чужого биома или объекта с прямым уроном.
  function chooseSafeSteerAngle(desiredAngle, ctx) {
    const p = ctx.player;
    const pr = p.radius || 22;
    const W = ctx.worldW;
    const H = ctx.worldH;
    const worldMargin = ctx.worldMargin ?? WORLD_MARGIN;
    const biomeMargin = ctx.biomeMargin ?? BIOME_MARGIN;
    const rects = ctx.biomeRects || [];
    const allowed = ctx.allowedBiomes || ['land'];
    const zones = ctx.zones || [];
    const prevBias = ctx.sideBias || 0;
    const curClear = biomeClearanceForAllowed(rects, allowed, p.x, p.y);
    const outsideBiome = curClear < 0;
    const urgent = Boolean(ctx.urgent);
    const returning = Boolean(ctx.returning);
    const goalDist = Number.isFinite(ctx.goalDist) ? ctx.goalDist : Infinity;

    const maxProbe = Number.isFinite(ctx.maxProbe) ? ctx.maxProbe
      : urgent || returning ? 260 : Math.max(pr + 30, Math.min(260, goalDist + pr + 10));
    const probes = [pr + 24, 90, 175, 250].filter((d) => d <= maxProbe + 5);
    if (!probes.length) probes.push(pr + 20);
    const pWeights = [1.8, 1.3, 0.85, 0.45];

    const cleanDesired = normAngle(desiredAngle);
    let bestAngle = cleanDesired;
    let bestCost = Infinity;
    let desiredBlocked = false;
    let bestBias = prevBias;
    let dangerHits = 0;

    for (let i = 0; i < RAY_COUNT; i++) {
      const ang = normAngle(cleanDesired + (i === 0 ? 0 : ((i & 1) ? 1 : -1) * Math.ceil(i / 2) * RAY_STEP));
      const diff = angleDiff(ang, cleanDesired);
      let cost = (1 - Math.cos(diff)) * 2.4;
      if (i > 0 && desiredBlocked && prevBias !== 0 && Math.abs(diff) > 0.2 && Math.sign(diff) === prevBias) cost -= 0.16;

      let rayBlocked = false;
      const ca = Math.cos(ang);
      const sa = Math.sin(ang);

      for (let k = 0; k < probes.length; k++) {
        const dist = probes[k];
        const wt = pWeights[k];
        const sx = p.x + ca * dist;
        const sy = p.y + sa * dist;

        // 1. Границы мира. За целью бот не едет, поэтому дальше неё край не проверяем.
        const reach = urgent || returning ? dist : Math.min(dist, goalDist);
        const wx = p.x + ca * reach;
        const wy = p.y + sa * reach;
        if (wx < worldMargin || wy < worldMargin || wx > W - worldMargin || wy > H - worldMargin) {
          const edgeGap = Math.min(wx, wy, W - wx, H - wy);
          const curGap = Math.min(p.x, p.y, W - p.x, H - p.y);
          if (edgeGap <= curGap + 2) {
            cost += (edgeGap < 30 ? 22 : 9) * wt;
            rayBlocked = true;
          }
        }

        // 2. Граница родного биома.
        if (rects.length) {
          const cl = biomeClearanceForAllowed(rects, allowed, Math.min(W, Math.max(0, sx)), Math.min(H, Math.max(0, sy)));
          if (outsideBiome || returning) {
            if (cl < curClear) { cost += 14 * wt; rayBlocked = true; }
            else cost -= Math.min(180, cl - curClear) * 0.015 * wt;
          } else if (cl < biomeMargin) {
            if (cl < 0) {
              cost += (urgent ? 8 : 26) * wt;
              rayBlocked = true;
            } else {
              cost += ((biomeMargin - cl) / biomeMargin) * (urgent ? 2.0 : 6.0) * wt;
              if (cl < 35) rayBlocked = true;
            }
          }
        }

        // 3. Только объекты с прямым уроном (cactus, lava, flytrap, blacklist).
        for (let j = 0; j < zones.length; j++) {
          const z = zones[j];
          if (z.kind !== 'lethal' && z.kind !== 'blacklist') continue;
          if (!zoneHit(z, sx, sy, -4)) continue;
          cost += 35 * wt;
          rayBlocked = true;
          dangerHits++;
        }
      }

      if (i === 0) {
        if (!rayBlocked) {
          // Курс чист: пропускаем desiredAngle БЕЗ ИЗМЕНЕНИЙ.
          return { angle: cleanDesired, blocked: false, sideBias: 0, dangerHits: 0 };
        }
        desiredBlocked = true;
      }

      if (cost < bestCost) {
        bestCost = cost;
        bestAngle = ang;
        bestBias = Math.abs(diff) > 0.2 ? Math.sign(diff) : prevBias;
      }
    }

    return {
      angle: bestAngle,
      blocked: desiredBlocked,
      sideBias: desiredBlocked ? bestBias : 0,
      dangerHits
    };
  }

  return {
    WORLD_MARGIN,
    BIOME_MARGIN,
    TARGET_BORDER_MARGIN,
    RETURN_DEPTH,
    ZONE_SCAN_RANGE,
    HAZARD_PAD,
    BLACKLIST_PAD,
    LETHAL_FOODS,
    LETHAL_TERRAIN,
    collectAllowedRects,
    biomeClearanceForAllowed,
    buildForbiddenZones,
    isTargetBlocked,
    chooseSafeSteerAngle,
    pointInOrientedRect
  };
});
