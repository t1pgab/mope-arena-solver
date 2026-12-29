// Выполняется в world: MAIN — перехват Oe.WebSocket (iframe), парсер протокола mope.io v2.3.1 и мост в MopeControlledClient.
(() => {
  'use strict';

  const CHANNEL = 'mope-hud-bridge-v60';
  const GD = globalThis.MopeGameData;
  const MAP_W = GD.MAP.width;
  const MAP_H = GD.MAP.height;
  const DECODER = new TextDecoder();
  const HOT_STATE_KEY = '__mope_hud_hot_state';
  const HOT_TOAST_KEY = '__mope_hud_hot_toast';
  const telemListeners = [];
  const telemOn = (target, type, fn, opts) => {
    target.addEventListener(type, fn, opts);
    telemListeners.push([target, type, fn, opts]);
  };
  let lastLiveWsAt = 0;

  // Единая карта протокола mope.io v2.3.1 (обновлять здесь при патче клиента).
  // Опкоды/subOp/entityTypes/biomeIds верифицированы по BUM2pg4Z.js.
  // Все XOR-маски и порядок полей верифицированы по CMrxngnc.js.
  const PROTOCOL = {
    version: '2.3.1',
    xorVerified: true,
    xorChunkHint: 'CMrxngnc.js',
    batchLenExt: 255, // Fc в BUM2pg4Z.js
    op: {
      pingOut: 197,       // было 32
      pongIn: 91,         // было 135
      worldUpdate: 76,    // было 159 (0x9f)
      handshake: 123,     // было 247
      selfSpawn: 166,     // было 201
      death: 71,          // было 28
      upgradeChoices: 55, // было 44
      challengeIn: 23,    // было 163
      challengeOut: 214   // было 198
    },
    subOp: {
      create: 87,         // было 48
      destroy: 41,        // было 15
      setStatic: 2,       // было 43
      clearStatic: 245,   // было 124
      camera: 14,         // было 197
      entitySync: 23,     // было 89
      leaderboard: 189,
      chat: 181,          // было 174
      rename: 158,        // было 144
      xp: 103,            // было 203
      water: 201,         // было 234
      oxygen: 154,        // было 189
      cooldown: 174,      // было 190
      canUseAbility: 133, // было 145
      arenaRequest: 99,   // было 245
      serverMessage: 42   // было 87
    },
    knownSubOps: [
      2, 6, 14, 23, 35, 41, 42, 55, 87, 88, 99, 103, 133, 154, 158, 174, 181, 183, 189, 201, 204, 219, 245
    ],
    // Верифицировано по CMrxngnc.js (v2.3.1).
    xor: {
      selfId: 53351,         // wO.166 bu (16b)
      destroyId: 27773,      // Uc.41 Ah (15b)
      destroyKillerId: 65421,// Uc.41 Su (16b if Ws)
      setStaticId: 60070,    // Uc.2 Ln (16b)
      clearStaticId: 44968,  // Uc.245 Gk (16b)
      camZoom: 128,          // Uc.14 ja (8b)
      camY: 45966,           // Uc.14 Md (16b) — порядок: zoom, y, x
      camX: 28326,           // Uc.14 Zw (16b)
      xpRank: 11470,         // Uc.103 cC (16b)
      xpVal: 106635101,      // Uc.103 Tm (32b)
      water: 131,            // Uc.201 Qx (8b)
      oxygen: 62,            // Uc.154 Tl (8b)
      cdKind: 0,             // Uc.174 Tb (2b) — порядок: active, ms, kind
      canUseKind: 3,         // Uc.133 fi (2b) — порядок: kind, enabled
      renameId: 37835,       // Uc.158 CB (16b)
      chatFd: 21715,         // Uc.181 Fd (16b) — порядок: Fd, jb, Cn, ma, Kj
      chatJb: 13660,         // Uc.181 jb (16b)
      chatSenderId: 16011,   // Uc.181 Kj (16b)
      upgradeSpecies: 252,   // wO.55 qz (8b) — порядок: species, subs, items
      upgradeSub: 215        // wO.55 Bw (8b)
    },
    entityTypes: [
      'animal', 'food', 'ability', 'tree', 'hill', 'rock', 'hole', 'puddle',
      'mud', 'lake', 'river', 'volcano', 'island', 'bush', 'dust_cloud',
      'snowball', 'sandbox_arena', 'healing_stone', 'flytrap', 'flytrap_head',
      'arena', 'pumpkin', 'balloon', 'cake', 'slingshot', 'santa_gift', 'sleigh', 'dive'
    ],
    typeIdx: {
      animal: 0,
      food: 1,
      ability: 2,
      sandbox_arena: 16,
      arena: 20
    },
    biomeIds: GD.BIOMES
  };

  const ENTITY_TYPES = PROTOCOL.entityTypes;
  const BIOMES = PROTOCOL.biomeIds;
  const ANIMAL_SPECIES = GD.ANIMAL_IDS;
  const FOOD_SPECIES = GD.FOOD_IDS;
  const TIER_XP = GD.TIER_XP;

  // Диагностика парсера (выводится в секцию Debug панели HUD).
  const MAX_RECENT_OPS = 5;
  const parserDiag = {
    inOps: [],
    outOps: [],
    parseErr: '',
    parseErrCount: 0
  };
  const fmtOp = (op) => `0x${(op & 255).toString(16).padStart(2, '0')}`;
  function pushRecentOp(arr, op) {
    arr.push(fmtOp(op));
    if (arr.length > MAX_RECENT_OPS) arr.shift();
  }
  function noteParseErr(msg) {
    parserDiag.parseErrCount++;
    parserDiag.parseErr = String(msg || 'parse error').slice(0, 72);
  }

  // Клиент рисует животное, только если оно пришло в последнем пакете мира или помечено static
  // (геттер renderable: Ec === Uc.Ec || isStatic). Допускаем пропуск двух пакетов.
  const STALE_TICKS = 2;
  // Пакетов мира нет дольше этого времени: картина устарела целиком, автоматика должна замереть.
  const WORLD_STALE_MS = 1200;
  // Сколько помнить свой прежний id после эволюции или смерти.
  const FORMER_SELF_MS = 5000;

  // Конфиг типов сущностей из C7lLomsL.js (Vs)
  const TYPE_CFG = {
    animal:        { dynamic: true,  hasAngle: true,  smallSize: false, dynCreated: false, dynUpdates: false },
    ability:       { dynamic: true,  hasAngle: true,  smallSize: false, dynCreated: true,  dynUpdates: false },
    food:          { dynamic: true,  hasAngle: false, smallSize: true,  dynCreated: true,  dynUpdates: false },
    snowball:      { dynamic: true,  hasAngle: false, smallSize: true,  dynCreated: true,  dynUpdates: false },
    healing_stone: { dynamic: true,  hasAngle: false, smallSize: true,  dynCreated: true,  dynUpdates: false },
    arena:         { dynamic: true,  hasAngle: false, smallSize: false, dynCreated: true,  dynUpdates: false },
    sandbox_arena: { dynamic: true,  hasAngle: false, smallSize: false, dynCreated: true,  dynUpdates: false },
    pumpkin:       { dynamic: true,  hasAngle: true,  smallSize: true,  dynCreated: true,  dynUpdates: false },
    santa_gift:    { dynamic: true,  hasAngle: true,  smallSize: true,  dynCreated: true,  dynUpdates: false },
    dive:          { dynamic: true,  hasAngle: true,  smallSize: false, dynCreated: true,  dynUpdates: false },
    sleigh:        { dynamic: true,  hasAngle: true,  smallSize: false,  dynCreated: true,  dynUpdates: false },
    flytrap_head:  { dynamic: true,  hasAngle: true,  smallSize: true,  dynCreated: true,  dynUpdates: false },
    dust_cloud:    { dynamic: true,  hasAngle: false, smallSize: true,  dynCreated: true,  dynUpdates: false },
    tree:          { dynamic: false, hasAngle: false, smallSize: false, dynCreated: false, dynUpdates: false },
    hill:          { dynamic: false, hasAngle: false, smallSize: true,  dynCreated: false, dynUpdates: false },
    cake:          { dynamic: false, hasAngle: false, smallSize: false, dynCreated: false, dynUpdates: false },
    rock:          { dynamic: false, hasAngle: false, smallSize: true,  dynCreated: false, dynUpdates: false },
    hole:          { dynamic: false, hasAngle: false, smallSize: true,  dynCreated: false, dynUpdates: true  },
    flytrap:       { dynamic: false, hasAngle: false, smallSize: true,  dynCreated: false, dynUpdates: false },
    puddle:        { dynamic: false, hasAngle: false, smallSize: false, dynCreated: false, dynUpdates: false },
    mud:           { dynamic: false, hasAngle: false, smallSize: false, dynCreated: false, dynUpdates: false },
    lake:          { dynamic: false, hasAngle: false, smallSize: false, dynCreated: false, dynUpdates: false },
    river:         { dynamic: false, hasAngle: true,  smallSize: false, dynCreated: false, dynUpdates: false },
    island:        { dynamic: false, hasAngle: false, smallSize: false, dynCreated: false, dynUpdates: false },
    volcano:       { dynamic: false, hasAngle: false, smallSize: false, dynCreated: false, dynUpdates: false },
    bush:          { dynamic: false, hasAngle: false, smallSize: true,  dynCreated: false, dynUpdates: false },
    balloon:       { dynamic: false, hasAngle: false, smallSize: true,  dynCreated: false, dynUpdates: false },
    slingshot:     { dynamic: false, hasAngle: true,  smallSize: true,  dynCreated: false, dynUpdates: true  }
  };

  const SIGNED_MIN = Array.from({ length: 33 }, (_, i) => (i ? -(2 ** (i - 1)) : 0));

  // Бинарный ридер, 1-в-1 совместимый с классом Pc из C7lLomsL.js (включая interleaved bitOffset/bitIndex).
  class Reader {
    constructor(u8) {
      this.buffer = u8 instanceof Uint8Array ? u8 : new Uint8Array(u8);
      this.byteLength = this.buffer.byteLength;
      this.endianness = true;
      this.offset = 0;
      this.bitOffset = 0;
      this.bitIndex = 0;
      this.lazyView = null;
    }

    static fromPrecision(val, maxVal, bits, signed = false, minVal = signed ? -maxVal : 0) {
      if (maxVal === minVal) return minVal;
      const maxRange = signed ? 2 ** (bits - 1) - 1 : 2 ** bits - 1;
      return (val / maxRange) * (maxVal - minVal) + minVal;
    }

    get view() {
      return (this.lazyView ??= new DataView(this.buffer.buffer, this.buffer.byteOffset, this.byteLength));
    }

    checkBounds(pos, len) {
      if (pos < 0 || pos + len > this.byteLength) {
        throw RangeError(`Out of bounds: ${pos}+${len} > ${this.byteLength}`);
      }
    }

    advanceBytes(n = 1) {
      const prev = this.offset;
      this.offset += n;
      if (this.bitIndex === 0) this.bitOffset = this.offset;
      return prev;
    }

    advance(n = 1, pos, shouldAdvance) {
      const p = (pos ?? this.offset) | 0;
      const adv = shouldAdvance ?? p === this.offset;
      if (adv) this.advanceBytes(p + n - this.offset);
      return this;
    }

    move(pos = this.offset, bitIdx = this.bitIndex) {
      if (bitIdx < 0 || bitIdx > 7) throw RangeError(`Bad bitIndex ${bitIdx}`);
      if (pos < 0) throw RangeError(`Negative offset ${pos}`);
      this.advance(pos - this.offset);
      this.bitOffset = pos;
      this.bitIndex = bitIdx;
      return this;
    }

    readBoolean(byteMode = false, advance, pos) {
      const p = (pos ?? this.offset) | 0;
      if (byteMode) return !!this.readUint8(advance, p);
      const idx = this.bitIndex;
      const adv = advance ?? true;
      let bit;
      if (idx === 0) {
        const o = this.offset;
        this.checkBounds(o, 1);
        bit = this.buffer[o] & 1;
        if (adv) {
          this.bitOffset = o;
          this.offset = o + 1;
          this.bitIndex = 1;
        }
      } else {
        this.checkBounds(this.bitOffset, 1);
        bit = (this.buffer[this.bitOffset] >> idx) & 1;
        if (adv) this.bitIndex = (idx + 1) & 7;
      }
      return !!bit;
    }

    readBits(bits = 1, signed = false, advance = true, bitOff) {
      let a = (bitOff ?? this.bitOffset) | 0;
      if (bits < 1 || bits > 32) throw RangeError(`Bits out of range: ${bits}`);
      let i = this.offset;
      let o = this.bitIndex;
      if (a !== this.bitOffset) {
        if (advance) this.bitIndex = 0;
        o = 0;
      }
      if (o !== 0 && o + bits <= 8) {
        this.checkBounds(a, 1);
        const val = ((this.buffer[a] >> o) & ((1 << bits) - 1)) + (signed ? SIGNED_MIN[bits] : 0);
        if (advance) {
          this.bitIndex = (o + bits) & 7;
          if (this.bitIndex === 0) this.bitOffset = this.offset;
        }
        return val;
      }
      if (o === 0 && bits <= 8) {
        this.checkBounds(i, 1);
        const val = (this.buffer[i] & ((1 << bits) - 1)) + (signed ? SIGNED_MIN[bits] : 0);
        if (advance) {
          this.offset = i + 1;
          this.bitIndex = bits & 7;
          this.bitOffset = this.bitIndex === 0 ? i + 1 : i;
        }
        return val;
      }
      let res = 0;
      let read = 0;
      while (read < bits) {
        if (o === 0) {
          a = i;
          i++;
        }
        this.checkBounds(a, 1);
        const take = Math.min(bits - read, 8 - o);
        res |= ((this.buffer[a] >> o) & ((1 << take) - 1)) << read;
        read += take;
        o = (o + take) & 7;
      }
      res >>>= 0;
      if (signed) res += SIGNED_MIN[bits];
      if (advance) {
        this.offset = i;
        this.bitOffset = o === 0 ? i : a;
        this.bitIndex = o;
      }
      return res;
    }

    readUint8(advance = true, pos) {
      const p = (pos ?? this.offset) | 0;
      this.checkBounds(p, 1);
      const v = this.buffer[p];
      this.advance(1, p, advance);
      return v;
    }

    readInt8(advance = true, pos) {
      const p = (pos ?? this.offset) | 0;
      this.checkBounds(p, 1);
      const v = (this.buffer[p] << 24) >> 24;
      this.advance(1, p, advance);
      return v;
    }

    readUint16(advance = true, pos) {
      const p = (pos ?? this.offset) | 0;
      this.checkBounds(p, 2);
      const v = this.endianness
        ? this.buffer[p] | (this.buffer[p + 1] << 8)
        : (this.buffer[p] << 8) | this.buffer[p + 1];
      this.advance(2, p, advance);
      return v >>> 0;
    }

    readInt16(advance = true, pos) {
      const p = (pos ?? this.offset) | 0;
      this.checkBounds(p, 2);
      const u = this.endianness
        ? this.buffer[p] | (this.buffer[p + 1] << 8)
        : (this.buffer[p] << 8) | this.buffer[p + 1];
      const v = (u << 16) >> 16;
      this.advance(2, p, advance);
      return v;
    }

    readUint32(advance = true, pos) {
      const p = (pos ?? this.offset) | 0;
      this.checkBounds(p, 4);
      const v = this.endianness
        ? (this.buffer[p] | (this.buffer[p + 1] << 8) | (this.buffer[p + 2] << 16) | (this.buffer[p + 3] << 24)) >>> 0
        : ((this.buffer[p] << 24) | (this.buffer[p + 1] << 16) | (this.buffer[p + 2] << 8) | this.buffer[p + 3]) >>> 0;
      this.advance(4, p, advance);
      return v;
    }

    readFloat32(advance = true, pos) {
      const p = (pos ?? this.offset) | 0;
      this.checkBounds(p, 4);
      const v = this.view.getFloat32(p, this.endianness);
      this.advance(4, p, advance);
      return v;
    }

    readString(len = true, advance = true, pos) {
      const p = (pos ?? this.offset) | 0;
      let start = p;
      let byteLen;
      if (len === true) {
        this.checkBounds(p, 2);
        byteLen = this.endianness
          ? (this.buffer[p] | (this.buffer[p + 1] << 8)) >>> 0
          : ((this.buffer[p] << 8) | this.buffer[p + 1]) >>> 0;
        start += 2;
      } else {
        byteLen = len === false || len === undefined ? this.byteLength - p : len;
      }
      this.checkBounds(start, byteLen);
      const s = DECODER.decode(this.buffer.subarray(start, start + byteLen));
      if (advance) this.advanceBytes(start + byteLen - this.offset);
      return s;
    }
  }

  // ----------------------------------------------------------- Отслеживание пользовательского зума (VA() в C7lLomsL.js)
  let wheelZoom = null;
  let cachedSettingsZoom = 1;
  let cachedZoomLocked = false;
  let lastSettingsRead = 0;

  function readGameSettingsZoom(now) {
    if (now - lastSettingsRead < 400) return;
    lastSettingsRead = now;
    try {
      const raw = localStorage.getItem('settings');
      if (raw) {
        const parsed = JSON.parse(raw);
        const z = parsed?.rendering?.zoom;
        cachedSettingsZoom = Number.isFinite(z) ? Math.max(0.35, Math.min(1, z)) : 1;
        cachedZoomLocked = parsed?.rendering?.zoomLocked === true;
      }
    } catch { /* ignore */ }
  }

  function getUserZoom(now) {
    readGameSettingsZoom(now);
    const z = wheelZoom ?? cachedSettingsZoom;
    return Math.max(0.35, Math.min(1, Number.isFinite(z) ? z : 1));
  }

  telemOn(window, 'wheel', (e) => {
    if (e.target?.id !== 'canvas' || cachedZoomLocked) return;
    const base = getUserZoom(performance.now());
    const factor = e.deltaY < 0 ? 1 / 1.12 : 1.12;
    wheelZoom = Math.max(0.35, Math.min(1, base * factor));
    setTimeout(() => { wheelZoom = null; lastSettingsRead = 0; }, 350);
  }, { passive: true, capture: true });

  telemOn(window, 'auxclick', (e) => {
    if (e.button === 1 && e.target?.id === 'canvas' && !cachedZoomLocked) {
      wheelZoom = 1;
      setTimeout(() => { wheelZoom = null; lastSettingsRead = 0; }, 100);
    }
  }, { passive: true, capture: true });

  // ----------------------------------------------------------- Живое состояние мира
  const KNOWN_SUBOPS = new Set(PROTOCOL.knownSubOps);
  const loggedUnknownSubOps = new Set();

  const world = {
    connected: false,
    alive: false,
    serverUrl: '',
    tick: 0,
    ts: 0,
    packetAt: 0,
    rttMs: 0,
    pingSentAt: 0,
    biome: 'land',
    formerSelf: new Map(),
    camera: { x: MAP_W / 2, y: MAP_H / 2, serverZoom: 1, zoom: 1 },
    player: {
      id: 0,
      x: MAP_W / 2,
      y: MAP_H / 2,
      vx: 0,
      vy: 0,
      combatVx: 0,
      combatVy: 0,
      angle: 0,
      angularVel: 0,
      radius: 14,
      speed: 260,
      tier: 1,
      species: '',
      subspecies: 0,
      name: '',
      xp: 0,
      maxXp: 100,
      hp: 100,
      maxHp: 100,
      water: 100,
      maxWater: 100,
      resourceType: 'water',
      oxygen: 100,
      holeId: 0,
      inTree: false,
      boosting: false,
      lastHpDropAt: 0,
      lastBiteEventAt: 0,
      waterDropAt: 0,
      waterAt: 0,
      status: {},
      rank: 0
    },
    cooldowns: {
      ability1: { endsAt: 0, active: false, disabled: false },
      ability2: { endsAt: 0, active: false, disabled: false },
      dive: { endsAt: 0, active: false, disabled: false },
      arena: { endsAt: 0, active: false, disabled: false }
    },
    evolution: { pending: false, choices: [] },
    chatRecent: [],
    entities: new Map()
  };

  // Свой id известен только из пакета 201. Прежний id ещё какое-то время не должен попадать в угрозы:
  // при эволюции старая сущность может жить на карте, пока сервер её не удалит.
  function setSelfId(id) {
    const prev = world.player.id;
    if (prev > 0 && prev !== id) world.formerSelf.set(prev, performance.now() + FORMER_SELF_MS);
    world.formerSelf.delete(id);
    world.player.id = id;
  }

  function isFormerSelf(id, now) {
    const until = world.formerSelf.get(id);
    if (until === undefined) return false;
    if (until > now) return true;
    world.formerSelf.delete(id);
    return false;
  }

  function resetWorld() {
    for (const id of [...recorder.active.keys()]) finalizeFight(id);
    world.entities.clear();
    world.formerSelf.clear();
    world.alive = false;
    world.player.id = 0;
    world.player.holeId = 0;
    world.player.inTree = false;
    world.player.status = {};
    world.evolution = { pending: false, choices: [] };
  }

  function syncPlayerFromEntity(ent) {
    if (!ent || ent.type !== 'animal') return;
    const p = world.player;
    if (p.species && p.species !== ent.speciesName) {
      // Сменили животное: выбор сделан, скорость прежнего вида больше не годится.
      world.evolution = { pending: false, choices: [] };
      p.speed = 260;
    }
    p.tier = ent.tier || p.tier || 1;
    p.species = ent.speciesName || p.species;
    p.subspecies = ent.subspecies;
    p.name = ent.name || p.name;
    p.radius = ent.radius || p.radius;
    p.angle = ent.angle;
    p.angularVel = ent.angularVel || 0;
    p.hp = ent.hp;
    p.maxXp = TIER_XP[p.tier] ?? 40000000;
    p.holeId = ent.holeId;
    p.inTree = ent.inTree;
    p.boosting = Boolean(ent.boosting);
    p.lastHpDropAt = ent.lastHpDropAt || 0;
    p.lastBiteEventAt = ent.lastBiteEventAt || 0;
    p.status = ent.status;
    const { resource } = GD.traits(ent.speciesName, ent.subspecies);
    p.resourceType = resource.type;
    p.maxWater = resource.max;
    world.biome = ent.biome;
    if (ent.hasPos) {
      p.x = ent.x;
      p.y = ent.y;
      p.vx = ent.vx;
      p.vy = ent.vy;
      p.combatVx = ent.combatVx ?? ent.vx;
      p.combatVy = ent.combatVy ?? ent.vy;
      const spd = Math.hypot(ent.vx, ent.vy);
      if (spd > 40) p.speed = p.speed * 0.9 + Math.min(900, spd) * 0.1;
    }
  }

  // ----------------------------------------------------------- Декодеры Uc (subOp внутри 0x9f)
  function handleCreate(r, end, now) {
    if (r.offset >= end) return;
    const typeIdx = r.readUint8();
    const type = ENTITY_TYPES[typeIdx] || 'unknown';
    const cfg = TYPE_CFG[type] || { dynamic: false, hasAngle: false, smallSize: false, dynCreated: false };

    if (r.offset + 4 > end) return;
    const speciesIdx = r.readUint8();
    const id = r.readUint16();
    const biomeIdx = r.readUint8();
    const biome = BIOMES[biomeIdx] || 'land';

    let x = 0;
    let y = 0;
    let hasX = false;
    let hasY = false;
    let hasPos = false;
    let angle = 0;

    if (!cfg.dynamic || cfg.dynCreated) {
      if (r.offset + 4 > end) return;
      x = Reader.fromPrecision(r.readUint16(), MAP_W, 16);
      y = Reader.fromPrecision(r.readUint16(), MAP_H, 16);
      hasX = true;
      hasY = true;
      hasPos = true;
      if (cfg.hasAngle && r.offset + 1 <= end) {
        angle = Reader.fromPrecision(r.readUint8(), Math.PI * 2, 8);
      }
    }

    const size = cfg.smallSize
      ? (r.offset + 1 <= end ? r.readUint8() : 16)
      : (r.offset + 2 <= end ? r.readUint16() : 28);
    // У реки вторым числом идёт высота (bD.FA в клиенте).
    const height = type === 'river' && r.offset + 2 <= end ? r.readUint16() : size;

    const ent = {
      id,
      type,
      speciesIdx,
      speciesName: '',
      subspecies: 0,
      biome,
      x,
      y,
      vx: 0,
      vy: 0,
      combatVx: 0,
      combatVy: 0,
      combatAng: angle,
      hasX,
      hasY,
      hasPos,
      angle,
      angularVel: 0,
      prevAngularVel: 0,
      angularAccel: 0,
      lastBoostStartAt: 0,
      size,
      height,
      radius: Math.max(4, size / 2),
      tier: 0,
      hp: 100,
      maxHp: 100,
      name: '',
      equippedItemId: '',
      canClimbTree: false,
      isStatic: !cfg.dynamic,
      holeId: 0,
      visibleInHole: false,
      inTree: false,
      diving: false,
      flying: false,
      underBush: false,
      usingAbility1: false,
      lowResource: false,
      boosting: false,
      statusBoost: false,
      estWater: 85,
      waterAt: now,
      lastHp: 100,
      lastHpDropAt: 0,
      lastBiteEventAt: 0,
      lastBoostInferAt: 0,
      prevBoosting: false,
      visible: true,
      spawnImmunity: false,
      wins: 0,
      foodSub: 0,
      droppedById: 0,
      rolling: false,
      status: {},
      posAt: 0,
      angAt: 0,
      syncTick: -Infinity,
      updatedAt: now
    };

    if (type === 'animal') {
      ent.speciesName = ANIMAL_SPECIES[speciesIdx] || 'mouse';
      ent.tier = GD.traits(ent.speciesName).tier;
      if (r.offset + 4 <= end) {
        ent.subspecies = r.readUint8();
        ent.tier = r.readUint8() || ent.tier;
        ent.holeId = r.readUint16();
        if (r.offset + 2 <= end) ent.name = r.readString();
        if (r.offset + 2 <= end) ent.equippedItemId = r.readString();
        if (r.offset + 1 <= end) {
          const flags = r.readUint8();
          if ((flags & 2) && r.offset + 4 <= end) r.readUint32();
        }
      }
      ent.canClimbTree = GD.traits(ent.speciesName, ent.subspecies).tree;
    } else if (type === 'food') {
      ent.speciesName = FOOD_SPECIES[speciesIdx] || 'berry';
      if (r.offset < end) ent.rolling = r.readBoolean();
      if (speciesIdx === 8) {
        ent.foodSub = r.readBits(2);
        if (r.readBoolean() && r.offset + 2 <= end) ent.droppedById = r.readUint16();
      } else if (speciesIdx === 5 || speciesIdx === 42 || speciesIdx === 43 || speciesIdx === 44) {
        ent.foodSub = r.readBits(3);
      } else if (speciesIdx === 9) {
        ent.foodSub = r.readBits(2);
      } else if (speciesIdx === 10) {
        ent.foodSub = r.readBits(5);
        if (r.offset + 2 <= end) ent.name = r.readString();
      } else if (speciesIdx === 30 && r.offset + 1 <= end) {
        ent.angle = Reader.fromPrecision(r.readUint8(), Math.PI * 2, 8);
      }
    } else if (type === 'ability') {
      if (r.offset + 1 <= end) ent.subspecies = r.readUint8();
    } else if (type === 'arena' && r.offset + 4 <= end) {
      // Верифицировано по cO.FA(e) в C7lLomsL.js
      ent.player1Id = r.readUint16();
      ent.player2Id = r.readUint16();
      ent.wins1 = r.offset + 1 <= end ? r.readUint8() : 0;
      ent.wins2 = r.offset + 1 <= end ? r.readUint8() : 0;
      ent.timerSec = r.offset + 2 <= end ? r.readUint16() : 0;
      ent.bites1 = r.offset + 1 <= end ? r.readUint8() : 0;
      ent.bites2 = r.offset + 1 <= end ? r.readUint8() : 0;
      ent.wallThickness = r.offset + 2 <= end ? Reader.fromPrecision(r.readUint16(), ent.size / 2, 16) : 0;
      ent.message = r.offset + 2 <= end ? r.readString() : '';
      ent.finalWall = r.offset + 1 <= end ? r.readBoolean(true) : false;
      ent.combo1 = 0;
      ent.combo2 = 0;
      ent.innerFrac = 0;
      ent.outerFrac = 0;
      ent.prevInnerR = Math.max(0, (ent.size - 2) / 2 - ent.wallThickness);
      ent.shrinkRate = 0;
    } else if (type === 'sandbox_arena' && r.offset + 4 <= end) {
      r.readUint16();
      r.readUint16();
    }

    // В конце пакета может идти id «родителя». Клиент берёт у него только стартовую точку анимации (Kj),
    // а настоящие координаты придут первым синком. Раньше мы записывали координаты родителя как свои,
    // и животное, появившееся рядом с нами, навсегда оставалось угрозой на 0px. Поэтому поле пропускаем.

    world.entities.set(id, ent);
    if (id === world.player.id && world.player.id > 0) {
      syncPlayerFromEntity(ent);
    }
  }

  function handleDestroy(r) {
    // v2.3.1 (CMrxngnc.js): Ws(1b hasKiller), Ah(15b id), Su(16b killerId if Ws)
    const hasKiller = r.readBoolean();
    const id = (r.readBits(15) ^ PROTOCOL.xor.destroyId) >>> 0;
    if (hasKiller) r.readBits(16); // killerId = ^ PROTOCOL.xor.destroyKillerId
    world.entities.delete(id);
  }

  function handleCamera(r, now) {
    // v2.3.1 (CMrxngnc.js): порядок полей ja(zoom 8b), Md(y 16b), Zw(x 16b)
    const rawZoom = (r.readBits(8) ^ PROTOCOL.xor.camZoom) >>> 0;
    const rawY = (r.readBits(16) ^ PROTOCOL.xor.camY) >>> 0;
    const rawX = (r.readBits(16) ^ PROTOCOL.xor.camX) >>> 0;
    const cx = Reader.fromPrecision(rawX, MAP_W, 16);
    const cy = Reader.fromPrecision(rawY, MAP_H, 16);
    const serverZoom = Reader.fromPrecision(rawZoom, 15, 8);
    const dpr = window.devicePixelRatio || 1;
    const userZoom = getUserZoom(now);

    world.camera.x = cx;
    world.camera.y = cy;
    world.camera.serverZoom = serverZoom;
    world.camera.zoom = Math.max(0.1, Math.min(4, serverZoom / (userZoom * dpr)));

    const selfEnt = world.player.id > 0 ? world.entities.get(world.player.id) : null;
    if (!selfEnt || !selfEnt.hasPos) {
      world.player.x = cx;
      world.player.y = cy;
    }
  }

  function readAnimalStatus(r, ent) {
    ent.diving = r.readBoolean();
    r.readBoolean(); // healing
    const burning = r.readBoolean();
    const frozen = r.readBoolean();
    const bleeding = r.readBoolean();
    r.readBoolean(); // poisoned
    const stunned = r.readBoolean();
    const stuck = r.readBoolean();
    if (stuck) r.readBits(1);
    const constricted = r.readBoolean();
    if (constricted) r.readBits(3);
    const shivering = r.readBoolean();
    const sweating = r.readBoolean();
    r.readBoolean(); // aloed
    ent.underBush = r.readBoolean();
    ent.usingAbility1 = r.readBoolean();
    ent.lowResource = r.readBoolean();
    ent.flying = r.readBoolean();
    ent.statusBoost = !!ent.equippedItemId && r.readBoolean() && r.readBoolean();
    ent.boosting = ent.statusBoost;
    if (ent.lowResource) ent.estWater = Math.min(ent.estWater ?? 15, 15);
    ent.visible = r.readBoolean();
    ent.spawnImmunity = r.readBoolean();
    const biomeIdx = r.readBits(3);
    if (BIOMES[biomeIdx]) ent.biome = BIOMES[biomeIdx];
    if (frozen) r.readBits(2);
    if (bleeding) r.readBoolean();
    r.readBits(3); // naughtyGifts
    ent.status = { burning, frozen, stunned, shivering, sweating };
  }

  function handleEntitySync(r, end, now) {
    const id = r.readBits(14);
    const ent = world.entities.get(id);
    if (!ent) return;

    const cfg = TYPE_CFG[ent.type] || { dynamic: false, dynUpdates: false };
    if (cfg.dynUpdates && !cfg.dynamic) return;

    const hasX = r.readBoolean();
    const hasY = r.readBoolean();
    const prevPosAt = ent.posAt;
    const prevAngAt = ent.angAt || ent.posAt;
    const dtPosMs = prevPosAt > 0 ? now - prevPosAt : 0;
    const dtSec = Math.max(0.016, Math.min(0.5, dtPosMs / 1000));
    // После паузы в синках старая точка не годится для расчёта скорости: животное уходило из видимости.
    const continuous = world.tick - ent.syncTick <= STALE_TICKS + 1;
    const prevX = ent.x;
    const prevY = ent.y;
    const hadPos = ent.hasPos;
    let instSpd = 0;

    if (hasX) {
      ent.x = Reader.fromPrecision(r.readUint16(), MAP_W, 16);
      ent.hasX = true;
    }
    if (hasY) {
      ent.y = Reader.fromPrecision(r.readUint16(), MAP_H, 16);
      ent.hasY = true;
    }
    if (ent.hasX && ent.hasY) ent.hasPos = true;

    if (!hadPos || !continuous) {
      ent.vx = 0;
      ent.vy = 0;
      ent.combatVx = 0;
      ent.combatVy = 0;
    } else if (prevPosAt > 0 && dtPosMs >= 12 && (hasX || hasY)) {
      const ivx = hasX ? (ent.x - prevX) / dtSec : 0;
      const ivy = hasY ? (ent.y - prevY) / dtSec : 0;
      instSpd = Math.hypot(ivx, ivy);
      if (instSpd < 2500) {
        ent.vx = ent.vx * 0.5 + ivx * 0.5;
        ent.vy = ent.vy * 0.5 + ivy * 0.5;
        const recentKb = now - Math.max(ent.lastHpDropAt || 0, ent.lastBiteEventAt || 0) < 350;
        if (recentKb || (Math.abs(ent.combatVx) < 1 && Math.abs(ent.combatVy) < 1)) {
          ent.combatVx = ivx;
          ent.combatVy = ivy;
        } else {
          ent.combatVx = ent.combatVx * 0.15 + ivx * 0.85;
          ent.combatVy = ent.combatVy * 0.15 + ivy * 0.85;
        }
      } else {
        ent.vx = 0;
        ent.vy = 0;
        ent.combatVx = 0;
        ent.combatVy = 0;
        instSpd = 0;
      }
    }
    if (hasX || hasY || prevPosAt === 0) ent.posAt = now;
    ent.syncTick = world.tick;

    if (cfg.dynamic) {
      ent.tumbling = r.readBoolean();
    }
    ent.isStatic = false;

    if (ent.type === 'animal') {
      const hasAngle = r.readBoolean();
      const hasHp = r.readBoolean();
      const hasSize = r.readBoolean();
      const hasHole = r.readBoolean();
      const hasWins = ent.tier >= 15 && r.readBoolean();
      const hasStatus = r.readBoolean();

      if (hasStatus) readAnimalStatus(r, ent);
      if (hasHole) ent.holeId = r.readBits(14);
      // Клиент читает этот бит, только если нора ему известна (this.hole = qv.get(id)).
      if (ent.holeId && world.entities.has(ent.holeId)) ent.visibleInHole = r.readBoolean();
      if (hasWins) ent.wins = r.readUint8();
      if (hasAngle) {
        const nextAng = Reader.fromPrecision(r.readUint8(), Math.PI * 2, 8);
        const dAngTurn = Math.abs(Math.atan2(Math.sin(nextAng - (ent.combatAng ?? ent.angle)), Math.cos(nextAng - (ent.combatAng ?? ent.angle))));
        if (dAngTurn > 0.45 && instSpd > 0) {
          // Мгновенный сброс сглаживания боевого вектора на резком флике.
          const fx = hasX ? (ent.x - prevX) / dtSec : ent.combatVx;
          const fy = hasY ? (ent.y - prevY) / dtSec : ent.combatVy;
          if (Math.hypot(fx, fy) < 2500) { ent.combatVx = fx; ent.combatVy = fy; }
          ent.combatAng = nextAng;
        } else if (dAngTurn > 0.45) {
          ent.combatAng = nextAng;
        }
        const dtAngMs = prevAngAt > 0 ? now - prevAngAt : 0;
        if (continuous && prevAngAt > 0 && dtAngMs >= 12 && dtAngMs <= 600) {
          const dtAngSec = Math.max(0.016, Math.min(0.5, dtAngMs / 1000));
          const dAng = Math.atan2(Math.sin(nextAng - ent.angle), Math.cos(nextAng - ent.angle));
          const instOmg = dAng / dtAngSec;
          const prevOmg = ent.angularVel || 0;
          ent.prevAngularVel = prevOmg;
          if (Math.abs(instOmg) < 15) ent.angularVel = ent.angularVel * 0.45 + instOmg * 0.55;
          const instAcc = (ent.angularVel - prevOmg) / dtAngSec;
          if (Math.abs(instAcc) < 120) ent.angularAccel = (ent.angularAccel || 0) * 0.35 + instAcc * 0.65;
        } else if (!continuous || dtAngMs > 600) {
          ent.prevAngularVel = 0;
          ent.angularVel = 0;
          ent.angularAccel = 0;
        }
        ent.angle = nextAng;
        ent.angAt = now;
      }
      if (hasHp) {
        const nextHp = r.readUint8();
        if (Number.isFinite(ent.hp) && nextHp < ent.hp) {
          ent.lastHpDropAt = now;
          ent.lastBiteEventAt = now;
          // Помечаем и второго участника активной арены (отдача/нокбэк атакующего).
          for (const aEnt of world.entities.values()) {
            if (aEnt.type !== 'arena') continue;
            if (aEnt.player1Id === id && aEnt.player2Id) {
              const other = world.entities.get(aEnt.player2Id);
              if (other) other.lastBiteEventAt = now;
            } else if (aEnt.player2Id === id && aEnt.player1Id) {
              const other = world.entities.get(aEnt.player1Id);
              if (other) other.lastBiteEventAt = now;
            }
          }
        }
        ent.lastHp = ent.hp;
        ent.hp = nextHp;
      }
      if (hasSize) {
        ent.size = Reader.fromPrecision(r.readUint16(), 256, 16);
        ent.radius = Math.max(4, ent.size / 2);
      }
      if (ent.canClimbTree) ent.inTree = r.readBoolean();
      // v2.3.1: опциональный хвостовой байт spicy (Uc.on(23) в BUM2pg4Z.js).
      if (r.offset + 1 === end) ent.spicy = r.readUint8() === 1;

      // Буст вдоль морды ИЛИ резкий откат/рывок (> 75 px/s) вне окна нокбэка 350 мс обоих участников.
      const cvx = ent.combatVx ?? ent.vx;
      const cvy = ent.combatVy ?? ent.vy;
      const cSpd = Math.hypot(cvx, cvy);
      const fwdSpd = cvx * Math.cos(ent.angle) + cvy * Math.sin(ent.angle);
      const recentKb = now - Math.max(ent.lastHpDropAt || 0, ent.lastBiteEventAt || 0) < 350;
      const isSelfEnt = id === world.player.id && world.player.id > 0;
      const waterBoost = isSelfEnt && !recentKb && now - (world.player.waterDropAt || 0) < 320;
      const kinBoost = !recentKb && cSpd < 280 && (fwdSpd > 57 * 1.30 || cSpd > 75);
      const wasBoosting = Boolean(ent.prevBoosting);
      ent.boosting = Boolean(ent.statusBoost || waterBoost || kinBoost);
      ent.prevBoosting = ent.boosting;
      if (ent.boosting && !wasBoosting && now - (ent.lastBoostStartAt || 0) > 350) {
        ent.lastBoostStartAt = now;
      }
      if (!isSelfEnt) {
        const dtW = ent.waterAt > 0 ? Math.max(0, Math.min(0.5, (now - ent.waterAt) / 1000)) : 0;
        if (ent.lowResource) {
          ent.estWater = Math.min(ent.estWater ?? 15, 15);
        } else if (ent.boosting && !wasBoosting && now - (ent.lastBoostInferAt || 0) > 350) {
          ent.lastBoostInferAt = now;
          ent.estWater = Math.max(0, (ent.estWater ?? 85) - 3.5);
        } else if (!ent.boosting && dtW > 0) {
          ent.estWater = Math.min(100, (ent.estWater ?? 85) + 1.8 * dtW);
        }
        ent.waterAt = now;
      }

      if (isSelfEnt) {
        syncPlayerFromEntity(ent);
      }
    } else if (ent.type === 'food') {
      const hasHp = r.readBoolean();
      const hasSize = r.readBoolean();
      if (hasHp) ent.hp = r.readUint8();
      if (hasSize) {
        ent.size = r.readUint16();
        ent.radius = Math.max(3, ent.size / 2);
      }
    } else if (ent.type === 'healing_stone') {
      const hasHp = r.readBoolean();
      const hasSize = r.readBoolean();
      if (hasHp) ent.hp = r.readUint8();
      if (hasSize) {
        ent.size = r.readUint16();
        ent.radius = Math.max(3, ent.size / 2);
      }
    } else if (ent.type === 'snowball') {
      if (r.readBoolean()) {
        ent.size = r.readUint16();
        ent.radius = Math.max(3, ent.size / 2);
      }
    } else if (ent.type === 'ability') {
      if (r.readBoolean()) {
        ent.size = Reader.fromPrecision(r.readUint16(), 2500, 16);
        ent.radius = Math.max(4, ent.size / 2);
      }
    } else if (ent.type === 'arena') {
      // Верифицировано по cO.synchronize(t) в C7lLomsL.js
      const hasTimer = r.readBoolean();
      const hasBites1 = r.readBoolean();
      const hasBites2 = r.readBoolean();
      const hasWallThickness = r.readBoolean();
      const hasMessage = r.readBoolean();
      const hasWallProgress = r.readBoolean();
      const hasCombo = r.readBoolean();
      if (hasTimer) ent.timerSec = r.readUint16();
      if (hasBites1) ent.bites1 = r.readUint8();
      if (hasBites2) ent.bites2 = r.readUint8();
      if (hasWallThickness) {
        const prevR = Math.max(0, (ent.size - 2) / 2 - (ent.wallThickness || 0));
        ent.wallThickness = Reader.fromPrecision(r.readUint16(), ent.size / 2, 16);
        const curR = Math.max(0, (ent.size - 2) / 2 - ent.wallThickness);
        if (prevR > curR && ent.wallAt && now - ent.wallAt >= 50) {
          const instShrink = (prevR - curR) / ((now - ent.wallAt) / 1000);
          if (instShrink >= 0 && instShrink < 120) ent.shrinkRate = (ent.shrinkRate || 0) * 0.7 + instShrink * 0.3;
        }
        ent.wallAt = now;
      }
      if (hasMessage) ent.message = r.readString();
      if (hasWallProgress) {
        ent.innerFrac = Reader.fromPrecision(r.readUint16(), 1, 16);
        ent.outerFrac = Reader.fromPrecision(r.readUint16(), 1, 16);
        ent.finalWall = r.readBoolean(true);
      }
      if (hasCombo) {
        const nc1 = r.readBits(3);
        const nc2 = r.readBits(3);
        const e1 = ent.player1Id ? world.entities.get(ent.player1Id) : null;
        const e2 = ent.player2Id ? world.entities.get(ent.player2Id) : null;
        if (nc1 > (ent.combo1 || 0)) {
          if (e1) { e1.lastBiteEventAt = now; e1.estWater = Math.min(100, (e1.estWater ?? 85) + 5); }
          if (e2) e2.lastBiteEventAt = now;
        }
        if (nc2 > (ent.combo2 || 0)) {
          if (e2) { e2.lastBiteEventAt = now; e2.estWater = Math.min(100, (e2.estWater ?? 85) + 5); }
          if (e1) e1.lastBiteEventAt = now;
        }
        ent.combo1 = nc1;
        ent.combo2 = nc2;
      }
    } else if (ent.type === 'sandbox_arena') {
      if (r.readBoolean()) {
        ent.size = r.readUint16();
        ent.radius = Math.max(4, ent.size / 2);
      }
    }

    ent.updatedAt = now;
  }

  function handleXp(r) {
    const rank = (r.readBits(16) ^ PROTOCOL.xor.xpRank) >>> 0;
    const xp = (r.readBits(32) ^ PROTOCOL.xor.xpVal) >>> 0;
    if (!PROTOCOL.xorVerified && (rank > 5000 || xp > 2_000_000_000)) {
      noteParseErr(`xp xor stale (${PROTOCOL.xorChunkHint})`);
      return;
    }
    world.player.rank = rank;
    world.player.xp = xp;
    world.player.maxXp = TIER_XP[world.player.tier] ?? 40000000;
  }

  function handleCooldown(r, now) {
    // v2.3.1 (CMrxngnc.js): порядок полей Od(active 1b), Qz(ms f32), Tb(kind 2b)
    const active = r.readBoolean();
    const ms = r.readFloat32();
    const kindIdx = (r.readBits(2) ^ PROTOCOL.xor.cdKind) >>> 0;
    const key = kindIdx === 0 ? 'ability1' : kindIdx === 1 ? 'ability2' : kindIdx === 2 ? 'dive' : 'arena';
    const slot = world.cooldowns[key];
    slot.endsAt = ms > 0 ? now + ms : 0;
    slot.active = active;
  }

  function handleCanUseAbility(r) {
    // v2.3.1 (CMrxngnc.js): порядок полей fi(kind 2b), Tc(enabled 1b)
    const kindIdx = (r.readBits(2) ^ PROTOCOL.xor.canUseKind) >>> 0;
    const enabled = r.readBoolean();
    const key = kindIdx === 0 ? 'ability1' : kindIdx === 1 ? 'ability2' : kindIdx === 2 ? 'dive' : 'arena';
    world.cooldowns[key].disabled = !enabled;
  }

  function handleChat(r) {
    // v2.3.1 (CMrxngnc.js): порядок полей Fd(16b), jb(16b), Cn(str), ma(1b), Kj(senderId 16b)
    r.readBits(16); // Fd ^ PROTOCOL.xor.chatFd
    r.readBits(16); // jb ^ PROTOCOL.xor.chatJb
    const text = r.readString();
    r.readBoolean(); // ma translate
    const senderId = (r.readBits(16) ^ PROTOCOL.xor.chatSenderId) >>> 0;
    if (!text) return;
    const senderEnt = world.entities.get(senderId);
    world.chatRecent.push({
      sender: senderEnt?.name || '',
      text,
      ts: Date.now(),
      self: senderId > 0 && senderId === world.player.id
    });
    if (world.chatRecent.length > 20) world.chatRecent.shift();
  }

  function parseWorldPacket(r, now) {
    if (r.byteLength < 5) {
      noteParseErr(`worldUpdate short: ${r.byteLength}B`);
      return;
    }
    r.readUint32(); // server timestamp
    const S = PROTOCOL.subOp;

    while (r.offset + 4 <= r.byteLength) {
      const subOp = r.readUint16();
      const count = r.readUint16();
      for (let i = 0; i < count; i++) {
        if (r.offset >= r.byteLength) break;
        let len = r.readUint8();
        if (len === PROTOCOL.batchLenExt) {
          if (r.offset + 2 > r.byteLength) break;
          len = r.readUint16();
        }
        const start = r.offset;
        const end = start + len;
        if (end > r.byteLength) {
          noteParseErr(`subOp ${fmtOp(subOp)} oob ${end}>${r.byteLength}`);
          break;
        }
        try {
          if (subOp === S.create) handleCreate(r, end, now);
          else if (subOp === S.destroy) handleDestroy(r);
          else if (subOp === S.entitySync) handleEntitySync(r, end, now);
          else if (subOp === S.camera) handleCamera(r, now);
          else if (subOp === S.setStatic) {
            const id = (r.readBits(16) ^ PROTOCOL.xor.setStaticId) >>> 0;
            const ent = world.entities.get(id);
            if (ent) { ent.isStatic = true; ent.vx = 0; ent.vy = 0; ent.updatedAt = now; }
          } else if (subOp === S.clearStatic) {
            const id = (r.readBits(16) ^ PROTOCOL.xor.clearStaticId) >>> 0;
            const ent = world.entities.get(id);
            if (ent) { ent.isStatic = false; ent.updatedAt = now; }
          } else if (subOp === S.xp) handleXp(r);
          else if (subOp === S.water) {
            const w = (r.readBits(8) ^ PROTOCOL.xor.water) >>> 0;
            if (!PROTOCOL.xorVerified && w > 150) noteParseErr(`water xor stale (${PROTOCOL.xorChunkHint})`);
            else {
              const prevW = world.player.water;
              const recentHpDrop = now - (world.player.lastHpDropAt || 0) < 300;
              if (Number.isFinite(prevW) && w < prevW && (prevW - w) <= 15 && !recentHpDrop) {
                world.player.waterDropAt = now;
              }
              world.player.water = w;
              world.player.waterAt = now;
            }
          } else if (subOp === S.oxygen) {
            const ox = (r.readBits(8) ^ PROTOCOL.xor.oxygen) >>> 0;
            if (!PROTOCOL.xorVerified && ox > 150) noteParseErr(`oxygen xor stale (${PROTOCOL.xorChunkHint})`);
            else world.player.oxygen = ox;
          } else if (subOp === S.cooldown) handleCooldown(r, now);
          else if (subOp === S.canUseAbility) handleCanUseAbility(r);
          else if (subOp === S.rename) {
            const id = (r.readBits(16) ^ PROTOCOL.xor.renameId) >>> 0;
            const name = r.readString();
            const ent = world.entities.get(id);
            if (ent) ent.name = name;
            if (id === world.player.id) world.player.name = name;
          } else if (subOp === S.chat) handleChat(r);
          else if (!KNOWN_SUBOPS.has(subOp) && !loggedUnknownSubOps.has(subOp)) {
            loggedUnknownSubOps.add(subOp);
            noteParseErr(`unk subOp ${subOp} (${fmtOp(subOp)}) len=${len}`);
            const hex = Array.from(r.buffer.subarray(start, Math.min(end, start + 24)))
              .map((b) => b.toString(16).padStart(2, '0')).join(' ');
            console.debug(`[MopeHUD] Unknown world subOp=${subOp} len=${len} hex=${hex}`);
          }
        } catch (err) {
          noteParseErr(`subOp ${subOp}: ${err?.message || err}`);
        }
        r.move(end, 0);
      }
    }

    world.tick++;
    world.packetAt = now;
    world.ts = Date.now();
    publishState(false);
  }

  function handleUpgradeChoices(r) {
    // v2.3.1 (CMrxngnc.js): порядок списков qz(species), Bw(subspecies), iA(items)
    const spCount = r.readUint16();
    const spIds = [];
    for (let i = 0; i < spCount; i++) spIds.push((r.readBits(8) ^ PROTOCOL.xor.upgradeSpecies) >>> 0);
    const subCount = r.readUint16();
    const subs = [];
    for (let i = 0; i < subCount; i++) subs.push((r.readBits(8) ^ PROTOCOL.xor.upgradeSub) >>> 0);
    const itemCount = r.readUint16();
    for (let i = 0; i < itemCount; i++) r.readString();
    const choices = [];
    const homeNow = world.player.species ? GD.traits(world.player.species, world.player.subspecies).home : '';
    for (let i = 0; i < spCount; i++) {
      const spIdx = spIds[i];
      const slug = ANIMAL_SPECIES[spIdx] || `animal_${spIdx}`;
      const sub = subs[i] ?? 0;
      const t = GD.traits(slug, sub);
      const rare = GD.rarity(slug, sub);
      choices.push({
        id: `${slug}:${sub}`,
        index: i,
        species: slug,
        subspecies: sub,
        name: rare ? `${GD.title(rare.form)} ${GD.title(slug)}` : GD.title(slug),
        tier: t.tier,
        biome: t.home,
        rare: Boolean(rare),
        chance: rare ? rare.chance : 1,
        recommended: false
      });
    }
    const best = choices.find((c) => c.biome === homeNow) || choices[0];
    if (best) best.recommended = true;
    world.evolution = { pending: choices.length > 0, choices };
    world.ts = Date.now();
    publishState(true);
  }

  function parseOuterPacket(u8) {
    if (u8.byteLength < 1) return;
    const op = u8[0];
    pushRecentOp(parserDiag.inOps, op);
    const now = performance.now();
    const r = new Reader(u8.subarray(1));
    const OP = PROTOCOL.op;

    try {
      if (op === OP.pongIn) {
        if (world.pingSentAt > 0) {
          const sample = now - world.pingSentAt;
          if (sample >= 1 && sample <= 2000) {
            world.rttMs = world.rttMs > 0 ? Math.round(world.rttMs * 0.65 + sample * 0.35) : Math.round(sample);
          }
          world.pingSentAt = 0;
        }
        return;
      }
      if (op === OP.worldUpdate) {
        parseWorldPacket(r, now);
        return;
      }
      if (op === OP.selfSpawn) {
        const selfId = (r.readBits(16) ^ PROTOCOL.xor.selfId) >>> 0;
        if (!PROTOCOL.xorVerified && selfId > 0 && !world.entities.has(selfId)) {
          noteParseErr(`selfId xor stale (${PROTOCOL.xorChunkHint})`);
        } else {
          setSelfId(selfId);
        }
        world.alive = true;
        world.evolution = { pending: false, choices: [] };
        const selfEnt = world.player.id > 0 ? world.entities.get(world.player.id) : null;
        if (selfEnt) syncPlayerFromEntity(selfEnt);
        world.ts = Date.now();
        publishState(true);
        return;
      }
      if (op === OP.death) {
        world.alive = false;
        setSelfId(0);
        world.player.species = '';
        world.player.status = {};
        world.evolution = { pending: false, choices: [] };
        for (const c of Object.values(world.cooldowns)) {
          c.endsAt = 0;
          c.active = false;
          c.disabled = false;
        }
        world.ts = Date.now();
        publishState(true);
        return;
      }
      if (op === OP.upgradeChoices) {
        handleUpgradeChoices(r);
        return;
      }
      if (op === OP.handshake) {
        resetWorld();
        world.ts = Date.now();
        publishState(true);
      }
    } catch (err) {
      noteParseErr(`op ${fmtOp(op)}: ${err?.message || err}`);
    }
  }

  // ----------------------------------------------------------- Видимость и съедобность (правила клиента)
  function viewHalf() {
    const zoom = Math.max(0.05, world.camera.zoom);
    return { w: innerWidth / 2 / zoom, h: innerHeight / 2 / zoom };
  }

  function inView(e, half, margin) {
    return Math.abs(e.x - world.camera.x) <= half.w + e.radius + margin
      && Math.abs(e.y - world.camera.y) <= half.h + e.radius + margin;
  }

  // Рисует ли клиент это животное сейчас. Всё остальное для HUD и бота не существует:
  // ушло из видимости, сидит в норе, нырнуло или невидимо.
  function isAnimalDrawn(e, half) {
    if (!e.hasPos || e.holeId > 0 || e.diving || !e.visible) return false;
    if (world.tick - 1 - e.syncTick <= STALE_TICKS) return true;
    return e.isStatic && e.syncTick > -Infinity && inView(e, half, 60);
  }

  // Съедобность еды из zb плюс переопределения Wb() отдельных классов еды.
  function canEatFood(tier, foodEnt) {
    const slug = foodEnt.speciesName;
    if (!GD.foodEdible(slug, tier)) return false;
    if (slug === 'water') return world.player.resourceType === 'water';
    if (slug === 'ostrich_egg') return tier !== 13;
    if (slug === 'flesh') {
      if (foodEnt.droppedById && foodEnt.droppedById === world.player.id) return false;
      if (foodEnt.foodSub === 1 && tier < 6) return false;
      if (foodEnt.foodSub === 2 && tier < 11) return false;
    }
    return true;
  }

  const TERRAIN_TYPES = new Set([
    'hill', 'rock', 'puddle', 'mud', 'lake', 'river', 'volcano', 'island', 'tree', 'hole',
    'healing_stone', 'bush', 'flytrap', 'flytrap_head', 'arena', 'balloon', 'cake'
  ]);
  const TERRAIN_RANGE = 2200;
  const MAX_TERRAIN = 160;

  function isResourceSource(e) {
    const type = world.player.resourceType;
    if (type === 'water') return e.type === 'lake' || e.type === 'river' || (e.type === 'puddle' && e.speciesIdx !== GD.LAVA_PUDDLE);
    if (type === 'lava') return e.type === 'puddle' && e.speciesIdx === GD.LAVA_PUDDLE;
    return e.type === 'healing_stone';
  }

  // ----------------------------------------------------------- 1v1 Spectate Recorder (буфер полных дуэлей)
  const REC_MAX_FIGHTS = 16;
  const REC_MAX_FRAMES_SELF = 5400;     // ~9 мин при 10 Гц — свой бой храним целиком
  const REC_MAX_FRAMES_SPECTATE = 1800; // ~3 мин при 10 Гц для чужих боёв
  const REC_MIN_INTERVAL_MS = 60;       // ~16 Гц запись
  const REC_FROZEN_MS_SELF = 8000;      // свой бой не рвём из-за коротких пауз/лагов
  const REC_FROZEN_MS_SPECTATE = 2500;  // стоп чужой записи при застывании обоих бойцов (выход из камеры)
  // Живёт в window: при Hot-Reload новый экземпляр продолжает те же записи, а не начинает с нуля.
  const recorder = window.__mopeHudRecorder ??= {
    enabled: true,
    fights: [],
    active: new Map(), // arenaId -> fightObj
    lastFrameAt: new Map(),
    lastSnap: new Map(), // arenaId -> { hp1, hp2, combo1, combo2, boost1, boost2 }
    lastMotionAt: new Map(),
    lastPose: new Map(),
    haltedPose: new Map(),
    lastBot: null,
    lastBotAt: 0,
    botBoostLatched: false,
    botBoostAct: ''
  };
  if (recorder.lastBot === undefined) recorder.lastBot = null;
  if (!Number.isFinite(recorder.lastBotAt)) recorder.lastBotAt = 0;
  if (recorder.botBoostLatched === undefined) recorder.botBoostLatched = false;
  if (typeof recorder.botBoostAct !== 'string') recorder.botBoostAct = '';

  function finalizeFight(arenaId, trimFrozen = false) {
    const f = recorder.active.get(arenaId);
    recorder.active.delete(arenaId);
    recorder.lastFrameAt.delete(arenaId);
    recorder.lastSnap.delete(arenaId);
    recorder.lastMotionAt.delete(arenaId);
    recorder.lastPose.delete(arenaId);
    if (!f) return;
    if (trimFrozen && f.frames.length > 2) {
      let endIdx = f.frames.length - 1;
      const last = f.frames[endIdx];
      while (endIdx > 0) {
        const prev = f.frames[endIdx - 1];
        const same = prev.p1.x === last.p1.x && prev.p1.y === last.p1.y && prev.p1.angle === last.p1.angle
          && prev.p2.x === last.p2.x && prev.p2.y === last.p2.y && prev.p2.angle === last.p2.angle;
        if (!same) break;
        endIdx--;
      }
      f.frames.length = Math.min(f.frames.length, endIdx + 2);
    }
    if (f.frames.length < 6) return;
    f.endedAt = Date.now();
    recorder.fights.push(f);
    if (recorder.fights.length > REC_MAX_FIGHTS) recorder.fights.shift();
  }

  function poseSignature(p1, p2, r) {
    const rKey = Number.isFinite(r) ? Math.round(r * 10) / 10 : 0;
    return `${p1.x},${p1.y},${p1.angle},${p1.hp},${p1.biteCombo}|${p2.x},${p2.y},${p2.angle},${p2.hp},${p2.biteCombo}|${rKey}`;
  }

  function isSelfArenaMatch(arenaSnap, selfId) {
    const sid = Number(selfId) > 0 ? String(Number(selfId)) : '';
    if (!sid || !arenaSnap) return Boolean(arenaSnap?.isSelf);
    const p1Id = arenaSnap.player1Id ? String(arenaSnap.player1Id) : String(arenaSnap.p1?.id || '');
    const p2Id = arenaSnap.player2Id ? String(arenaSnap.player2Id) : String(arenaSnap.p2?.id || '');
    return Boolean(arenaSnap.isSelf || p1Id === sid || p2Id === sid);
  }

  function recordArenaFrame(arenaSnap, p, now) {
    if (!recorder.enabled) return;
    // Закрываем исчезнувшие арены.
    for (const activeId of [...recorder.active.keys()]) {
      if (!arenaSnap || arenaSnap.id !== activeId) finalizeFight(activeId, true);
    }
    for (const haltedId of [...recorder.haltedPose.keys()]) {
      if (!arenaSnap || arenaSnap.id !== haltedId) recorder.haltedPose.delete(haltedId);
    }
    if (!arenaSnap || !arenaSnap.p1 || !arenaSnap.p2) return;

    const id = arenaSnap.id;
    const prevAt = recorder.lastFrameAt.get(id) || 0;
    if (now - prevAt < REC_MIN_INTERVAL_MS) return;

    const selfIdStr = Number(p.id) > 0 ? String(Number(p.id)) : '';
    const isSelfNow = isSelfArenaMatch(arenaSnap, p.id);

    const packP = (e, isSelfEnt, combo) => ({
      id: e.id,
      x: Math.round(e.x * 10) / 10,
      y: Math.round(e.y * 10) / 10,
      vx: Math.round((e.combatVx ?? e.vx) * 10) / 10,
      vy: Math.round((e.combatVy ?? e.vy) * 10) / 10,
      angle: Math.round(e.angle * 1000) / 1000,
      angularVel: Math.round((e.angularVel || 0) * 1000) / 1000,
      radius: Math.round(e.radius * 10) / 10,
      hp: Math.round(e.hp),
      water: isSelfEnt ? Math.round(p.water) : (Number.isFinite(e.water) ? Math.round(e.water) : (e.lowResource ? 15 : 70)),
      boosting: Boolean(e.boosting),
      biteCombo: combo || 0
    });

    const p1 = packP(arenaSnap.p1, Boolean(selfIdStr && String(arenaSnap.p1.id) === selfIdStr), arenaSnap.combo1);
    const p2 = packP(arenaSnap.p2, Boolean(selfIdStr && String(arenaSnap.p2.id) === selfIdStr), arenaSnap.combo2);
    const pose = poseSignature(p1, p2, arenaSnap.r);
    const halted = recorder.haltedPose.get(id);
    if (halted !== undefined) {
      if (halted === pose && !isSelfNow) return;
      recorder.haltedPose.delete(id);
    }

    recorder.lastFrameAt.set(id, now);
    const prevPose = recorder.lastPose.get(id);
    const frozenLimitMs = (isSelfNow || recorder.active.get(id)?.isSelf) ? REC_FROZEN_MS_SELF : REC_FROZEN_MS_SPECTATE;
    if (prevPose !== pose) {
      recorder.lastPose.set(id, pose);
      recorder.lastMotionAt.set(id, now);
    } else if (recorder.active.has(id) && now - (recorder.lastMotionAt.get(id) || now) > frozenLimitMs) {
      recorder.haltedPose.set(id, pose);
      finalizeFight(id, true);
      return;
    }

    let fight = recorder.active.get(id);
    if (!fight) {
      fight = {
        id: `${id}-${Date.now()}`,
        arenaId: id,
        isSelf: isSelfNow,
        startedAt: Date.now(),
        endedAt: 0,
        p1Meta: { id: arenaSnap.p1.id, name: arenaSnap.p1.name, species: arenaSnap.p1.species },
        p2Meta: { id: arenaSnap.p2.id, name: arenaSnap.p2.name, species: arenaSnap.p2.species },
        frames: []
      };
      recorder.active.set(id, fight);
      recorder.lastMotionAt.set(id, now);
      recorder.lastPose.set(id, pose);
    } else {
      // Если selfId появился позже (например после Hot-Reload или delayed selfSpawn), повышаем запись до своей.
      if (isSelfNow && !fight.isSelf) fight.isSelf = true;
      if (!fight.p1Meta.name && arenaSnap.p1.name) fight.p1Meta.name = arenaSnap.p1.name;
      if (!fight.p2Meta.name && arenaSnap.p2.name) fight.p2Meta.name = arenaSnap.p2.name;
    }
    const prev = recorder.lastSnap.get(id);
    const events = [];
    if (prev) {
      if (p1.hp < prev.hp1) events.push({ kind: 'hp_drop', target: 'p1', delta: prev.hp1 - p1.hp });
      if (p2.hp < prev.hp2) events.push({ kind: 'hp_drop', target: 'p2', delta: prev.hp2 - p2.hp });
      if (p1.biteCombo !== prev.combo1) events.push({ kind: 'combo', target: 'p1', value: p1.biteCombo });
      if (p2.biteCombo !== prev.combo2) events.push({ kind: 'combo', target: 'p2', value: p2.biteCombo });
      if (p1.boosting && !prev.boost1) events.push({ kind: 'boost', target: 'p1' });
      if (p2.boosting && !prev.boost2) events.push({ kind: 'boost', target: 'p2' });
    }
    recorder.lastSnap.set(id, {
      hp1: p1.hp, hp2: p2.hp, combo1: p1.biteCombo, combo2: p2.biteCombo, boost1: p1.boosting, boost2: p2.boosting
    });

    const frameObj = {
      t: Math.round(now - (fight._t0 ??= now)),
      arena: {
        cx: Math.round(arenaSnap.cx * 10) / 10,
        cy: Math.round(arenaSnap.cy * 10) / 10,
        r: Math.round(arenaSnap.r * 10) / 10,
        outerR: Math.round(arenaSnap.outerR * 10) / 10
      },
      p1,
      p2,
      events
    };
    // Телеметрия решений решателя для своих боёв (не ломает старые реплеи и viewer).
    // Буст защёлкивается до ближайшего снимка (~100 мс), чтобы не теряться между тиками бота.
      if ((fight.isSelf || isSelfNow) && recorder.lastBot && now - recorder.lastBotAt <= 450) {
      const bstLatched = Boolean(recorder.lastBot.bst || recorder.botBoostLatched);
      frameObj.bot = {
        ...recorder.lastBot,
        bst: bstLatched ? 1 : 0,
        act: recorder.botBoostLatched && !recorder.lastBot.bst && recorder.botBoostAct ? recorder.botBoostAct : recorder.lastBot.act,
        age: Math.max(0, Math.round(now - recorder.lastBotAt))
      };
      frameObj.cmdAngle = recorder.lastBot.ang;
      frameObj.cmdThrottle = recorder.lastBot.thr;
      frameObj.cmdBoost = Boolean(bstLatched);
      frameObj.dispatchLatencyMs = recorder.lastBot.dsp;
      recorder.botBoostLatched = false;
      recorder.botBoostAct = '';
    }
    fight.frames.push(frameObj);
    const maxFrames = fight.isSelf ? REC_MAX_FRAMES_SELF : REC_MAX_FRAMES_SPECTATE;
    if (fight.frames.length > maxFrames) fight.frames.shift();
  }

  function summarizeFightDiagnostics(f) {
    const fr = Array.isArray(f?.frames) ? f.frames : [];
    let botFrames = 0; let boosts = 0; let stallFrames = 0; let dlySum = 0; let dspSum = 0;
    const macroCounts = { ENGAGE: 0, CENTER_RESET: 0, SPACING_HOLD: 0, BAIT_PROBE: 0 };
    let maxPassive = 0;
    for (const x of fr) {
      if (!x.bot) continue;
      botFrames++;
      if (x.bot.bst) boosts++;
      if (x.bot.age > 260) stallFrames++;
      dlySum += Number(x.bot.dly) || 0;
      dspSum += Number(x.bot.dsp) || 0;
      if (x.bot.mp && x.bot.mp in macroCounts) macroCounts[x.bot.mp]++;
      if (Number(x.bot.op) > maxPassive) maxPassive = Number(x.bot.op);
    }
    return {
      frames: fr.length,
      botFrames,
      boosts,
      stallFrames,
      avgDelayMs: botFrames ? Math.round(dlySum / botFrames) : 0,
      avgDispatchMs: botFrames ? Math.round(dspSum / botFrames) : 0,
      maxOppPassive: Math.round(maxPassive * 100) / 100,
      macroCounts
    };
  }

  function exportFightsPayload() {
    const all = recorder.fights.map(({ _t0, ...rest }) => ({ ...rest, diagnostics: summarizeFightDiagnostics(rest) }));
    for (const f of recorder.active.values()) {
      if (f.frames.length >= 6) {
        const { _t0, ...rest } = f;
        all.push({ ...rest, active: true, diagnostics: summarizeFightDiagnostics(rest) });
      }
    }
    return {
      schemaVersion: 2,
      exportedAt: new Date().toISOString(),
      source: 'mope-hud-live-recorder-v2',
      fights: all
    };
  }

  telemOn(document, 'mope-hud:recorder-toggle', (e) => {
    try {
      const d = typeof e.detail === 'string' ? JSON.parse(e.detail) : e.detail;
      if (typeof d?.enabled === 'boolean') recorder.enabled = d.enabled;
    } catch { /* ignore */ }
  });
  telemOn(document, 'mope-hud:recorder-bot', (e) => {
    try {
      const d = typeof e.detail === 'string' ? JSON.parse(e.detail) : e.detail;
      if (d && typeof d === 'object' && Number.isFinite(d.ang)) {
        recorder.lastBot = {
          ang: Math.round(d.ang * 1000) / 1000,
          thr: Number.isFinite(d.thr) ? Math.round(d.thr * 100) / 100 : 1,
          bst: d.bst ? 1 : 0,
          act: typeof d.act === 'string' ? d.act : '',
          ph: typeof d.ph === 'string' ? d.ph : 'open',
          myI: Number.isFinite(d.myI) ? Math.round(d.myI * 100) / 100 : 0,
          opI: Number.isFinite(d.opI) ? Math.round(d.opI * 100) / 100 : 0,
          lead: Number.isFinite(d.lead) ? Math.round(d.lead) : 0,
          dly: Number.isFinite(d.dly) ? Math.round(d.dly) : 0,
          tl: Number.isFinite(d.tl) ? d.tl : 0,
          nr: d.nr ? 1 : 0,
          mp: typeof d.mp === 'string' ? d.mp : 'ENGAGE',
          os: typeof d.os === 'string' ? d.os : 'balanced',
          op: Number.isFinite(d.op) ? Math.round(d.op * 100) / 100 : 0,
          dsp: Number.isFinite(d.dsp) ? Math.round(d.dsp) : 0,
          rtt: Number.isFinite(d.rtt) ? Math.round(d.rtt) : 0
        };
        if (d.bst) {
          recorder.botBoostLatched = true;
          recorder.botBoostAct = recorder.lastBot.act;
        }
        recorder.lastBotAt = performance.now();
      }
    } catch { /* ignore */ }
  });
  telemOn(document, 'mope-hud:recorder-clear', () => {
    recorder.fights.length = 0;
    recorder.active.clear();
    recorder.lastFrameAt.clear();
    recorder.lastSnap.clear();
    recorder.lastMotionAt.clear();
    recorder.lastPose.clear();
    recorder.haltedPose.clear();
    recorder.lastBot = null;
    recorder.lastBotAt = 0;
    recorder.botBoostLatched = false;
    recorder.botBoostAct = '';
  });
  telemOn(document, 'mope-hud:recorder-export', () => {
    document.dispatchEvent(new CustomEvent('mope-hud:recorder-data', {
      detail: JSON.stringify(exportFightsPayload())
    }));
  });
  telemOn(document, 'mope-hud:recorder-status-req', () => {
    const frames = recorder.fights.reduce((s, f) => s + f.frames.length, 0)
      + [...recorder.active.values()].reduce((s, f) => s + f.frames.length, 0);
    document.dispatchEvent(new CustomEvent('mope-hud:recorder-status', {
      detail: JSON.stringify({
        enabled: recorder.enabled,
        fights: recorder.fights.length + recorder.active.size,
        frames
      })
    }));
  });

  // ----------------------------------------------------------- Построение снапшота
  function buildSnapshot() {
    const now = performance.now();
    const p = world.player;
    const selfId = p.id;
    const selfEnt = selfId > 0 ? world.entities.get(selfId) : null;
    if (selfEnt) syncPlayerFromEntity(selfEnt);
    // Пока своё животное не получено, тир и позиция неизвестны, поэтому угрозы не считаем.
    const selfReady = Boolean(world.alive && selfEnt?.type === 'animal' && selfEnt.hasPos);
    const stale = now - world.packetAt > WORLD_STALE_MS;

    const px = p.x;
    const py = p.y;
    const pTier = p.tier || 1;
    const pRad = p.radius || 14;
    const pLike = { tier: pTier, species: p.species };
    const half = viewHalf();

    const animals = [];
    const hazardFoods = [];
    const foods = [];
    const threats = [];
    const nearTerrain = [];
    const sources = [];
    const ALWAYS_SEND_FOODS = new Set(['cactus', 'beehive', 'mushroom', 'watermelon', 'melon', 'aloevera', 'aloevera_leaf']);

    for (const [id, e] of world.entities) {
      if (!e.hasPos || id === selfId) continue;
      const centerDist = Math.hypot(e.x - px, e.y - py);

      if (TERRAIN_TYPES.has(e.type)) {
        const item = {
          id: String(id), type: e.type, species: e.speciesIdx, x: e.x, y: e.y,
          radius: e.radius, w: e.size, h: e.height, angle: e.angle, d: centerDist - e.radius
        };
        if (item.d <= TERRAIN_RANGE) nearTerrain.push(item);
        else if (isResourceSource(e)) sources.push(item);
        continue;
      }
      if (centerDist > 2600) continue;

      if (e.type === 'animal') {
        if (!selfReady || stale || isFormerSelf(id, now) || !isAnimalDrawn(e, half)) continue;
        const eLike = { tier: e.tier, species: e.speciesName };
        const isPredator = GD.canEatAnimal(eLike, pLike);
        const isPrey = !isPredator && !e.flying && !e.spawnImmunity && GD.canEatAnimal(pLike, eLike);
        const rival = pTier >= 15 && e.tier === pTier;
        const item = {
          id: String(id), kind: isPredator ? 'predator' : isPrey ? 'prey' : 'player',
          name: e.name, species: e.speciesName, subspecies: e.subspecies, tier: e.tier,
          x: e.x, y: e.y, vx: e.vx, vy: e.vy,
          combatVx: e.combatVx ?? e.vx, combatVy: e.combatVy ?? e.vy,
          angle: e.angle, angularVel: e.angularVel || 0, radius: e.radius,
          hp: e.hp, maxHp: 100, xpValue: 0,
          water: Math.round(e.lowResource ? Math.min(15, e.estWater ?? 15) : (e.estWater ?? 85)),
          danger: isPredator ? 0.6 : rival ? 0.25 : 0,
          edibility: isPredator ? -1 : isPrey ? 1 : 0,
          diving: Boolean(e.diving), holeId: e.holeId > 0 ? String(e.holeId) : '',
          flying: e.flying, inTree: e.inTree, boosting: Boolean(e.boosting),
          spawnImmunity: Boolean(e.spawnImmunity), usingAbility1: Boolean(e.usingAbility1),
          lowResource: Boolean(e.lowResource), wins: e.wins || 0, rival, seen: true, d: centerDist
        };
        animals.push(item);

        if (isPredator) {
          const distance = Math.max(0, centerDist - pRad - e.radius);
          const ux = centerDist > 1e-4 ? (px - e.x) / centerDist : 0;
          const uy = centerDist > 1e-4 ? (py - e.y) / centerDist : 0;
          const closing = (e.vx - p.vx) * ux + (e.vy - p.vy) * uy;
          const etaMs = closing > 15 ? (distance / closing) * 1000 : 99999;
          const near = Math.max(0, 1 - distance / 750);
          const soon = etaMs < 3500 ? 1 - etaMs / 3500 : 0;
          const score = Math.min(1, 0.1 + near * 0.6 + soon * 0.35);
          threats.push({
            id: String(id), label: GD.title(e.speciesName), nick: e.name, species: e.speciesName, tier: e.tier,
            level: score >= 0.8 ? 'critical' : score >= 0.6 ? 'high' : score >= 0.35 ? 'medium' : 'low',
            x: e.x, y: e.y, vx: e.vx, vy: e.vy, angle: e.angle, radius: e.radius,
            distance, etaMs, score, reason: closing > 40 ? 'сближается' : 'рядом'
          });
        }
      } else if (e.type === 'food' && selfReady) {
        const edible = canEatFood(pTier, e);
        const alwaysSend = ALWAYS_SEND_FOODS.has(e.speciesName);
        if (!edible && !alwaysSend) continue;
        const info = GD.FOODS[e.speciesName] || { value: 0, bites: false };
        const isHazard = e.speciesName === 'cactus' || e.speciesName === 'beehive';
        const item = {
          id: String(id),
          kind: e.speciesName === 'water' ? 'water' : (!edible && isHazard ? 'hazard_food' : 'food'),
          name: '', species: e.speciesName, tier: 0,
          x: e.x, y: e.y, vx: e.vx, vy: e.vy, angle: e.angle, radius: e.radius,
          hp: e.hp, maxHp: 100, xpValue: edible ? info.value : 0, danger: isHazard ? 0.5 : 0,
          edibility: edible ? 1 : 0, edible, hazard: isHazard,
          bites: Boolean(info.bites), seen: inView(e, half, 40), d: centerDist
        };
        if (isHazard || !edible) hazardFoods.push(item);
        else foods.push(item);
      }
    }

    const byD = (a, b) => a.d - b.d;
    // В лимит MAX_ENTITIES первыми попадают животные, потом ближайшая еда.
    animals.sort(byD);
    hazardFoods.sort(byD);
    foods.sort(byD);
    threats.sort((a, b) => b.score - a.score || a.distance - b.distance);
    nearTerrain.sort(byD);
    sources.sort(byD);

    const ab1 = world.cooldowns.ability1;
    const dive = world.cooldowns.dive;
    const abilityCooldownMs = Math.max(0, Math.round(ab1.endsAt - now));

    // Определение активной 1v1-арены (своя или spectate — ближайшая живая arena с 2 участниками).
    let arenaSnap = null;
    for (const [id, e] of world.entities) {
      if (e.type !== 'arena' || !e.hasPos) continue;
      const e1 = e.player1Id ? world.entities.get(Number(e.player1Id)) : null;
      const e2 = e.player2Id ? world.entities.get(Number(e.player2Id)) : null;
      const selfIdNum = Number(selfId) || 0;
      const p1IdNum = Number(e.player1Id) || 0;
      const p2IdNum = Number(e.player2Id) || 0;
      const isSelf = (selfIdNum > 0 && (p1IdNum === selfIdNum || p2IdNum === selfIdNum));
      if (!isSelf && arenaSnap && arenaSnap.isSelf) continue;
      const outerR = Math.max(20, (e.size - 2) / 2);
      const innerR = Math.max(0, outerR - (e.wallThickness || 0));
      const snapEnt = (ent) => (ent && ent.hasPos ? {
        id: String(ent.id),
        name: ent.name || '',
        species: ent.speciesName || '',
        tier: ent.tier || 0,
        x: ent.x, y: ent.y, vx: ent.vx, vy: ent.vy,
        combatVx: ent.combatVx ?? ent.vx, combatVy: ent.combatVy ?? ent.vy,
        angle: ent.angle, angularVel: ent.angularVel || 0,
        angularAccel: ent.angularAccel || 0,
        boostCdMs: ent.lastBoostStartAt > 0 ? Math.max(0, Math.round(1900 - (now - ent.lastBoostStartAt))) : 0,
        radius: ent.radius, hp: ent.hp,
        water: ent.id === selfId ? Math.round(p.water) : Math.round(ent.lowResource ? Math.min(15, ent.estWater ?? 15) : (ent.estWater ?? 85)),
        boosting: Boolean(ent.boosting),
        lowResource: Boolean(ent.lowResource),
        wins: ent.wins || 0
      } : null);
      const p1Info = snapEnt(e1);
      const p2Info = snapEnt(e2);
      const cand = {
        id: String(id),
        cx: e.x, cy: e.y,
        outerR,
        r: innerR,
        wallThickness: e.wallThickness || 0,
        innerFrac: e.innerFrac || 0,
        outerFrac: e.outerFrac || 0,
        finalWall: Boolean(e.finalWall),
        shrinkRate: e.shrinkRate || 0,
        timerSec: e.timerSec || 0,
        message: e.message || '',
        player1Id: e.player1Id ? String(e.player1Id) : '',
        player2Id: e.player2Id ? String(e.player2Id) : '',
        wins1: e.wins1 || 0,
        wins2: e.wins2 || 0,
        bites1: e.bites1 || 0,
        bites2: e.bites2 || 0,
        combo1: e.combo1 || 0,
        combo2: e.combo2 || 0,
        isSelf,
        p1: p1Info,
        p2: p2Info,
        opponent: isSelf ? (p1IdNum === selfIdNum ? p2Info : p1Info) : null
      };
      if (isSelf || !arenaSnap) arenaSnap = cand;
    }

    recordArenaFrame(arenaSnap, p, now);

    return {
      connected: world.connected,
      clientId: 'mope-live-v61',
      version: '7.0.0',
      capabilities: { steer: true, ability: true, radar: true, threats: true, respawn: true, evolve: true, chat: true },
      ts: world.ts || Date.now(),
      tick: world.tick,
      rttMs: world.rttMs,
      alive: world.alive,
      ready: selfReady,
      stale,
      biome: world.biome,
      arena: arenaSnap,
      world: { width: MAP_W, height: MAP_H },
      camera: { x: world.camera.x, y: world.camera.y, zoom: world.camera.zoom },
      player: {
        id: selfId > 0 ? String(selfId) : '',
        x: p.x, y: p.y, vx: p.vx, vy: p.vy,
        combatVx: p.combatVx ?? p.vx, combatVy: p.combatVy ?? p.vy,
        angle: p.angle, angularVel: p.angularVel || 0, radius: p.radius, speed: p.speed,
        tier: p.tier, species: p.species, subspecies: p.subspecies, name: p.name,
        xp: p.xp, maxXp: p.maxXp, hp: p.hp, maxHp: p.maxHp,
        water: p.water, maxWater: p.maxWater, resourceType: p.resourceType, oxygen: p.oxygen,
        holeId: p.holeId > 0 ? String(p.holeId) : '',
        inTree: p.inTree,
        diving: Boolean(selfEnt?.diving),
        flying: Boolean(selfEnt?.flying),
        boosting: Boolean(p.boosting),
        status: p.status,
        abilityReady: world.alive && !ab1.disabled && !ab1.active && abilityCooldownMs === 0,
        abilityCooldownMs,
        diveReady: world.alive && !dive.disabled && dive.endsAt <= now,
        boostReady: world.alive
      },
      entities: [...animals, ...hazardFoods, ...foods],
      threats,
      terrain: [...nearTerrain.slice(0, MAX_TERRAIN), ...sources.slice(0, 6)],
      evolution: world.evolution,
      respawn: { canRespawn: !world.alive, delayMs: 0 },
      chat: { recent: world.chatRecent, cooldownMs: 2500 }
    };
  }

  let lastPublish = 0;
  let publishTimer = 0;
  function publishState(force = true) {
    const now = performance.now();
    if (force || now - lastPublish >= 32) {
      if (publishTimer) {
        clearTimeout(publishTimer);
        publishTimer = 0;
      }
      lastPublish = now;
      document.dispatchEvent(new CustomEvent('mope-client:state', { detail: buildSnapshot() }));
      return;
    }
    if (!publishTimer) {
      publishTimer = setTimeout(() => {
        publishTimer = 0;
        lastPublish = performance.now();
        document.dispatchEvent(new CustomEvent('mope-client:state', { detail: buildSnapshot() }));
      }, 32 - (now - lastPublish));
    }
  }

  // ----------------------------------------------------------- Регистрация адаптера в MopeControlledClient (MAIN)
  function sendCmd(cmd) {
    window.postMessage({ channel: CHANNEL, type: 'cmd', cmd }, '*');
  }

  const adapter = {
    clientId: 'mope-live-v60',
    version: '6.0.0',
    capabilities: { steer: true, ability: true, radar: true, threats: true, respawn: true, evolve: true, chat: true },
    getState: () => buildSnapshot(),
    steer: (cmd) => sendCmd({ ...cmd, type: 'steer' }),
    ability: (cmd) => sendCmd({ ...cmd, type: 'ability' }),
    boost: (cmd) => sendCmd({ ...cmd, type: 'boost' }),
    dive: (cmd) => sendCmd({ ...cmd, type: 'dive' }),
    respawn: (cmd) => sendCmd({ ...cmd, type: 'respawn' }),
    reconnect: (cmd) => sendCmd({ ...cmd, type: 'reconnect' }),
    evolve: (cmd) => sendCmd({ ...cmd, type: 'evolve' }),
    chat: (cmd) => sendCmd({ ...cmd, type: 'chat' })
  };

  function tryRegister() {
    if (window.MopeControlledClient?.register) {
      window.MopeControlledClient.register(adapter);
      return true;
    }
    return false;
  }

  telemOn(document, 'mope-client:bridge-ready', tryRegister);
  const regTimer = setTimeout(tryRegister, 100);

  // ----------------------------------------------------------- Hot-Reload: сериализация, восстановление и teardown (без F5)
  const STATIC_HOT_TYPES = new Set(['lake', 'hill', 'rock', 'bush', 'tree', 'mud', 'river', 'hole', 'healing_stone', 'volcano']);
  function serializeEntityPlain(e) {
    const sp = e.speciesName || e.species || '';
    return {
      id: e.id, type: e.type, speciesIdx: e.speciesIdx || 0, speciesName: sp, species: sp,
      subspecies: e.subspecies || 0, biome: e.biome || 'land', tier: e.tier || 0,
      name: e.name || '', equippedItemId: e.equippedItemId || '',
      canClimbTree: Boolean(e.canClimbTree),
      x: e.x, y: e.y, hasX: Boolean(e.hasX || Number.isFinite(e.x)), hasY: Boolean(e.hasY || Number.isFinite(e.y)),
      hasPos: Boolean(e.hasPos || (Number.isFinite(e.x) && Number.isFinite(e.y))),
      vx: e.vx || 0, vy: e.vy || 0,
      combatVx: e.combatVx || 0, combatVy: e.combatVy || 0, combatAng: e.combatAng ?? (e.angle || 0),
      angle: e.angle || 0, angularVel: e.angularVel || 0, angularAccel: e.angularAccel || 0,
      size: e.size || 0, height: e.height || e.size || 0, radius: e.radius || 16,
      hp: e.hp ?? 100, maxHp: e.maxHp ?? 100,
      isStatic: Boolean(e.isStatic), holeId: e.holeId || 0, w: e.w || 0, h: e.h || 0,
      boosting: Boolean(e.boosting), estWater: e.estWater ?? 85, lowResource: Boolean(e.lowResource),
      wins: e.wins || 0, inTree: Boolean(e.inTree), diving: Boolean(e.diving), flying: Boolean(e.flying),
      underBush: Boolean(e.underBush), usingAbility1: Boolean(e.usingAbility1),
      visible: e.visible !== false, spawnImmunity: Boolean(e.spawnImmunity),
      player1Id: e.player1Id || 0, player2Id: e.player2Id || 0,
      r: e.r || 0, outerR: e.outerR || 0,
      combo1: e.combo1 || 0, combo2: e.combo2 || 0,
      wins1: e.wins1 || 0, wins2: e.wins2 || 0,
      bites1: e.bites1 || 0, bites2: e.bites2 || 0,
      timerSec: e.timerSec || 0, wallThickness: e.wallThickness || 0,
      shrinkRate: e.shrinkRate || 0, innerFrac: e.innerFrac || 0, outerFrac: e.outerFrac || 0,
      finalWall: Boolean(e.finalWall), message: e.message || ''
    };
  }

  function buildHydratedEntity(raw, now, syncTick) {
    const id = Number(raw.id) || 0;
    const type = raw.type || 'animal';
    const cfg = TYPE_CFG[type] || { dynamic: false };
    const sp = raw.speciesName || raw.species || '';
    const hasX = Boolean(raw.hasX || Number.isFinite(raw.x));
    const hasY = Boolean(raw.hasY || Number.isFinite(raw.y));
    const size = Number(raw.size) || (Number(raw.radius) > 0 ? Number(raw.radius) * 2 : 28);
    const ent = {
      id,
      type,
      speciesIdx: Number(raw.speciesIdx) || 0,
      speciesName: sp,
      subspecies: Number(raw.subspecies) || 0,
      biome: raw.biome || 'land',
      x: Number.isFinite(raw.x) ? Number(raw.x) : 0,
      y: Number.isFinite(raw.y) ? Number(raw.y) : 0,
      vx: Number(raw.vx) || 0,
      vy: Number(raw.vy) || 0,
      combatVx: Number(raw.combatVx) || 0,
      combatVy: Number(raw.combatVy) || 0,
      combatAng: Number.isFinite(raw.combatAng) ? Number(raw.combatAng) : (Number(raw.angle) || 0),
      hasX,
      hasY,
      hasPos: Boolean(raw.hasPos || (hasX && hasY)),
      angle: Number(raw.angle) || 0,
      angularVel: Number(raw.angularVel) || 0,
      prevAngularVel: Number(raw.angularVel) || 0,
      angularAccel: Number(raw.angularAccel) || 0,
      lastBoostStartAt: 0,
      size,
      height: Number(raw.height) || size,
      radius: Number(raw.radius) > 0 ? Number(raw.radius) : Math.max(4, size / 2),
      tier: Number(raw.tier) || (type === 'animal' && sp ? GD.traits(sp).tier : 0),
      hp: raw.hp ?? 100,
      maxHp: raw.maxHp ?? 100,
      name: raw.name || '',
      equippedItemId: raw.equippedItemId || '',
      canClimbTree: Boolean(raw.canClimbTree),
      isStatic: raw.isStatic !== undefined ? Boolean(raw.isStatic) : !cfg.dynamic,
      holeId: Number(raw.holeId) || 0,
      visibleInHole: false,
      inTree: Boolean(raw.inTree),
      diving: Boolean(raw.diving),
      flying: Boolean(raw.flying),
      underBush: Boolean(raw.underBush),
      usingAbility1: Boolean(raw.usingAbility1),
      lowResource: Boolean(raw.lowResource),
      boosting: Boolean(raw.boosting),
      statusBoost: false,
      estWater: raw.estWater ?? 85,
      waterAt: now,
      lastHp: raw.hp ?? 100,
      lastHpDropAt: 0,
      lastBiteEventAt: 0,
      lastBoostInferAt: 0,
      prevBoosting: Boolean(raw.boosting),
      visible: raw.visible !== false,
      spawnImmunity: Boolean(raw.spawnImmunity),
      wins: Number(raw.wins) || 0,
      foodSub: 0,
      droppedById: 0,
      rolling: false,
      status: {},
      posAt: now,
      angAt: now,
      syncTick,
      updatedAt: now
    };
    if (type === 'arena') {
      ent.player1Id = Number(raw.player1Id) || 0;
      ent.player2Id = Number(raw.player2Id) || 0;
      ent.r = Number(raw.r) || 0;
      ent.outerR = Number(raw.outerR) || 0;
      ent.combo1 = Number(raw.combo1) || 0;
      ent.combo2 = Number(raw.combo2) || 0;
      ent.wins1 = Number(raw.wins1) || 0;
      ent.wins2 = Number(raw.wins2) || 0;
      ent.bites1 = Number(raw.bites1) || 0;
      ent.bites2 = Number(raw.bites2) || 0;
      ent.timerSec = Number(raw.timerSec) || 0;
      ent.wallThickness = Number(raw.wallThickness) || 0;
      ent.shrinkRate = Number(raw.shrinkRate) || 0;
      ent.innerFrac = Number(raw.innerFrac) || 0;
      ent.outerFrac = Number(raw.outerFrac) || 0;
      ent.finalWall = Boolean(raw.finalWall);
      ent.message = raw.message || '';
    }
    if (raw.w) ent.w = Number(raw.w) || 0;
    if (raw.h) ent.h = Number(raw.h) || 0;
    return ent;
  }

  function serializeHotState() {
    const staticObjs = [];
    const animals = [];
    let arena = null;
    const selfIdNum = Number(world.player.id) || 0;
    let arenaIsSelf = false;
    for (const e of world.entities.values()) {
      if (e.type === 'arena') {
        const eIsSelf = selfIdNum > 0 && (Number(e.player1Id) === selfIdNum || Number(e.player2Id) === selfIdNum);
        if (!arena || eIsSelf || !arenaIsSelf) {
          if (!arenaIsSelf || eIsSelf) {
            arena = serializeEntityPlain(e);
            arenaIsSelf = eIsSelf;
          }
        }
      }
      else if (e.isStatic || STATIC_HOT_TYPES.has(e.type)) staticObjs.push(serializeEntityPlain(e));
      else if (e.type === 'animal') animals.push(serializeEntityPlain(e));
    }
    return {
      schemaVersion: 1,
      ts: Date.now(),
      selfId: world.player.id || 0,
      xorKey: { ...PROTOCOL.xor },
      protoVersion: PROTOCOL.version,
      worldW: world.worldW || MAP_W,
      worldH: world.worldH || MAP_H,
      connected: Boolean(world.connected),
      alive: Boolean(world.alive),
      tick: world.tick || 0,
      rttMs: world.rttMs || 0,
      biome: world.biome || 'land',
      camera: { ...world.camera },
      player: {
        id: world.player.id, species: world.player.species, tier: world.player.tier,
        subspecies: world.player.subspecies || 0, name: world.player.name || '',
        xp: world.player.xp || 0, maxXp: world.player.maxXp || 100,
        hp: world.player.hp ?? 100, maxHp: world.player.maxHp || 100,
        water: world.player.water ?? 100, maxWater: world.player.maxWater || 100,
        resourceType: world.player.resourceType || 'water', oxygen: world.player.oxygen ?? 100,
        x: world.player.x, y: world.player.y, vx: world.player.vx || 0, vy: world.player.vy || 0,
        combatVx: world.player.combatVx || 0, combatVy: world.player.combatVy || 0,
        angle: world.player.angle || 0, angularVel: world.player.angularVel || 0,
        radius: world.player.radius || 14, speed: world.player.speed || 260,
        holeId: world.player.holeId || 0, inTree: Boolean(world.player.inTree),
        boosting: Boolean(world.player.boosting), rank: world.player.rank || 0
      },
      staticObjs,
      arena,
      entities: animals
    };
  }

  function hydrateHotState(snap) {
    if (!snap || typeof snap !== 'object') return false;
    const now = performance.now();
    if (snap.xorKey && typeof snap.xorKey === 'object') {
      for (const [k, v] of Object.entries(snap.xorKey)) {
        if (k in PROTOCOL.xor && Number.isFinite(Number(v))) PROTOCOL.xor[k] = Number(v);
      }
    }
    world.worldW = Number(snap.worldW) > 0 ? Number(snap.worldW) : MAP_W;
    world.worldH = Number(snap.worldH) > 0 ? Number(snap.worldH) : MAP_H;
    world.connected = snap.connected !== false;
    world.alive = Boolean(snap.alive);
    world.tick = Number(snap.tick) || 0;
    world.rttMs = Number(snap.rttMs) || 0;
    world.biome = typeof snap.biome === 'string' ? snap.biome : 'land';
    world.packetAt = now;
    if (snap.camera && typeof snap.camera === 'object') {
      world.camera.x = Number(snap.camera.x) || world.camera.x;
      world.camera.y = Number(snap.camera.y) || world.camera.y;
      world.camera.serverZoom = Number(snap.camera.serverZoom) || 1;
      world.camera.zoom = Number(snap.camera.zoom) || 1;
    }
    if (snap.player && typeof snap.player === 'object') {
      Object.assign(world.player, snap.player);
    }
    if (Number(snap.selfId) > 0) world.player.id = Number(snap.selfId);
    world.entities.clear();
    const putEnt = (raw) => {
      if (!raw || !raw.id) return;
      const e = buildHydratedEntity(raw, now, world.tick);
      world.entities.set(e.id, e);
    };
    if (Array.isArray(snap.staticObjs)) for (const sObj of snap.staticObjs) putEnt(sObj);
    if (Array.isArray(snap.entities)) for (const ent of snap.entities) putEnt(ent);
    if (snap.arena && typeof snap.arena === 'object') putEnt(snap.arena);
    tryRegister();
    publishState();
    return true;
  }

  function decodeBase64ToBytes(b64) {
    try {
      const bin = atob(b64);
      const out = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
      return out;
    } catch { return null; }
  }

  // Забираем сохранённый снимок от предыдущего экземпляра (после синхронного teardown).
  try {
    window.dispatchEvent(new Event('__mope_hud_teardown'));
  } catch { /* ignore */ }
  try {
    const rawHot = sessionStorage.getItem(HOT_STATE_KEY);
    if (rawHot) {
      sessionStorage.removeItem(HOT_STATE_KEY);
      const parsed = JSON.parse(rawHot);
      if (hydrateHotState(parsed)) {
        sessionStorage.setItem(HOT_TOAST_KEY, '1');
      }
    }
  } catch { /* ignore */ }

  telemOn(document, 'mope-hud:cdp-ws', (e) => {
    try {
      const msg = typeof e.detail === 'string' ? JSON.parse(e.detail) : e.detail;
      if (!msg || typeof msg.payloadData !== 'string') return;
      // Не дублируем пакеты, если живой WebSocket-перехватчик уже получает фреймы.
      if (performance.now() - lastLiveWsAt < 500) return;
      const u8 = decodeBase64ToBytes(msg.payloadData);
      if (!u8 || !u8.length) return;
      if (msg.direction === 'out') {
        pushRecentOp(parserDiag.outOps, u8[0]);
        if (u8[0] === PROTOCOL.op.pingOut) world.pingSentAt = performance.now();
      } else {
        world.connected = true;
        parseOuterPacket(u8);
      }
    } catch { /* ignore */ }
  });

  globalThis.MopeTelemetryHot = {
    serializeHotState,
    hydrateHotState,
    parseOuterPacket,
    getWorld: () => world,
    protocol: PROTOCOL
  };

  // ----------------------------------------------------------- Телеметрия сети и диагностика (mope-hud:net / probe-data)
  const sockets = globalThis.__mopeHudSockets || (globalThis.__mopeHudSockets = new Map());
  const inOpCounts = new Map();
  const outOpCounts = new Map();
  const sizeOf = (data) => data?.byteLength ?? data?.size ?? data?.length ?? 0;

  function bumpOp(map, data) {
    if (!data || typeof data.byteLength !== 'number' || data.byteLength < 1) return;
    const u8 = ArrayBuffer.isView(data)
      ? new Uint8Array(data.buffer, data.byteOffset, 1)
      : new Uint8Array(data, 0, 1);
    const op = u8[0];
    map.set(op, (map.get(op) || 0) + 1);
  }

  let tickAt = performance.now();
  const netInterval = setInterval(() => {
    const now = performance.now();
    const sec = Math.max(0.1, (now - tickAt) / 1000);
    tickAt = now;

    let best = null;
    for (const [ws, s] of sockets) {
      if (ws.readyState !== 1) continue;
      if (!best || s.inBytes > best.s.inBytes) best = { ws, s };
    }
    const detail = best && {
      host: (() => { try { return new URL(best.ws.url).host; } catch { return best.ws.url || ''; } })(),
      uptime: now - best.s.openedAt,
      inRate: best.s.inCount / sec,
      inBytes: best.s.inBytes / sec,
      outRate: best.s.outCount / sec,
      outBytes: best.s.outBytes / sec,
      gap: Math.max(best.s.maxGap, now - best.s.lastAt),
      protoVer: PROTOCOL.version,
      xorVerified: PROTOCOL.xorVerified,
      inOps: [...parserDiag.inOps],
      outOps: [...parserDiag.outOps],
      parseErr: parserDiag.parseErr,
      parseErrCount: parserDiag.parseErrCount
    };
    for (const s of sockets.values()) {
      s.inCount = s.inBytes = s.outCount = s.outBytes = s.maxGap = 0;
    }
    document.dispatchEvent(new CustomEvent('mope-hud:net', { detail: JSON.stringify(detail) }));
  }, 1000);

  function buildProbeSnapshot(pointerTest) {
    const c = document.getElementById('canvas');
    const canvases = c ? [{ id: 'canvas', width: c.width, height: c.height, contextType: 'webgl2' }] : [];
    const topOps = (m) => [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([op, count]) => ({ op, count }));
    return {
      ts: Date.now(),
      canvases,
      ws: sockets.size > 0 ? { inTopOpcodes: topOps(inOpCounts), outTopOpcodes: topOps(outOpCounts) } : null,
      unknownSubOps: [...loggedUnknownSubOps],
      domControls: ['#playButton', '#deathScreen', '#upgrades button', '#chatInput'].filter((sel) => !!document.querySelector(sel)),
      addedGlobals: [],
      pointerTest
    };
  }

  telemOn(document, 'mope-hud:probe-start', () => {
    document.dispatchEvent(new CustomEvent('mope-hud:probe-data', { detail: JSON.stringify(buildProbeSnapshot()) }));
  });
  telemOn(document, 'mope-hud:probe-now', () => {
    document.dispatchEvent(new CustomEvent('mope-hud:probe-data', { detail: JSON.stringify(buildProbeSnapshot()) }));
  });
  telemOn(document, 'mope-hud:probe-pointer', () => {
    const c = document.getElementById('canvas');
    const pt = c
      ? { ok: true, targetId: c.id, cursor: getComputedStyle(c).cursor }
      : { ok: false, reason: 'холст #canvas не найден' };
    document.dispatchEvent(new CustomEvent('mope-hud:probe-data', { detail: JSON.stringify(buildProbeSnapshot(pt)) }));
  });

  // Живая точка приёма фреймов от единственного WebSocket-перехватчика (переподписка без потери сокета).
  globalThis.__mopeHudPacketSink = {
    onOpen(url) {
      world.connected = true;
      world.serverUrl = url;
      resetWorld();
      tryRegister();
      console.log('[MopeHUD] Connected live socket:', url);
    },
    onClose() {
      if ([...sockets.keys()].some((ws) => ws.readyState === 1)) return;
      world.connected = false;
      resetWorld();
      publishState();
    },
    onMessage(u8) {
      const wasLive = performance.now() - lastLiveWsAt < 500;
      lastLiveWsAt = performance.now();
      if (!wasLive && cdpNetOn) {
        cdpNetOn = false;
        document.dispatchEvent(new CustomEvent('mope-hud:cdp-net', { detail: JSON.stringify({ enable: false }) }));
      }
      world.connected = true;
      inOpCounts.set(u8[0], (inOpCounts.get(u8[0]) || 0) + 1);
      parseOuterPacket(u8);
    },
    onSend(data, first) {
      pushRecentOp(parserDiag.outOps, first);
      if (first === PROTOCOL.op.pingOut) world.pingSentAt = performance.now();
      bumpOp(outOpCounts, data);
    }
  };

  let cdpNetOn = false;
  const cdpNetTimer = setTimeout(() => {
    if (performance.now() - lastLiveWsAt < 500 || cdpNetOn) return;
    cdpNetOn = true;
    document.dispatchEvent(new CustomEvent('mope-hud:cdp-net', { detail: JSON.stringify({ enable: true }) }));
  }, 450);

  telemOn(window, '__mope_hud_teardown', () => {
    clearTimeout(cdpNetTimer);
    try {
      sessionStorage.setItem(HOT_STATE_KEY, JSON.stringify(serializeHotState()));
    } catch { /* ignore */ }
    clearInterval(netInterval);
    clearTimeout(regTimer);
    if (publishTimer) { clearTimeout(publishTimer); publishTimer = 0; }
    for (const [t, type, fn, opts] of telemListeners) {
      try { t.removeEventListener(type, fn, opts); } catch { /* ignore */ }
    }
    telemListeners.length = 0;
  });

  // ----------------------------------------------------------- Перехват Oe.WebSocket из скрытого iframe (один раз на вкладку)
  if (!globalThis.__mopeHudTelemHooked) {
    globalThis.__mopeHudTelemHooked = true;
    const hookedWins = new WeakSet();
    function patchIframeWin(win) {
      if (!win || hookedWins.has(win)) return;
      try {
        const NativeWS = win.WebSocket;
        if (typeof NativeWS !== 'function') return;
        hookedWins.add(win);

        win.WebSocket = class WebSocket extends NativeWS {
          constructor(...args) {
            super(...args);
            const url = String(args[0] || '');
            const stat = { inCount: 0, inBytes: 0, outCount: 0, outBytes: 0, openedAt: performance.now(), lastAt: performance.now(), maxGap: 0 };
            sockets.set(this, stat);

            this.addEventListener('open', () => {
              const now = performance.now();
              stat.openedAt = stat.lastAt = now;
              globalThis.__mopeHudPacketSink?.onOpen(url);
            });

            this.addEventListener('close', () => {
              sockets.delete(this);
              globalThis.__mopeHudPacketSink?.onClose();
            });

            this.addEventListener('message', (e) => {
              const now = performance.now();
              stat.maxGap = Math.max(stat.maxGap, now - stat.lastAt);
              stat.lastAt = now;
              stat.inCount++;
              stat.inBytes += sizeOf(e.data);

              const d = e.data;
              if (d && typeof d.byteLength === 'number' && d.byteLength > 0) {
                const u8 = ArrayBuffer.isView(d)
                  ? new Uint8Array(d.buffer, d.byteOffset, d.byteLength)
                  : new Uint8Array(d);
                globalThis.__mopeHudPacketSink?.onMessage(u8);
              }
            });
          }

          send(data) {
            const stat = sockets.get(this);
            if (stat) {
              stat.outCount++;
              stat.outBytes += sizeOf(data);
            }
            if (data && typeof data.byteLength === 'number' && data.byteLength >= 1) {
              const first = ArrayBuffer.isView(data)
                ? new Uint8Array(data.buffer, data.byteOffset, 1)[0]
                : new Uint8Array(data, 0, 1)[0];
              globalThis.__mopeHudPacketSink?.onSend(data, first);
            }
            super.send(data);
          }
        };
      } catch { /* cross-origin iframe */ }
    }

    const desc = typeof HTMLIFrameElement !== 'undefined' && Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, 'contentWindow');
    if (desc && typeof desc.get === 'function') {
      Object.defineProperty(HTMLIFrameElement.prototype, 'contentWindow', {
        configurable: true,
        enumerable: desc.enumerable,
        get() {
          const win = desc.get.call(this);
          patchIframeWin(win);
          return win;
        }
      });
    }

    if (typeof location !== 'undefined' && (location.hostname === 'localhost' || location.hostname === '127.0.0.1')) {
      patchIframeWin(window);
    }
  }
})();
