// Выбор цели без метаний (чистый модуль без DOM, Browser / Node.js).
//
// Два принципа:
//   1. Еда оценивается кучами, а не поштучно: сколько XP реально собрать за ближайшие секунды с учётом дороги.
//   2. Решение принимается один раз и удерживается. Сменить его может только исчезнувшая цель,
//      заметно лучшая альтернатива, которая держится лучше дольше CONFIRM_MS, или опасность.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.MopeTargetBrain = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, () => {
  'use strict';

  const PILE_RADIUS = 190;       // еда в этом радиусе считается одной кучей
  const MAX_ITEMS = 160;
  const MAX_PILES = 24;
  const CONFIRM_MS = 450;        // соперник должен быть лучше непрерывно столько времени
  const FRESH_MS = 2500;         // сразу после выбора сменить кучу ещё труднее
  const TRIP_STALL_MS = 6000;    // нет приближения к точке перехода: точка недостижима
  const HUNT_STALL_MS = 4500;    // жертва не приближается и не теряет HP
  const BITE_TIMEOUT_MS = 1800;

  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  const dist = (a, b) => Math.hypot(b.x - a.x, b.y - a.y);
  const angleDiff = (a, b) => Math.atan2(Math.sin(a - b), Math.cos(a - b));

  function createMemory() {
    return {
      cruise: 0,
      pile: null,       // { x, y, since, count, score }
      rival: null,      // { x, y, since }: претендент на замену кучи
      item: null,       // { id }: что едим прямо сейчас
      bite: null,       // { id, since }: попутная еда
      skipBites: new Map(),
      hunt: null,       // { id, bestD, hp, progressAt }
      trip: null,       // { key, kind, label, x, y, r, bestD, progressAt }
      finishedTrip: '',
      focusKey: '',
      switches: []
    };
  }

  // Скорость для оценок. Мгновенная скорость скачет, и из-за неё раньше скакал рейтинг целей:
  // разгон учитываем быстро, торможение почти не учитываем.
  function cruise(mem, measured) {
    const v = clamp(Number(measured) || 0, 0, 700);
    if (!mem.cruise) mem.cruise = clamp(v, 170, 700);
    else mem.cruise += (v - mem.cruise) * (v > mem.cruise ? 0.15 : 0.004);
    mem.cruise = clamp(mem.cruise, 140, 700);
    return mem.cruise;
  }

  // bias 0..100: 0 — ближайшая еда, 100 — самые большие скопления.
  function tuning(bias) {
    const k = clamp(Number.isFinite(bias) ? bias : 65, 0, 100) / 100;
    return {
      window: 1 + k * 5.5,     // минимальное окно оценки: одиночная ягода «в упор» не выглядит выгодной
      horizon: 8 + k * 7,      // за сколько секунд считаем добычу
      stay: 1.35 + k * 0.35    // во сколько раз соперник должен быть лучше
    };
  }

  // items: [{ id, x, y, d, reach, worth, eat, risk }]
  // d — расстояние до края еды, reach — то же с поправкой на скорость поверхности,
  // worth — ценность, eat — секунды на поедание, risk — множитель 0..1.
  function summarize(members, speed, tune, committed) {
    let sx = 0;
    let sy = 0;
    let worth = 0;
    let eat = 0;
    let risk = 0;
    let near = Infinity;
    let reach = Infinity;
    const kinds = new Map();
    for (const m of members) {
      sx += m.x * m.worth;
      sy += m.y * m.worth;
      worth += m.worth;
      eat += m.eat;
      risk += m.risk * m.worth;
      if (m.d < near) near = m.d;
      if (m.reach < reach) reach = m.reach;
      kinds.set(m.species, (kinds.get(m.species) || 0) + m.worth);
    }
    const n = members.length;
    const safeWorth = worth > 0 ? worth : n;
    const x = sx / safeWorth;
    const y = sy / safeWorth;
    let spread = 0;
    for (const m of members) spread += Math.hypot(m.x - x, m.y - y);
    spread /= n;
    const hopPx = n > 1 ? clamp((2.2 * spread) / Math.sqrt(n), 14, PILE_RADIUS) : 0;
    const perItem = eat / n + hopPx / speed;
    const travel = reach / speed;
    const eaten = Math.min(n, Math.max(1, (tune.horizon - travel) / perItem));
    const gain = (worth / n) * eaten;
    const rate = gain / Math.max(tune.window, travel + eaten * perItem);
    let species = '';
    let top = 0;
    for (const [k, v] of kinds) if (v > top) { top = v; species = k; }
    return {
      x, y, count: n, worth, near, spread, species, mixed: kinds.size > 1, members, committed,
      score: rate * (worth > 0 ? risk / worth : 0.4)
    };
  }

  function buildPiles(items, speed, tune, anchor) {
    const list = items.length > MAX_ITEMS ? items.slice().sort((a, b) => a.d - b.d).slice(0, MAX_ITEMS) : items;
    const n = list.length;
    const piles = [];
    if (!n) return piles;
    const taken = new Uint8Array(n);
    const R2 = PILE_RADIUS * PILE_RADIUS;

    const collect = (cx, cy, committed) => {
      const members = [];
      for (let i = 0; i < n; i++) {
        if (taken[i]) continue;
        const dx = list[i].x - cx;
        const dy = list[i].y - cy;
        if (dx * dx + dy * dy <= R2) {
          taken[i] = 1;
          members.push(list[i]);
        }
      }
      if (members.length) piles.push(summarize(members, speed, tune, committed));
    };

    // Уже выбранная куча собирается первой, поэтому её границы не меняются от кадра к кадру.
    if (anchor) collect(anchor.x, anchor.y, true);

    const weight = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      weight[i] += list[i].worth;
      for (let j = i + 1; j < n; j++) {
        const dx = list[i].x - list[j].x;
        const dy = list[i].y - list[j].y;
        const d2 = dx * dx + dy * dy;
        if (d2 > R2) continue;
        const k = 1 - 0.5 * (d2 / R2);
        weight[i] += list[j].worth * k;
        weight[j] += list[i].worth * k;
      }
    }
    while (piles.length < MAX_PILES) {
      let seed = -1;
      for (let i = 0; i < n; i++) {
        if (!taken[i] && (seed < 0 || weight[i] > weight[seed])) seed = i;
      }
      if (seed < 0) break;
      collect(list[seed].x, list[seed].y, false);
    }
    return piles.sort((a, b) => b.score - a.score);
  }

  const isInside = (pile, p) => pile.near < 90 || Math.hypot(pile.x - p.x, pile.y - p.y) < PILE_RADIUS;

  function adoptPile(mem, pile, now, keepSince) {
    mem.pile = { x: pile.x, y: pile.y, since: keepSince ?? now, count: pile.count, score: pile.score };
    mem.rival = null;
    return pile;
  }

  function choosePile(mem, piles, p, now, tune) {
    if (!piles.length) {
      mem.pile = null;
      mem.rival = null;
      return null;
    }
    const best = piles[0];
    const cur = mem.pile ? piles.find((q) => q.committed) : null;
    if (!cur) return adoptPile(mem, best, now);

    const since = mem.pile.since;
    if (best !== cur) {
      const need = isInside(cur, p) ? tune.stay * 1.2 : now - since < FRESH_MS ? tune.stay * 1.35 : tune.stay;
      if (best.score > cur.score * need) {
        const same = mem.rival && Math.hypot(mem.rival.x - best.x, mem.rival.y - best.y) < PILE_RADIUS;
        if (!same) mem.rival = { x: best.x, y: best.y, since: now };
        else if (now - mem.rival.since >= CONFIRM_MS) {
          mem.item = null;
          return adoptPile(mem, best, now);
        }
      } else mem.rival = null;
    } else mem.rival = null;

    const rival = mem.rival;
    adoptPile(mem, cur, now, since);
    mem.rival = rival;
    return cur;
  }

  // Порядок поедания внутри кучи: ценное и близкое, без лишних разворотов. Начатое доедаем.
  function chooseItem(mem, pile, p, heading, speed) {
    const value = (m) => {
      const turn = Number.isFinite(heading) ? Math.abs(angleDiff(Math.atan2(m.y - p.y, m.x - p.x), heading)) : 0;
      return m.worth / (m.reach / speed + m.eat + 0.35 + turn * 0.16);
    };
    let best = null;
    let bestV = -Infinity;
    let lock = null;
    for (const m of pile.members) {
      const v = value(m);
      if (v > bestV) { bestV = v; best = m; }
      if (mem.item && m.id === mem.item.id) lock = m;
    }
    if (lock && lock !== best && !(bestV > value(lock) * 1.8 && best.d < lock.d * 0.5)) best = lock;
    mem.item = { id: best.id };
    return best;
  }

  // Попутная еда: крюк должен быть маленьким. То, что лежит ровно на пути, съедим и так.
  function chooseBite(mem, items, p, target, now) {
    for (const [id, until] of mem.skipBites) if (until <= now) mem.skipBites.delete(id);
    if (!target) { mem.bite = null; return null; }
    const direct = dist(p, target);
    if (mem.bite) {
      const held = items.find((m) => m.id === mem.bite.id);
      if (held && held.d < 240 && now - mem.bite.since < BITE_TIMEOUT_MS) return held;
      if (held) mem.skipBites.set(held.id, now + 4000);
      mem.bite = null;
    }
    if (direct < 160) return null;
    const course = Math.atan2(target.y - p.y, target.x - p.x);
    let best = null;
    for (const m of items) {
      if (m.id === target.id || m.d > 180 || m.risk < 0.6 || mem.skipBites.has(m.id)) continue;
      if (Math.abs(angleDiff(Math.atan2(m.y - p.y, m.x - p.x), course)) > 0.75) continue;
      const detour = dist(p, m) + dist(m, target) - direct;
      if (detour < 6 || detour > clamp(25 + m.worth, 30, 100)) continue;
      const v = m.worth / (detour + 20);
      if (!best || v > best.v) best = { m, v };
    }
    if (!best) return null;
    mem.bite = { id: best.m.id, since: now };
    return best.m;
  }

  // candidates: [{ id, d, hp, range, score, need }]. Начатую охоту доводим до конца или бросаем с баном.
  function chooseHunt(mem, candidates, rivalScore, now) {
    const h = mem.hunt;
    if (h) {
      const cur = candidates.find((c) => c.id === h.id);
      if (cur) {
        if (cur.d < h.bestD - 15 || cur.hp < h.hp) {
          h.bestD = Math.min(h.bestD, cur.d);
          h.hp = cur.hp;
          h.progressAt = now;
        }
        if (now - h.progressAt <= HUNT_STALL_MS && cur.d <= cur.range * 1.35) return { target: cur, giveUp: '' };
        mem.hunt = null;
        return { target: null, giveUp: h.id };
      }
      mem.hunt = null;
    }
    let best = null;
    for (const c of candidates) {
      if (c.d > c.range || c.score < rivalScore * c.need) continue;
      if (!best || c.score > best.score) best = c;
    }
    if (!best) return { target: null, giveUp: '' };
    mem.hunt = { id: best.id, bestD: best.d, hp: best.hp, progressAt: now };
    return { target: best, giveUp: '' };
  }

  // Переход к далёкой точке (спот, вода, разведка): держим её до прибытия.
  function keepTrip(mem, p, now, isSafe) {
    const t = mem.trip;
    if (!t) return null;
    const d = dist(p, t);
    if (d < t.bestD - 20) {
      t.bestD = d;
      t.progressAt = now;
    }
    if (d > Math.max(120, t.r * 0.6) && now - t.progressAt < TRIP_STALL_MS && isSafe(t)) return t;
    mem.finishedTrip = t.key;
    mem.trip = null;
    return null;
  }

  function startTrip(mem, t, p, now) {
    mem.trip = { ...t, r: t.r || 80, bestD: dist(p, t), progressAt: now };
    return mem.trip;
  }

  // Счётчик смен цели за минуту: по нему видно, мечется бот или нет.
  function noteFocus(mem, key, now) {
    if (key && mem.focusKey && key !== mem.focusKey) mem.switches.push(now);
    if (key) mem.focusKey = key;
    while (mem.switches.length && now - mem.switches[0] > 60000) mem.switches.shift();
    return mem.switches.length;
  }

  return {
    PILE_RADIUS, createMemory, cruise, tuning, buildPiles, choosePile, chooseItem, chooseBite, chooseHunt,
    keepTrip, startTrip, noteFocus, isInside
  };
});
