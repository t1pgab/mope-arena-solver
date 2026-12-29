// Решатель боя 1v1: универсальный 2-слойный Beam Search (~1.05с) с нулевыми аллокациями в горячем цикле.
// Противник моделируется как максимально сильный универсальный соперник с первого кадра (без онлайн-профиля).
(function (root, factory) {
  const api = factory(typeof module === 'object' && module.exports ? require('./arena-physics.js') : root.MopeArenaPhysics);
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.MopeArenaSolver = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, (Phys) => {
  'use strict';

  const { P1, P2, EX, EY, EVX, EVY, EANG, EOMG, ERAD, EHP, EWATER, EBST, EBCD, ACX, ACY, AR, ASHRINK, P1_IFRAME, P2_IFRAME } = Phys;
  const { angleDiff, normAngle, clamp, reachScale } = Phys;
  const nowMs = () => (typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now());
  const sqrt = Math.sqrt;

  const DEFAULT_WEIGHTS = {
    bite: 9.4,          // цена укуса в единицах здоровья
    care: 1.15,         // во сколько раз свой пропущенный укус дороже чужого
    threat: 5,          // позиция, из которой вот-вот будет укус
    immScale: 0.7,      // сек, насколько заранее готовиться к концу неуязвимости
    worst: 0.48,        // доля худшего ответа соперника (учитывает агрессивные кросс-апы)
    wall: 2.5,          // прижат к огню
    boost: 0.58,        // цена потраченного рывка
    keep: 0.25,         // за продолжение прошлого хода, против дрожания
    turnCommit: 0.9,    // штраф за смену стороны разворота в клинче
    turnLock: 4.2,      // жёсткий гистерезис разворота при угрозе хвосту (>115°..>85°)
    backExpose: 1.6,    // штраф за отворот спиной вблизи или на кросс-апе врага
    rearIdle: 3,        // штраф за вялый доворот, когда враг уже проскочил за спину
    rearFlip: 1.5,      // и за смену стороны этого доворота на полпути
    angleAdv: 0.6,      // симметричное угловое преимущество (ближе к спине врага)
    center: 0.8,        // контроль центра арены (сильнее в малом кольце)
    waterAdv: 0.008     // симметричная ценность запаса воды/лавы
  };
  const NO_REGEN_SPECIES = new Set(['phoenix', 'pterodactyl', 'king_dragon']);
  const NO_REGEN_TIMER_WATER = 65;
  const TAIL_AWAY_COST = 8;
  const IDLE_BOOST_COST = 1.1;

  const PRESETS = {
    aggressive: { ...DEFAULT_WEIGHTS, care: 0.9, worst: 0.3 },
    balanced: DEFAULT_WEIGHTS,
    defensive: { ...DEFAULT_WEIGHTS, care: 1.5, worst: 0.6 }
  };
  const DEFAULT_SOLVER_CFG = {
    holdSec: 0.15,
    hold2Sec: 0.15,
    screenSec: 0.45,
    horizonSec: 1.05,
    stepDt: 0.05,
    screenDt: 0.10,
    tailDt: 0.075,
    beamWidth: 8,
    cpuBudgetMs: 6
  };

  // Числовые коды политик для быстрого горячего цикла без сравнения строк.
  const POL_HOLD = 0;
  const POL_FACE = 1;
  const POL_AWAY = 2;
  const POL_ATTACK = 3;
  const POL_RUSH = 4;
  const POL_WHIP = 5;
  const POL_SNAP_CW = 6;
  const POL_SNAP_CCW = 7;
  const POL_COUNTER = 8;

  const POL_MAP = {
    hold: POL_HOLD,
    face: POL_FACE,
    away: POL_AWAY,
    attack: POL_ATTACK,
    rush: POL_RUSH,
    whip: POL_WHIP,
    snap_cw: POL_SNAP_CW,
    snap_ccw: POL_SNAP_CCW,
    counter: POL_COUNTER
  };

  // Свои ходы: угол курсора относительно направления на соперника, газ, рывок.
  // Для честных 8.6 rad/s при omega = err * 3.2 курсор в SNAP_ACTIONS уходит на ±2.75..2.95 rad от носа (1:1 физика).
  const ROOT_ACTIONS = [];
  for (let i = 0; i < 16; i++) ROOT_ACTIONS.push({ rel: i * Math.PI / 8, throttle: 1, boost: false });
  for (let i = 0; i < 8; i++) ROOT_ACTIONS.push({ rel: i * Math.PI / 4, throttle: 0.45, boost: false });
  for (const i of [0, 1, 11, 2, 10, 3, 9, 6, 4, 8, 5, 7]) ROOT_ACTIONS.push({ rel: i * Math.PI / 6, throttle: 1, boost: true });
  const ROOT_NON_BOOST = [];
  const ROOT_BOOST = [];
  for (const a of ROOT_ACTIONS) {
    a.rel = normAngle(a.rel);
    a.id = `${a.boost ? 'boost' : a.throttle < 0.6 ? 'pivot' : 'move'}_${Math.round(a.rel * 180 / Math.PI)}`;
    if (a.boost) ROOT_BOOST.push(a);
    else ROOT_NON_BOOST.push(a);
  }
  const SNAP_ACTIONS = [
    { rel: 0, relSelf: 2.90, throttle: 0.35, boost: false, rev: false, id: 'snap_turn' },
    { rel: 0, relSelf: 2.75, throttle: 0.70, boost: false, rev: false, id: 'snap_arc' },
    { rel: 0, relSelf: 2.95, throttle: 1.00, boost: false, rev: false, id: 'snap_full' },
    { rel: 0, relSelf: 2.90, throttle: 0.35, boost: false, rev: true, id: 'snap_turn_opp' },
    { rel: 0, relSelf: 2.75, throttle: 0.70, boost: false, rev: true, id: 'snap_arc_opp' },
    { rel: 0, relSelf: 2.95, throttle: 1.00, boost: false, rev: true, id: 'snap_full_opp' },
    { rel: 0, relSelf: 2.95, throttle: 0.18, boost: false, rev: false, id: 'snap_plant' },
    { rel: 0, relSelf: 2.95, throttle: 0.18, boost: false, rev: true, id: 'snap_plant_opp' }
  ];
  const SNAP_PRIMARY_COUNT = 5;
  const MAX_ROOT = ROOT_NON_BOOST.length + SNAP_ACTIONS.length + ROOT_BOOST.length;
  const MAX_BEAM = 12;

  // Почерк живых игроков с записей. Бой с Dauke выкинут, рука Miamore не копируется.
  const HUMAN_N = new Uint16Array([711,1104,915,753,898,657,859,435,233,978,917,310,1387,1508,313,1265,759,136,467,227,12,1508,482,29,3728,637,37,0,0,70,0,0,0,0,10,7,0,0,8,0,4,0,1,85,8,19,3,0,33,48,0,90,59,0,0,93,55,0,60,0,0,16,0,0,5,28,0,3,0,0,0,0,0,6,0,2,7,2,0,2,0,0,931,12,0,16,0,0,158,0,4,73,8,0,8,0,0,0,0,2,16,0,4,45,0,0,0,0]);
  const HUMAN_PN = new Uint16Array([707,1602,36,538,1523,26,275,681,20,661,878,24,837,1911,46,535,1203,9,163,283,0,505,950,7,869,1293,5,0,0,0,0,2,0,0,19,0,0,0,0,0,1,0,0,39,1,0,0,0,1,13,0,0,0,0,0,16,0,0,8,0,0,0,0,0,18,0,0,6,0,0,0,0,0,18,0,0,2,0,0,0,0,0,16,0,0,8,0,0,8,0,0,49,0,0,36,0,0,0,0,0,4,0,0,4,0,0,1,0]);
  const HUMAN_BOOST = new Uint16Array([31,5,28,44,6,28,33,0,7,43,9,20,95,20,10,143,21,10,36,2,0,173,8,0,1016,9,9,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,1,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,4,0,0,2,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0]);
  const HUMAN_MOVE = new Uint16Array([136,145,74,18,8,26,28,4,0,2,18,10,23,13,56,150,207,175,94,96,76,39,8,0,0,0,10,42,64,73,81,139,183,260,113,43,7,0,0,0,0,0,4,4,8,30,121,142,153,146,48,25,37,28,31,2,0,9,24,19,15,36,40,138,142,127,97,87,83,50,5,0,0,0,8,36,69,62,57,76,182,113,62,42,13,4,0,0,0,0,0,2,9,43,75,111,95,120,70,38,88,37,46,20,4,9,46,17,61,44,64,99,69,68,23,41,52,26,4,0,0,0,0,33,12,11,48,47,54,31,47,19,4,0,0,0,0,0,0,0,4,18,20,35,7,35,68,67,66,75,114,59,54,50,78,78,60,78,62,28,37,60,118,139,118,62,4,0,0,0,10,23,78,126,109,32,70,55,22,19,0,1,0,1,0,2,0,3,4,16,52,64,52,43,88,95,94,157,117,108,67,71,89,88,76,134,68,40,25,98,221,320,180,60,14,1,0,5,9,38,146,168,176,46,77,60,50,10,5,0,5,0,0,0,0,4,1,13,29,59,108,84,84,81,79,109,71,72,64,56,70,72,64,91,92,71,13,63,97,102,129,44,4,0,0,0,13,23,95,88,48,39,20,16,21,20,4,4,4,0,0,0,0,4,4,4,21,13,8,16,16,4,18,60,50,46,56,43,45,39,20,11,29,4,7,1,9,12,25,23,5,2,8,53,7,35,13,8,7,11,5,1,0,0,0,0,1,0,0,4,1,0,0,0,0,0,15,22,35,44,124,180,171,201,150,146,162,114,63,48,14,17,8,20,32,39,49,59,37,35,25,11,20,42,46,12,25,18,13,4,2,0,0,0,0,1,0,1,0,0,0,0,0,8,29,57,92,103,259,380,415,398,503,390,359,298,174,137,75,60,11,17,27,62,58,49,34,54,19,33,37,109,57,32,23,14,2,4,6,0,0,0,4,0,2,1,1,0,4,0,5,8,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,11,28,4,0,0,0,0,0,0,0,0,0,0,0,4,22,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,1,0,0,2,0,0,0,0,0,0,0,2,5,0,0,2,0,0,1,0,0,0,0,0,0,0,0,0,1,2,1,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,4,4,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,4,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,1,0,0,0,0,1,0,3,4,0,5,0,0,0,0,0,7,50,5,5,4,0,3,5,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,13,6,0,0,0,0,0,0,0,0,0,0,0,0,0,3,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,24,9,0,0,0,0,0,0,0,0,1,2,1,1,0,42,1,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,5,34,3,1,1,33,11,1,1,0,0,0,0,0,0,2,38,1,0,6,11,0,0,1,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,61,4,0,0,0,0,0,0,0,0,0,0,0,0,0,28,14,36,0,0,0,0,0,0,0,0,0,0,0,0,0,4,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,60,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,16,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,1,0,0,0,0,0,0,0,0,0,0,0,0,0,2,2,0,12,16,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,2,0,0,0,0,0,0,0,0,0,0,0,0,0,0,1,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,1,0,1,0,0,0,3,1,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,2,0,0,0,0,0,0,2,2,0,2,0,0,0,1,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,2,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,2,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,381,551,0,0,0,0,0,0,0,0,0,0,0,0,0,0,4,8,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,12,0,0,0,0,0,0,0,0,0,0,0,0,0,4,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,158,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,4,0,0,0,0,0,0,0,16,32,0,0,0,0,0,0,0,0,0,24,0,0,0,0,4,0,0,0,0,0,0,0,0,0,0,4,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,8,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,2,0,0,0,0,0,0,0,0,0,4,12,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,4,0,0,0,0,0,0,0,0,0,0,32,4,8,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0]);
  const HUMAN_PIVOT = new Uint16Array([130,187,72,31,1,26,65,194,264,362,251,33,0,73,276,343,8,14,0,0,0,0,8,6,89,127,66,19,2,29,62,144,207,334,232,51,0,61,270,368,13,4,0,0,0,0,8,1,63,39,27,24,4,19,50,48,81,150,112,24,0,39,144,131,12,4,0,0,0,0,0,4,28,29,172,101,50,108,136,36,278,155,111,36,23,46,80,148,14,8,2,0,0,0,0,0,73,64,166,103,121,114,137,60,744,322,148,62,15,68,122,430,26,4,0,0,0,0,0,16,105,85,47,56,68,32,55,87,459,289,73,13,12,6,73,278,3,0,0,0,0,0,0,6,13,10,16,30,43,26,15,9,59,27,15,36,23,28,36,57,0,0,0,0,0,0,0,0,17,18,58,109,97,99,58,50,228,195,81,70,82,47,82,166,4,0,3,0,0,0,0,0,30,25,197,172,142,146,101,56,157,291,198,104,134,109,141,159,3,0,0,0,0,1,0,1,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,2,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,1,7,0,0,0,4,7,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,1,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,9,1,0,0,0,4,20,5,0,1,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,1,0,0,0,0,0,4,4,1,1,0,2,1,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,2,0,0,0,0,2,2,10,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,2,0,0,0,0,0,6,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,4,0,8,6,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,2,0,0,0,0,0,4,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,6,4,4,4,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,2,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,16,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,8,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,4,4,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,32,8,0,4,0,0,0,4,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,4,0,0,20,0,0,8,4,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,4,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,4,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,1,0,0,0,0,0,0,0,0,0]);


  function humanStylePrior(act, cursor, dist, rSum, myFace, oppFace, closing, toOpp) {
    const rel = normAngle(angleDiff(cursor, toOpp));
    const d = dist / Math.max(30, rSum);
    const db = d < 1.15 ? 0 : d < 1.7 ? 1 : d < 2.5 ? 2 : 3;
    const fb = myFace < 0.6 ? 0 : myFace < 1.6 ? 1 : 2;
    const ob = oppFace < 0.6 ? 0 : oppFace < 1.6 ? 1 : 2;
    const cb = closing < -15 ? 0 : closing < 30 ? 1 : 2;
    const b = ((db * 3 + fb) * 3 + ob) * 3 + cb;
    if (act.throttle < 0.6 && !act.boost) {
      const n = HUMAN_PN[b];
      if (n < 12) return 0;
      const k = Math.round(rel / (Math.PI / 4)) & 7;
      return 0.95 * (HUMAN_PIVOT[(b << 3) + k] / n - 0.125);
    }
    const n = HUMAN_N[b];
    if (n < 12) return 0;
    const k = Math.round(rel / (Math.PI / 8)) & 15;
    let bonus = 0.95 * (HUMAN_MOVE[(b << 4) + k] / n - 0.0625);
    if (act.boost) bonus += 0.25 * (HUMAN_BOOST[b] / n - 0.08);
    return bonus;
  }


  const FOE_IDS_AGGRO = new Uint8Array([POL_WHIP, POL_ATTACK, POL_RUSH, POL_HOLD]);
  const FOE_PROB_AGGRO = new Float64Array([0.35, 0.25, 0.25, 0.15]);
  const FOE_IDS_GOD = new Uint8Array([POL_WHIP, POL_COUNTER, POL_RUSH, POL_ATTACK]);
  const FOE_PROB_GOD = new Float64Array([0.40, 0.30, 0.18, 0.12]);
  const foeBelief = new Float64Array([0.40, 0.30, 0.18, 0.12]);
  let foeMemId = '';
  let foeMem = null;
  const FOE_IDS = new Uint8Array(4);
  const FOE_PROB = new Float64Array(4);
  FOE_IDS.set(FOE_IDS_AGGRO);
  FOE_PROB.set(FOE_PROB_AGGRO);
  const FOE_COUNT = 4;
  const FOLLOW_SCREEN_A = new Uint8Array([POL_ATTACK, POL_AWAY]);
  const FOLLOW_SCREEN_G = new Uint8Array([POL_FACE, POL_AWAY]);
  const FOLLOW_BEAM = new Uint8Array([POL_ATTACK, POL_FACE, POL_AWAY, POL_WHIP, POL_SNAP_CW, POL_SNAP_CCW]);
  const FOLLOW_BEAM_GOD = new Uint8Array([POL_ATTACK, POL_FACE, POL_AWAY, POL_WHIP, POL_COUNTER, POL_SNAP_CW, POL_SNAP_CCW]);
  const LEARNED_W = [0.00068, -0.01121, 0.12357, 0.19016, 0.53622, -0.53324, 0.45635, 0.00012];

  // Предвыделенные буферы для нулевых аллокаций в горячем цикле.
  const root0 = Phys.createState();
  const save = Phys.createState();
  const buf = Phys.createState();
  const candScore = new Float64Array(MAX_ROOT);
  const candPrior = new Float64Array(MAX_ROOT);
  const candCursor = new Float64Array(MAX_ROOT);
  const candThr = new Float64Array(MAX_ROOT);
  const candBoost = new Uint8Array(MAX_ROOT);
  const candValid = new Uint8Array(MAX_ROOT);
  const candTurnDir = new Int8Array(MAX_ROOT);
  const candAct = new Array(MAX_ROOT);
  const beamIdx = new Int16Array(MAX_BEAM);
  const beamUsed = new Uint8Array(MAX_ROOT);

  const aMe = { cursorAngle: 0, throttle: 1, boost: false };
  const aFoe = { cursorAngle: 0, throttle: 1, boost: false };
  const holdBuf = { angle: 0, throttle: 0.8 };
  const physBuf = { ...Phys.DEFAULT_PHYSICS };
  const cfgBuf = { ...DEFAULT_SOLVER_CFG };
  const wBuf = { ...DEFAULT_WEIGHTS };
  const PHYS_KEYS = Object.keys(Phys.DEFAULT_PHYSICS);
  const W_KEYS = Object.keys(DEFAULT_WEIGHTS);
  const CFG_KEYS = Object.keys(DEFAULT_SOLVER_CFG);

  function loadPhys(override) {
    if (!override) {
      for (let i = 0; i < PHYS_KEYS.length; i++) physBuf[PHYS_KEYS[i]] = Phys.DEFAULT_PHYSICS[PHYS_KEYS[i]];
      return physBuf;
    }
    const src = override.physics && typeof override.physics === 'object' ? override.physics : override;
    for (let i = 0; i < PHYS_KEYS.length; i++) {
      const k = PHYS_KEYS[i];
      const v = src[k];
      physBuf[k] = typeof v === 'number' && Number.isFinite(v) ? v : Phys.DEFAULT_PHYSICS[k];
    }
    return physBuf;
  }
  function loadCfg(override) {
    if (!override) {
      for (let i = 0; i < CFG_KEYS.length; i++) cfgBuf[CFG_KEYS[i]] = DEFAULT_SOLVER_CFG[CFG_KEYS[i]];
      return cfgBuf;
    }
    for (let i = 0; i < CFG_KEYS.length; i++) {
      const k = CFG_KEYS[i];
      const v = override[k];
      cfgBuf[k] = typeof v === 'number' && Number.isFinite(v) ? v : DEFAULT_SOLVER_CFG[k];
    }
    return cfgBuf;
  }
  function loadWeights(override, style) {
    const base = style ? (PRESETS[style] || DEFAULT_WEIGHTS) : DEFAULT_WEIGHTS;
    if (!override) {
      for (let i = 0; i < W_KEYS.length; i++) wBuf[W_KEYS[i]] = base[W_KEYS[i]];
      return wBuf;
    }
    for (let i = 0; i < W_KEYS.length; i++) {
      const k = W_KEYS[i];
      const v = override[k];
      wBuf[k] = typeof v === 'number' && Number.isFinite(v) ? v : base[k];
    }
    return wBuf;
  }
  function isNoRegenSpecies(sp) {
    if (!sp) return false;
    return NO_REGEN_SPECIES.has(sp) || NO_REGEN_SPECIES.has(String(sp).toLowerCase());
  }

  function policyFast(code, s, a, b, out, hold) {
    out.boost = false;
    if (code === POL_HOLD) {
      out.cursorAngle = hold.angle;
      out.throttle = hold.throttle;
      return;
    }
    if (code === POL_SNAP_CW || code === POL_SNAP_CCW) {
      out.cursorAngle = normAngle(s[a + EANG] + (code === POL_SNAP_CW ? 2.95 : -2.95));
      out.throttle = 0.65;
      return;
    }
    const dx = s[b + EX] - s[a + EX];
    const dy = s[b + EY] - s[a + EY];
    const to = Math.atan2(dy, dx);
    if (code === POL_FACE) {
      const e = angleDiff(to, s[a + EANG]);
      out.cursorAngle = s[a + EANG] + clamp(e * 2.6, -2.95, 2.95);
      out.throttle = Math.abs(e) > 0.7 ? 0.42 : 0.6;
      return;
    }
    if (code === POL_AWAY) {
      const wx = s[ACX] - s[a + EX];
      const wy = s[ACY] - s[a + EY];
      const wd = sqrt(wx * wx + wy * wy);
      const safeR = Math.max(12, s[AR] - s[a + ERAD]);
      const edge = clamp(wd / safeR, 0, 1);
      const d = sqrt(dx * dx + dy * dy) || 1;
      const pull = safeR < 75 ? 2.6 : 1.6;
      const k = edge * edge * pull / (wd || 1);
      out.cursorAngle = Math.atan2(-dy / d + wy * k, -dx / d + wx * k);
      out.throttle = 1;
      return;
    }
    const rear = Math.abs(angleDiff(to, s[b + EANG]));
    const mouth = Math.abs(angleDiff(to, s[a + EANG]));
    const dist = sqrt(dx * dx + dy * dy);
    const sc = reachScale(s[a + ERAD], s[b + ERAD]);
    if (code === POL_WHIP) {
      const leadT = 0.12;
      const bAng = s[b + EANG] + clamp(s[b + EOMG], -8.6, 8.6) * leadT;
      const back = 18 * sc;
      const tx = s[b + EX] + s[b + EVX] * leadT - Math.cos(bAng) * back;
      const ty = s[b + EY] + s[b + EVY] * leadT - Math.sin(bAng) * back;
      const toTail = Math.atan2(ty - s[a + EY], tx - s[a + EX]);
      const e = angleDiff(toTail, s[a + EANG]);
      out.cursorAngle = Math.abs(e) > 0.25 ? normAngle(s[a + EANG] + clamp(e * 2.8, -2.95, 2.95)) : toTail;
      out.throttle = rear < 1.1 ? 1 : (Math.abs(e) > 1.0 ? 0.50 : 0.9);
      if (s[b === P1 ? P1_IFRAME : P2_IFRAME] > 0.25 && rear < 1.1 && dist < 34 * sc) out.throttle = 0.28;
      out.boost = s[a + EBCD] <= 1e-6 && s[a + EWATER] > 6 && dist > 16 * sc && dist < 80 * sc && (rear < 1.2 || Math.abs(e) < 0.8);
      return;
    }
    if (code === POL_COUNTER) {
      const aImm = s[a === P1 ? P1_IFRAME : P2_IFRAME];
      const bImm = s[b === P1 ? P1_IFRAME : P2_IFRAME];
      const myBack = Math.abs(angleDiff(to, s[a + EANG]));
      // Защита спины в клинче: мгновенный снэп на 8.6 rad/s.
      if (aImm <= 0.25 && dist < 54 * sc && myBack > 1.65) {
        const eF = angleDiff(to, s[a + EANG]);
        out.cursorAngle = normAngle(s[a + EANG] + (eF >= 0 ? 2.95 : -2.95));
        out.throttle = 0.45;
        return;
      }
      // Контратака только по открытому окну.
      if (bImm <= 0.25 && rear < 1.05 && dist < 68 * sc) {
        const back = 18 * sc;
        const toTail = Math.atan2(dy - Math.sin(s[b + EANG]) * back, dx - Math.cos(s[b + EANG]) * back);
        const eT = angleDiff(toTail, s[a + EANG]);
        out.cursorAngle = Math.abs(eT) > 0.25 ? normAngle(s[a + EANG] + clamp(eT * 2.8, -2.95, 2.95)) : toTail;
        out.throttle = 0.95;
        out.boost = s[a + EBCD] <= 1e-6 && s[a + EWATER] > 8 && dist > 16 * sc && dist < 66 * sc && Math.abs(eT) < 0.75;
        return;
      }
      // Иначе держит центр и смотрит на врага с малым газом (пассивный топ).
      const wx = s[ACX] - s[a + EX];
      const wy = s[ACY] - s[a + EY];
      const wd = sqrt(wx * wx + wy * wy);
      const safeR = Math.max(12, s[AR] - s[a + ERAD]);
      const eF = angleDiff(to, s[a + EANG]);
      if (wd > safeR * 0.65 && dist > 45 * sc) {
        out.cursorAngle = Math.atan2(wy, wx);
        out.throttle = 0.65;
      } else {
        out.cursorAngle = normAngle(s[a + EANG] + clamp(eF * 2.4, -2.7, 2.7));
        out.throttle = 0.32;
      }
      return;
    }
    if (rear < 0.8) {
      const e = angleDiff(to, s[a + EANG]);
      out.cursorAngle = mouth > 0.9 ? s[a + EANG] + clamp(e * 2.6, -2.95, 2.95) : to;
      out.throttle = 1;
    } else {
      const back = 17 * sc;
      const toTail = Math.atan2(dy - Math.sin(s[b + EANG]) * back, dx - Math.cos(s[b + EANG]) * back);
      const e = angleDiff(toTail, s[a + EANG]);
      out.cursorAngle = code === POL_RUSH && Math.abs(e) > 0.8 ? normAngle(s[a + EANG] + clamp(e * 2.6, -2.95, 2.95)) : toTail;
      out.throttle = 1;
    }
    out.boost = code === POL_RUSH && s[a + EBCD] <= 1e-6 && s[a + EWATER] > 6 && dist > 16 * sc && dist < 75 * sc;
  }

  function policy(kind, s, a, b, out, hold) {
    const code = POL_MAP[kind];
    policyFast(code !== undefined ? code : POL_ATTACK, s, a, b, out, hold);
  }

  function threat(s, a, b, immLeft, w, reachExtra) {
    const dx = s[b + EX] - s[a + EX];
    const dy = s[b + EY] - s[a + EY];
    const to = Math.atan2(dy, dx);
    const sc = reachScale(s[a + ERAD], s[b + ERAD]);
    const back = Math.max(0, Math.abs(angleDiff(to, s[b + EANG])) - 0.5);
    const mouth = Math.max(0, Math.abs(angleDiff(to, s[a + EANG])) - 0.7);
    const extra = reachExtra > 0 ? reachExtra * 0.55 : 0;
    const dist = Math.max(0, sqrt(dx * dx + dy * dy) / sc - (24 + extra));
    return Math.exp(-back * 1.1 - mouth * 0.7 - dist / 32 - immLeft / w.immScale);
  }

  function wallCost(s, off, w) {
    const rad = s[off + ERAD];
    const dx = s[off + EX] - s[ACX];
    const dy = s[off + EY] - s[ACY];
    const d = sqrt(dx * dx + dy * dy);
    const safeR = Math.max(12, s[AR] - rad);
    const frac = d / safeR;
    const small = safeR < 75;
    // По замерам живых логов огонь у внешнего края жжёт слабо (<0.31 dps), а жёсткий урон начинается около dc >= r.
    const deepOver = d - (s[AR] - 4);
    if (deepOver >= 0) {
      return w.wall * (small ? 1.6 : 2.0) * (1 + deepOver / Math.max(10, rad * 0.35));
    }
    if (d + rad >= s[AR] - 2) {
      const u = clamp((d + rad - (s[AR] - 2)) / Math.max(10, rad), 0, 1);
      return w.wall * (small ? 0.35 + 0.9 * u * u : 0.9 * (1 + u));
    }
    const start = small ? 0.82 : 0.78;
    if (frac <= start) return 0;
    const u = (frac - start) / (1 - start);
    return w.wall * (small ? 0.30 : 0.75) * u * u;
  }

  function evalValue(s, w, oppReachExtra, rageFlag) {
    const sc = reachScale(s[P1 + ERAD], s[P2 + ERAD]);
    const t12 = threat(s, P1, P2, s[P2_IFRAME], w, 0);
    const t21 = threat(s, P2, P1, s[P1_IFRAME], w, oppReachExtra || 0);
    const w1 = wallCost(s, P1, w);
    const w2 = wallCost(s, P2, w);
    const dx = s[P2 + EX] - s[P1 + EX];
    const dy = s[P2 + EY] - s[P1 + EY];
    const d = sqrt(dx * dx + dy * dy);
    const toP2 = Math.atan2(dy, dx);
    const toP1 = toP2 > 0 ? toP2 - Math.PI : toP2 + Math.PI;
    const close = clamp((95 * sc - d) / (60 * sc), 0, 1);
    const angAdv = close * (Math.abs(angleDiff(toP2, s[P2 + EANG])) - Math.abs(angleDiff(toP1, s[P1 + EANG]))) * 0.35;
    const safeR1 = Math.max(12, s[AR] - s[P1 + ERAD]);
    const safeR2 = Math.max(12, s[AR] - s[P2 + ERAD]);
    const d1x = s[P1 + EX] - s[ACX]; const d1y = s[P1 + EY] - s[ACY];
    const d2x = s[P2 + EX] - s[ACX]; const d2y = s[P2 + EY] - s[ACY];
    const dc1 = sqrt(d1x * d1x + d1y * d1y) / safeR1;
    const dc2 = sqrt(d2x * d2x + d2y * d2y) / safeR2;
    const ctrAdv = (dc2 - dc1) * (safeR1 < 75 ? w.center : w.center * 0.25);
    const watAdv = (s[P1 + EWATER] - s[P2 + EWATER]) * w.waterAdv;
    const rimCamp = s[AR] < 120 && dc2 > 0.75 && d > 18 * sc && s[P2_IFRAME] < 0.4 ? -0.02 * (d - 18 * sc) : 0;
    let extra = 0;
    if (rageFlag) {
      if (s[AR] < 110 && dc2 > 0.8) {
        const ox = s[P2 + EX] - s[ACX];
        const oy = s[P2 + EY] - s[ACY];
        const mx = s[P1 + EX] - s[ACX];
        const my = s[P1 + EY] - s[ACY];
        const ol = ox * ox + oy * oy || 1;
        const t = clamp((mx * ox + my * oy) / ol, 0, 1);
        const off = sqrt((mx - ox * t) * (mx - ox * t) + (my - oy * t) * (my - oy * t));
        extra += (1 - clamp(off / 40, 0, 1)) * (1 - t) * 1.6;
      }
      const f0 = 1;
      const f1 = clamp(d / 180, 0, 1);
      const f2 = clamp(angAdv, -1, 1);
      const f3 = clamp(dc2 - dc1, -1, 1);
      const f4 = clamp(dc1, 0, 1);
      const f5 = clamp(dc2, 0, 1);
      const f6 = clamp((s[P1 + EWATER] - s[P2 + EWATER]) / 100, -1, 1);
      const f7 = safeR1 < 75 ? 1 : 0;
      extra += 0.8 * (
        LEARNED_W[0] * f0 + LEARNED_W[1] * f1 + LEARNED_W[2] * f2 + LEARNED_W[3] * f3
        + LEARNED_W[4] * f4 + LEARNED_W[5] * f5 + LEARNED_W[6] * f6 + LEARNED_W[7] * f7
      );
    }
    return w.threat * (t12 - w.care * t21) + w2 * 0.45 - w1 + w.angleAdv * angAdv + ctrAdv + watAdv + rimCamp + extra;
  }

  function boostHitsWall(s, cursor, phys) {
    const rad = s[P1 + ERAD];
    const dur = Math.min(0.35, phys.boostDurationSec || 0.16);
    const dist = phys.baseSpeed * phys.boostMul * dur + phys.baseSpeed * (0.35 - dur);
    const r35 = Math.max(50, s[AR] - s[ASHRINK] * 0.35);
    const nx = s[P1 + EX] + Math.cos(cursor) * dist - s[ACX];
    const ny = s[P1 + EY] + Math.sin(cursor) * dist - s[ACY];
    const next = sqrt(nx * nx + ny * ny);
    const allowRim = s[AR] < 120 ? 18 : -4;
    if (next + rad <= r35 + allowRim) return false;
    const cx = s[P1 + EX] - s[ACX];
    const cy = s[P1 + EY] - s[ACY];
    const cur = sqrt(cx * cx + cy * cy);
    if (cur + rad <= s[AR] || next > cur - 12) return true;
    const toCenter = Math.atan2(-cy, -cx);
    return Math.abs(angleDiff(cursor, toCenter)) > Math.PI / 4;
  }

  function boostCost(water, myHp, phys, w, noRegen, urgent) {
    if (!noRegen) return w.boost * (water < 25 ? 2.5 : 1);
    // В овертайме или при отставании по HP снимаем жёсткую блокировку экономии воды.
    if (urgent) return w.boost * (water < 16 ? 5.0 : water < 30 ? 1.8 : 1.0);
    // Жёсткая экономия — только water <= 40 (< 25 выживание); на 50..95 атакующие бусты не передушены.
    if (water < 25) return w.boost * (myHp <= phys.biteDamage + 2 ? 4.5 : 9.0);
    if (water <= 40) return w.boost * 3.8;
    if (water < 65) return w.boost * 2.4;
    return w.boost * (water < 75 ? 1.1 : 1.0);
  }

  // Без замыканий (0 аллокаций): отбор top-K разнообразных ходов.
  function pickBestSlot(totalActions, mode, toCenter) {
    let bi = -1;
    let bs = -Infinity;
    for (let i = 0; i < totalActions; i++) {
      if (!candValid[i] || beamUsed[i]) continue;
      if (mode === 1 && candBoost[i] !== 0) continue;
      if (mode === 2 && (candBoost[i] !== 0 || candTurnDir[i] <= 0)) continue;
      if (mode === 3 && (candBoost[i] !== 0 || candTurnDir[i] >= 0)) continue;
      if (mode === 4 && candBoost[i] !== 1) continue;
      if (mode === 5 && (candBoost[i] !== 1 || Math.abs(angleDiff(candCursor[i], toCenter)) > 1.05)) continue;
      if (mode === 6 && (candBoost[i] !== 0 || candThr[i] >= 0.6)) continue;
      if (candScore[i] > bs) { bs = candScore[i]; bi = i; }
    }
    return bi;
  }

  function pickBeam(totalActions, burning, toCenter, beamLimit) {
    beamUsed.fill(0);
    let k = 0;
    const add = (mode) => {
      if (k >= beamLimit) return;
      const bi = pickBestSlot(totalActions, mode, toCenter);
      if (bi >= 0) { beamUsed[bi] = 1; beamIdx[k++] = bi; }
    };
    add(1); // лучший без буста (всегда слот 0)
    add(2); // лучший CW
    add(3); // лучший CCW
    add(4); // лучший буст
    if (burning) add(5); // рывок внутрь, если уже в огне
    add(6); // лучший медленный поворот / ожидание конца щита
    while (k < beamLimit) {
      const prevK = k;
      add(0);
      if (k === prevK) break;
    }
    return k;
  }

  function noteFoe(id, s0, now) {
    const nowId = String(id || '');
    if (nowId !== foeMemId) {
      foeMemId = nowId;
      foeBelief.set(FOE_PROB_GOD);
      foeMem = null;
    }
    const tNow = Number.isFinite(now) ? now : 0;
    if (foeMem && tNow > foeMem.t) {
      const dt = Math.max(0.016, Math.min(0.25, (tNow - foeMem.t) / 1000));
      const moved = Math.hypot(s0[P2 + EX] - foeMem.x, s0[P2 + EY] - foeMem.y) / dt;
      const dAng = Math.abs(angleDiff(s0[P2 + EANG], foeMem.ang)) / dt;
      const prevD = Math.hypot(foeMem.x - foeMem.mx, foeMem.y - foeMem.my);
      const curD = Math.hypot(s0[P2 + EX] - s0[P1 + EX], s0[P2 + EY] - s0[P1 + EY]);
      const closing = (prevD - curD) / dt;
      const sc = [
        dAng > 2.2 ? 1 : 0.15,
        dAng > 1.2 && closing < 40 ? 1 : 0.15,
        closing > 50 || moved > 70 ? 1 : 0.15,
        dAng < 1.5 && closing > 0 ? 1 : 0.15
      ];
      let sum = 0;
      for (let i = 0; i < 4; i++) {
        foeBelief[i] = Math.max(0.1, foeBelief[i] * 0.86 + sc[i] * 0.14);
        sum += foeBelief[i];
      }
      for (let i = 0; i < 4; i++) foeBelief[i] /= sum;
    }
    foeMem = { x: s0[P2 + EX], y: s0[P2 + EY], ang: s0[P2 + EANG], mx: s0[P1 + EX], my: s0[P1 + EY], t: tNow };
  }

  function solve(input, options) {
    const t0 = nowMs();
    const opts = options || null;
    const phys = loadPhys(opts ? opts.physics : null);
    const cfg = loadCfg(opts ? opts.solver : null);
    const w = loadWeights(opts ? opts.weights : null, opts ? opts.style : '');
    const rage = Boolean(opts && opts.power === 'rage');
    if (rage) {
      w.care = 1.85;
      w.worst = 0.72;
      w.keep = 0.04;
      cfg.cpuBudgetMs = Math.max(cfg.cpuBudgetMs || 0, 16);
      cfg.beamWidth = 12;
    }
    if (Phys.getBiteMaxDist) {
      phys.biteMaxP1 = Phys.getBiteMaxDist(opts && opts.species, phys);
      phys.biteMaxP2 = Phys.getBiteMaxDist(opts && opts.oppSpecies, phys);
    }
    if (input instanceof Float64Array) root0.set(input);
    else Phys.packState(input.p1, input.p2, input.arena, phys, root0);
    const s0 = root0;

    const dx0 = s0[P2 + EX] - s0[P1 + EX];
    const dy0 = s0[P2 + EY] - s0[P1 + EY];
    const toOpp = Math.atan2(dy0, dx0);
    const myAng = s0[P1 + EANG];
    const errToOpp = angleDiff(toOpp, myAng);
    const shortSign = errToOpp >= 0 ? 1 : -1;
    const dist0 = sqrt(dx0 * dx0 + dy0 * dy0);
    const sc0 = reachScale(s0[P1 + ERAD], s0[P2 + ERAD]);
    holdBuf.angle = opts && Number.isFinite(opts.foeCursor) ? opts.foeCursor : s0[P2 + EANG];
    holdBuf.throttle = opts && Number.isFinite(opts.foeThrottle) ? opts.foeThrottle : 0.8;

    const myWater = s0[P1 + EWATER];
    const myHp = s0[P1 + EHP];
    const oppHp = s0[P2 + EHP];
    const myImm0 = s0[P1_IFRAME];
    const oppImm0 = s0[P2_IFRAME];
    const noRegen = Boolean(opts && (opts.noRegen || isNoRegenSpecies(opts.species)));
    const minBoostWater = myHp <= phys.biteDamage + 2 ? 4 : 6;
    const canBoost = (!opts || opts.canBoost !== false) && s0[P1 + EBCD] <= 0.02 && myWater > minBoostWater;
    if (canBoost) s0[P1 + EBCD] = 0;
    const smallRingEarly = Math.max(12, s0[AR] - s0[P1 + ERAD]) < 75;
    const urgentBoost = Boolean((opts && opts.overtime) || (smallRingEarly && myHp < oppHp - 15));
    const oppReachExtra = (opts && opts.oppSpecies && typeof Phys.getBiteMaxDist === 'function')
      ? Math.max(0, Phys.getBiteMaxDist(opts.oppSpecies, phys) - phys.biteMaxDist)
      : 0;
    const oppProf = opts && opts.oppProfile ? opts.oppProfile : null;
    const passiveScore = oppProf && Number.isFinite(oppProf.passive) ? clamp(oppProf.passive, 0, 1) : 0;
    const isPassiveOpp = passiveScore >= 0.55;
    // Всегда держим полный набор угроз (вкл. POL_RUSH), чтобы не пропускать внезапный контр-буст пассивного топа.
    if (rage) noteFoe(opts && opts.oppId, s0, opts && opts.nowMs);
    FOE_IDS.set(rage ? FOE_IDS_GOD : FOE_IDS_AGGRO);
    FOE_PROB.set(rage ? foeBelief : FOE_PROB_AGGRO);
    let bPen = boostCost(myWater, myHp, phys, w, noRegen, urgentBoost);

    const prevAngle = opts && Number.isFinite(opts.prevAngle) ? opts.prevAngle : NaN;
    const prevTurnSign = opts && Number.isFinite(opts.prevTurnSign) && opts.prevTurnSign !== 0
      ? Math.sign(opts.prevTurnSign)
      : (Number.isFinite(prevAngle) && Math.abs(angleDiff(prevAngle, myAng)) > 0.3 ? Math.sign(angleDiff(prevAngle, myAng)) : 0);
    const prevTurnLock = opts && Number.isFinite(opts.prevTurnLock) && opts.prevTurnLock !== 0 ? Math.sign(opts.prevTurnLock) : 0;

    const rad0 = s0[P1 + ERAD];
    const cx0 = s0[ACX] - s0[P1 + EX];
    const cy0 = s0[ACY] - s0[P1 + EY];
    const dc0 = sqrt(cx0 * cx0 + cy0 * cy0);
    const safeR0 = Math.max(12, s0[AR] - rad0);
    const smallRing = safeR0 < 75;
    const burning = dc0 + rad0 >= s0[AR] - 2;
    const toCenter = Math.atan2(cy0, cx0);
    const postBite = oppImm0 > 1.85 && myImm0 <= 0.25;
    const absErr0 = Math.abs(errToOpp);
    const rearThreat = dist0 < 55 * sc0 && absErr0 > 1.92;

    let turnLockSign = 0;
    if (dist0 >= 10 && dist0 < 55 * sc0 && myImm0 <= 0.25) {
      const candLock = prevTurnLock || (absErr0 > 2.007 ? (prevTurnSign || shortSign) : 0);
      if (candLock !== 0 && absErr0 >= (rage ? 1.25 : (prevTurnLock ? 1.484 : 2.007))) {
        const arcCur = candLock > 0
          ? (errToOpp >= 0 ? errToOpp : errToOpp + Math.PI * 2)
          : (errToOpp <= 0 ? -errToOpp : Math.PI * 2 - errToOpp);
        const arcOpp = Math.PI * 2 - arcCur;
        if (arcCur - arcOpp < 0.524) turnLockSign = candLock;
      }
    }
    const steerSign = turnLockSign || (prevTurnSign !== 0 && dist0 < (smallRing ? 80 : 58) * sc0 && absErr0 >= 1.92 && !postBite ? prevTurnSign : shortSign);
    const commitActive = turnLockSign !== 0 || (prevTurnSign !== 0 && dist0 < (smallRing ? 80 : 58) * sc0 && absErr0 >= 1.92);

    const oppSpeed0 = sqrt(s0[P2 + EVX] * s0[P2 + EVX] + s0[P2 + EVY] * s0[P2 + EVY]);
    const turtleOpp = oppSpeed0 < 36 && dist0 < 78 * sc0;
    const oppBoostCross = (s0[P2 + EBST] > 0 || oppSpeed0 > phys.baseSpeed * 1.3) && oppImm0 <= 2.5 && myImm0 <= 2.5;
    const foeClosing = myImm0 <= 0.25 && (dist0 < (smallRing ? 65 : 60) * sc0 || oppBoostCross) && (absErr0 > 0.9 || oppBoostCross);
    const aheadX = dx0 + (s0[P2 + EVX] - s0[P1 + EVX]) * 0.12;
    const aheadY = dy0 + (s0[P2 + EVY] - s0[P1 + EVY]) * 0.12;
    const passing = dist0 < 16 * sc0 && Math.abs(angleDiff(Math.atan2(aheadY, aheadX), myAng)) > 1.57;
    const rearCross = dist0 < 75 * sc0 && (absErr0 > 1.57 || passing);
    const rearW = w.rearIdle * (myImm0 <= 0.25 ? 1 : 0.5);
    const backBoostRisk = myImm0 <= 0.25 && oppImm0 <= 2.5 && dist0 < 75 * sc0;
    const tailOpen = dist0 < 55 * sc0 && absErr0 > 1.92;
    const centerK = myImm0 <= 0.25 && dist0 < 55 * sc0 && Math.abs(angleDiff(toCenter, toOpp)) > 1.92 ? 0.5 : 1;
    // Макро-слой темпа: отвязываем бота от «магнита» на чужом щите и против пассивных топов (без вреда клинчу).
    const nowTickMs = opts && Number.isFinite(opts.nowMs) ? opts.nowMs : 0;
    let macroPhase = 'ENGAGE';
    if (!smallRing && myImm0 <= 0.25 && !rearThreat && turnLockSign === 0 && !(opts && opts.overtime)) {
      if (oppImm0 > 1.20 && dist0 > 44 * sc0 && absErr0 < 1.25) {
        macroPhase = 'CENTER_RESET';
      } else if (isPassiveOpp && dist0 >= 58 * sc0 && oppImm0 <= 0.25 && !oppBoostCross) {
        const cycle = Math.floor(nowTickMs / 550) % 4;
        macroPhase = cycle === 3 ? 'BAIT_PROBE' : 'SPACING_HOLD';
      }
    }
    // Чистая адаптация через веса функции оценки (Beam Search сам строит безопасную траекторию):
    // - в CENTER_RESET мягко усиливаем ценность центра арены (разрыв «магнита» в чужой щит);
    // - против пассивного топа повышаем дисциплину (care/worst/center/boost), не жертвуя защитой.
    if (macroPhase === 'CENTER_RESET') {
      w.center = w.center * 1.65;
    } else if (macroPhase === 'BAIT_PROBE') {
      w.care *= 0.72;
      w.center *= 0.55;
    } else if (macroPhase === 'SPACING_HOLD') {
      w.center *= 1.4;
      w.care *= 1.12;
    } else if (isPassiveOpp) {
      const kPass = clamp((passiveScore - 0.50) / 0.35, 0, 1);
      w.care += 0.28 * kPass;
      w.worst = Math.min(0.62, w.worst + 0.08 * kPass);
      w.center += 0.35 * kPass;
      w.boost += 0.16 * kPass;
      bPen = boostCost(myWater, myHp, phys, w, noRegen, urgentBoost);
    }

    const useSnap = absErr0 > (postBite ? 0.30 : rearThreat ? 0.25 : smallRing ? 0.35 : 0.45) || turnLockSign !== 0;
    const snapAll = rage ? SNAP_ACTIONS.length : SNAP_ACTIONS.length - 2;
    const snapCount = useSnap ? (turnLockSign !== 0 ? (rage ? SNAP_PRIMARY_COUNT : 3) : snapAll) : 0;
    const nbCount = ROOT_NON_BOOST.length + snapCount;
    const totalActions = nbCount + (canBoost ? ROOT_BOOST.length : 0);

    const giveW = w.bite * (oppHp <= phys.biteDamage + 1 ? 2.5 : 1);
    const takeW = w.bite * w.care * (myHp <= phys.biteDamage + 1 ? 2.5 : 1);
    const dt = cfg.stepDt;
    const screenDt = cfg.screenDt;
    const tailDt = cfg.tailDt;
    const hold1Steps = Math.max(1, Math.round(cfg.holdSec / dt));
    const screenTailSteps = Math.max(1, Math.round((cfg.screenSec - cfg.holdSec) / screenDt));
    const hold2Steps = Math.max(1, Math.round(cfg.hold2Sec / dt));
    const tail2Steps = Math.max(1, Math.round((cfg.horizonSec - cfg.holdSec - cfg.hold2Sec) / tailDt));
    const screenFollows = oppImm0 > 0.35 ? FOLLOW_SCREEN_G : FOLLOW_SCREEN_A;
    const deadline = t0 + cfg.cpuBudgetMs;

    let firstBoost = 0;
    if (canBoost && dc0 > safeR0) {
      let gap = Infinity;
      for (let i = 0; i < ROOT_BOOST.length; i++) {
        const g = Math.abs(angleDiff(normAngle(toOpp + ROOT_BOOST[i].rel), toCenter));
        if (g < gap) { gap = g; firstBoost = i; }
      }
    }

    // --- Слой 1: быстрый отсев корневых ходов (0..0.45с) ---
    let noBoostBiteP1 = 0;
    let noBoostTakeP1 = 0;
    let bestNbScore1 = -Infinity;
    let rollouts = 0;
    const snapSign = postBite && !turnLockSign ? shortSign : steerSign;
    const oppFace0 = Math.abs(angleDiff(normAngle(toOpp + Math.PI), s0[P2 + EANG]));
    const closing0 = dist0 > 1 ? (s0[P1 + EVX] * dx0 + s0[P1 + EVY] * dy0) / dist0 : 0;
    // Угол атаки: тяга смотрит не в центр, а к хвосту, но не дальше дуги морды (±0.85 при дуге 1.0).
    // Иначе в клинче курсор на центре протаскивает своё тело ему в пасть.
    const myBiteMax = Phys.getBiteMaxDist ? Phys.getBiteMaxDist(opts && opts.species, phys) : phys.biteMaxDist;
    const oppBiteMax = Phys.getBiteMaxDist ? Phys.getBiteMaxDist(opts && opts.oppSpecies, phys) : phys.biteMaxDist;
    const biteMax = Math.max(myBiteMax, oppBiteMax);
    const clinch = dist0 < biteMax * 1.15 && myImm0 <= 0.35 && oppImm0 <= 0.35;
    const leadA = s0[P2 + EANG] + clamp(s0[P2 + EOMG], -8.6, 8.6) * 0.1;
    const backA = Math.max(16, s0[P2 + ERAD] * 0.5);
    const toTail = Math.atan2(
      s0[P2 + EY] + s0[P2 + EVY] * 0.1 - Math.sin(leadA) * backA - s0[P1 + EY],
      s0[P2 + EX] + s0[P2 + EVX] * 0.1 - Math.cos(leadA) * backA - s0[P1 + EX]
    );
    const attackAim = normAngle(toOpp + clamp(angleDiff(toTail, toOpp), -0.85, 0.85));
    const oppRear = Math.abs(angleDiff(toOpp, s0[P2 + EANG]));
    const onBite = clinch && oppRear < phys.biteArcRad && absErr0 < phys.mouthArcRad;

    for (let i = 0; i < totalActions; i++) {
      const b = i - nbCount;
      const act = i < ROOT_NON_BOOST.length
        ? ROOT_NON_BOOST[i]
        : (b < 0 ? SNAP_ACTIONS[i - ROOT_NON_BOOST.length] : ROOT_BOOST[b === 0 ? firstBoost : b <= firstBoost ? b - 1 : b]);
      const aimBase = (clinch && absErr0 < 1.55 && !act.relSelf && !act.boost && Math.abs(act.rel) <= 0.8)
        ? attackAim : toOpp;
      const cursor = act.relSelf
        ? normAngle(myAng + (act.rev ? -snapSign : snapSign) * act.relSelf)
        : normAngle(aimBase + act.rel);
      candValid[i] = 0;
      candAct[i] = act;
      candCursor[i] = cursor;
      candThr[i] = act.throttle;
      candBoost[i] = act.boost ? 1 : 0;
      const candTurn = angleDiff(cursor, myAng);
      candTurnDir[i] = Math.abs(candTurn) > 0.15 ? (candTurn > 0 ? 1 : -1) : 0;

      const maxBstErr = turtleOpp ? 2.35 : 1.8;
      if (act.boost && (boostHitsWall(s0, cursor, phys) || (foeClosing && (oppBoostCross || dist0 < 60 * sc0) && Math.abs(angleDiff(cursor, toOpp)) > maxBstErr))) continue;
      if (act.boost && backBoostRisk && (absErr0 > 1.8 || passing || Math.abs(angleDiff(cursor, toOpp)) > 1.8)) continue;
      if (i >= nbCount && (i & 3) === 0 && nowMs() > deadline && bestNbScore1 > -Infinity) break;

      let mean = 0;
      let worst = Infinity;
      let biteProb = 0;
      let holdBiteProb = 0;
      let takeProb = 0;
      for (let f = 0; f < FOE_COUNT; f++) {
        const foeCode = FOE_IDS[f];
        save.set(s0);
        let gain = 0;
        let holdHit = false;
        let holdTook = false;
        for (let k = 0; k < hold1Steps; k++) {
          aMe.cursorAngle = cursor;
          aMe.throttle = act.throttle;
          aMe.boost = act.boost && k === 0;
          policyFast(foeCode, save, P2, P1, aFoe, holdBuf);
          const ev = Phys.stepArena(save, aMe, aFoe, dt, phys, save);
          const disc = 1 - 0.25 * k * dt;
          if (ev & Phys.EV_P1_BIT_P2) { gain += giveW * disc; holdHit = true; }
          if (ev & Phys.EV_P2_BIT_P1) { gain -= takeW * disc; holdTook = true; }
        }
        if (holdHit) holdBiteProb += FOE_PROB[f];
        let bestFollow = -Infinity;
        let followHit = false;
        let followTook = false;
        for (let m = 0; m < 2; m++) {
          const mCode = screenFollows[m];
          buf.set(save);
          let v = gain;
          let mHit = holdHit;
          let mTook = holdTook;
          for (let k = 0; k < screenTailSteps; k++) {
            policyFast(mCode, buf, P1, P2, aMe, holdBuf);
            policyFast(foeCode, buf, P2, P1, aFoe, holdBuf);
            const ev = Phys.stepArena(buf, aMe, aFoe, screenDt, phys, buf);
            const disc = 1 - 0.25 * (cfg.holdSec + k * screenDt);
            if (ev & Phys.EV_P1_BIT_P2) { v += giveW * disc; mHit = true; }
            if (ev & Phys.EV_P2_BIT_P1) { v -= takeW * disc; mTook = true; }
          }
          rollouts++;
          v += evalValue(buf, w, oppReachExtra, rage);
          if (v > bestFollow) { bestFollow = v; followHit = mHit; followTook = mTook; }
        }
        if (followHit) biteProb += FOE_PROB[f];
        if (followTook) takeProb += FOE_PROB[f];
        mean += FOE_PROB[f] * bestFollow;
        if (bestFollow < worst) worst = bestFollow;
      }

      if (!act.boost && i === 0) { noBoostBiteP1 = biteProb; noBoostTakeP1 = takeProb; }
      if (act.boost && noRegen && !urgentBoost) {
        const extraBite = biteProb - noBoostBiteP1;
        const savesBite = noBoostTakeP1 >= 0.25 && (noBoostTakeP1 - takeProb) >= 0.25;
        if (myWater < 25) {
          const sureBite = holdBiteProb >= 0.5 || (biteProb >= 0.65 && extraBite >= 0.3);
          const lethalSave = myHp <= phys.biteDamage + 2 && savesBite;
          if (!sureBite && !lethalSave) continue;
        } else if (myWater <= 40) {
          const goodBite = holdBiteProb >= 0.3 || (biteProb >= 0.45 && extraBite >= 0.25);
          if (!goodBite && !savesBite) continue;
        }
      }

      let prior = act.boost ? -bPen : 0;
      const style = rage ? 0 : humanStylePrior(act, cursor, dist0, s0[P1 + ERAD] + s0[P2 + ERAD], absErr0, oppFace0, closing0, toOpp);
      const errCursorOpp = Math.abs(angleDiff(cursor, toOpp));
      const inBiteDisk = myImm0 <= 0.25 && oppImm0 <= 0.35 && dist0 < biteMax;
      // Человечность — максимум среди ходов, которые не увеличивают ошибку носа внутри диска укуса.
      const feedsTail = inBiteDisk && absErr0 > 1.15 && errCursorOpp > absErr0 + 0.05;
      if (!feedsTail) prior += style;
      else prior -= 2.4;
      if (clinch && absErr0 < 1.2) prior -= Math.abs(angleDiff(cursor, attackAim)) * 1.1;
      if (onBite && Number.isFinite(prevAngle) && Math.abs(angleDiff(prevAngle, attackAim)) < 0.45) {
        if (Math.abs(angleDiff(cursor, prevAngle)) > 0.3) prior -= 1.8;
      }
      if (onBite && dist0 < biteMax * 0.55 && act.throttle > 0.9 && !act.boost) prior -= 0.9;
      if (Number.isFinite(prevAngle)) prior -= w.keep * Math.abs(angleDiff(cursor, prevAngle)) / Math.PI;
      if (rearCross) {
        prior -= rearW * clamp(2.1 - Math.abs(candTurn), 0, 2.1);
        if (act.throttle < 0.6) prior -= rearW * 0.5;
        if (prevTurnSign !== 0 && Math.sign(candTurn) !== prevTurnSign) prior -= w.rearFlip;
      }
      if (turnLockSign !== 0) {
        if (Math.abs(candTurn) > 0.15 && Math.sign(candTurn) !== turnLockSign) prior -= w.turnLock;
        else if (rearThreat && Math.abs(candTurn) < 0.9) prior -= 1.8;
      } else if (commitActive && !postBite) {
        if (Math.abs(candTurn) > 0.25 && Math.sign(candTurn) !== prevTurnSign) prior -= w.turnCommit;
      }
      const errCursorCenter = Math.abs(angleDiff(cursor, toCenter));
      if (postBite) {
        if (errCursorOpp > 1.4) prior -= w.backExpose * (errCursorOpp - 1.1) * 1.6;
        if (dc0 > safeR0 * 0.7 && errCursorCenter > 1.4) prior -= w.wall * 1.2 * (errCursorCenter - 1.2) * centerK;
      } else if (foeClosing && errCursorOpp > 1.95) {
        prior -= w.backExpose * (oppBoostCross ? 2.2 : oppImm0 > 0.3 ? 1.5 : 1.35);
      }
      if (tailOpen && errCursorOpp > 1.95) prior -= TAIL_AWAY_COST;
      if (turtleOpp && myImm0 <= 0.25 && oppImm0 <= 0.35 && dist0 < 35 * sc0 && errCursorOpp > 2.0) prior -= 2.2;
      if (turtleOpp && myImm0 <= 0.25 && oppImm0 <= 0.35 && dist0 < 32 * sc0 && act.throttle < 0.6 && errCursorOpp > 1.7) prior -= 1.6;
      if (smallRing && dc0 > s0[AR] * 0.85 && errCursorCenter > 1.2) {
        prior -= w.wall * 0.85 * Math.min(2.2, dc0 / safeR0 - 0.55) * (errCursorCenter - 1.0) * centerK;
      }
      if (macroPhase === 'CENTER_RESET' && act.boost && !burning) {
        // В чужой щит >1.2с не сжигаем рывок впустую.
        prior -= 1.2;
      }

      const sc1 = mean * (1 - w.worst) + worst * w.worst + prior;
      candValid[i] = 1;
      candPrior[i] = prior;
      candScore[i] = sc1;
      if (!act.boost && sc1 > bestNbScore1) {
        bestNbScore1 = sc1;
        noBoostBiteP1 = biteProb;
        noBoostTakeP1 = takeProb;
      }
    }

    // --- Слой 2: глубокая проверка разнообразного луча (top-K = 8) до ~1.05с ---
    const beamLimit = Math.min(MAX_BEAM, Math.max(1, cfg.beamWidth | 0));
    const beamN = pickBeam(totalActions, burning, toCenter, beamLimit);
    let bestAct = null;
    let bestCursor = toOpp;
    let bestScore = -Infinity;
    let noBoostBiteP2 = 0;
    let noBoostTakeP2 = 0;
    const idleScale = myWater < 95 && dist0 < 75 * sc0 ? IDLE_BOOST_COST * clamp((95 - myWater) / 70, 0, 1) : 0;

    for (let bi = 0; bi < beamN; bi++) {
      if (bi > 0 && nowMs() > deadline) break;
      const idx = beamIdx[bi];
      const act = candAct[idx];
      const cursor = candCursor[idx];

      let mean2 = 0;
      let worst2 = Infinity;
      let biteProb2 = 0;
      let holdBiteProb2 = 0;
      let takeProb2 = 0;
      for (let f = 0; f < FOE_COUNT; f++) {
        const foeCode = FOE_IDS[f];
        save.set(s0);
        let gain = 0;
        let holdHit = false;
        let holdTook = false;
        for (let k = 0; k < hold1Steps; k++) {
          aMe.cursorAngle = cursor;
          aMe.throttle = act.throttle;
          aMe.boost = act.boost && k === 0;
          policyFast(foeCode, save, P2, P1, aFoe, holdBuf);
          const ev = Phys.stepArena(save, aMe, aFoe, dt, phys, save);
          const disc = 1 - 0.22 * k * dt;
          if (ev & Phys.EV_P1_BIT_P2) { gain += giveW * disc; holdHit = true; }
          if (ev & Phys.EV_P2_BIT_P1) { gain -= takeW * disc; holdTook = true; }
        }
        if (holdHit) holdBiteProb2 += FOE_PROB[f];

        let bestFollow = -Infinity;
        let followHit = false;
        let followTook = false;
        const followBeam = rage ? FOLLOW_BEAM_GOD : FOLLOW_BEAM;
        for (let m = 0; m < followBeam.length; m++) {
          const mCode = followBeam[m];
          const tailCode = mCode === POL_SNAP_CW || mCode === POL_SNAP_CCW ? POL_FACE : mCode;
          buf.set(save);
          let v = gain;
          let mHit = holdHit;
          let mTook = holdTook;
          for (let k = 0; k < hold2Steps; k++) {
            policyFast(mCode, buf, P1, P2, aMe, holdBuf);
            policyFast(foeCode, buf, P2, P1, aFoe, holdBuf);
            const ev = Phys.stepArena(buf, aMe, aFoe, dt, phys, buf);
            const disc = 1 - 0.22 * (cfg.holdSec + k * dt);
            if (ev & Phys.EV_P1_BIT_P2) { v += giveW * disc; mHit = true; }
            if (ev & Phys.EV_P2_BIT_P1) { v -= takeW * disc; mTook = true; }
          }
          for (let k = 0; k < tail2Steps; k++) {
            policyFast(tailCode, buf, P1, P2, aMe, holdBuf);
            policyFast(foeCode, buf, P2, P1, aFoe, holdBuf);
            const ev = Phys.stepArena(buf, aMe, aFoe, tailDt, phys, buf);
            const disc = 1 - 0.22 * (cfg.holdSec + cfg.hold2Sec + k * tailDt);
            if (ev & Phys.EV_P1_BIT_P2) { v += giveW * disc; mHit = true; }
            if (ev & Phys.EV_P2_BIT_P1) { v -= takeW * disc; mTook = true; }
          }
          rollouts++;
          v += evalValue(buf, w, oppReachExtra, rage);
          if (v > bestFollow) { bestFollow = v; followHit = mHit; followTook = mTook; }
        }
        if (followHit) biteProb2 += FOE_PROB[f];
        if (followTook) takeProb2 += FOE_PROB[f];
        mean2 += FOE_PROB[f] * bestFollow;
        if (bestFollow < worst2) worst2 = bestFollow;
      }

      if (bi === 0 && !act.boost) {
        noBoostBiteP2 = biteProb2;
        noBoostTakeP2 = takeProb2;
      }
      if (act.boost && noRegen && !urgentBoost && myWater <= 40 && bi > 0) {
        const saves = noBoostTakeP2 >= 0.25 && (noBoostTakeP2 - takeProb2) >= 0.2;
        if (myWater < 25 && holdBiteProb2 < 0.5 && !(myHp <= phys.biteDamage + 2 && saves)) continue;
      }

      let finalScore = mean2 * (1 - w.worst) + worst2 * w.worst + candPrior[idx];
      if (act.boost && idleScale > 0 && biteProb2 - noBoostBiteP2 < 0.1 && noBoostTakeP2 - takeProb2 < 0.1) {
        finalScore -= idleScale;
      }
      if (!act.boost && finalScore > bestScore) {
        noBoostBiteP2 = biteProb2;
        noBoostTakeP2 = takeProb2;
      }
      if (finalScore > bestScore) { bestScore = finalScore; bestAct = act; bestCursor = cursor; }
    }

    if (!bestAct) {
      bestAct = ROOT_NON_BOOST[0];
      bestCursor = toOpp;
      bestScore = 0;
    }

    if (!rage) {
    const biteReach = (phys.biteMaxDist + 8) * Math.max(0.85, sc0);
    const close = myImm0 <= 0.3 && dist0 < biteReach * 1.2;
    if (close && absErr0 > 2.35) {
      const cmd = angleDiff(bestCursor, myAng);
      const wrongWay = Math.abs(cmd) > 0.8 && Math.sign(cmd) !== 0 && Math.sign(cmd) !== shortSign;
      if (wrongWay) {
        bestCursor = normAngle(myAng + shortSign * Math.min(2.95, absErr0 + 0.2));
        bestAct = { rel: 0, throttle: 0.58, boost: false, id: 'tail_snap' };
      } else if ((bestAct.throttle || 1) > 0.72 || bestAct.boost) {
        bestAct = { rel: 0, throttle: 0.58, boost: false, id: 'tail_snap' };
      }
    } else if (close && absErr0 > 0.7) {
      const cmd = angleDiff(bestCursor, myAng);
      if (Math.abs(cmd) - absErr0 > 1.05) {
        bestCursor = normAngle(myAng + shortSign * Math.min(2.5, absErr0 + 0.3));
        bestAct = { rel: 0, throttle: 0.64, boost: false, id: 'face_hold' };
      }
    }
    }

    const angle = bestCursor;
    const turnDelta = angleDiff(angle, myAng);
    const turnSign = turnLockSign || (Math.abs(turnDelta) > 0.12 ? Math.sign(turnDelta) : prevTurnSign);
    const phase = myImm0 > 0.3 && oppImm0 <= myImm0 ? 'free' : oppImm0 > 0.3 ? 'guard' : 'open';
    return {
      angle,
      turnSign,
      turnLock: turnLockSign,
      throttle: bestAct.throttle,
      boost: bestAct.boost,
      boostDurationMs: bestAct.boost ? 160 : 0,
      actionId: bestAct.id,
      phase,
      macroPhase,
      oppStyle: isPassiveOpp ? 'passive_top' : (oppProf && oppProf.aggro > 0.6 ? 'aggressive' : 'balanced'),
      noRegen,
      score: Math.round(bestScore * 100) / 100,
      rollouts,
      elapsedMs: Math.round((nowMs() - t0) * 100) / 100,
      fallback: false
    };
  }

  function createRng(seed) {
    let s = (seed >>> 0) || 0x9e3779b9;
    return () => {
      s ^= s << 13;
      s ^= s >>> 17;
      s ^= s << 5;
      return (s >>> 0) / 4294967296;
    };
  }


  // Лёгкий онлайн-профилировщик соперника (скользящее окно ~5-6с, без тяжёлых аллокаций).
  function createOppProfiler() {
    let passive = 0.25;
    let aggro = 0.5;
    let samples = 0;
    let lastT = 0;
    let lastX = NaN;
    let lastY = NaN;
    let lastBoostAt = -1e9;
    let boostCount = 0;
    let winStart = 0;

    function reset(seed) {
      passive = seed && Number.isFinite(seed.passive) ? clamp(seed.passive, 0, 1) : 0.25;
      aggro = seed && Number.isFinite(seed.aggro) ? clamp(seed.aggro, 0, 1) : 0.5;
      samples = seed ? 8 : 0;
      lastT = 0;
      lastX = NaN;
      lastY = NaN;
      lastBoostAt = -1e9;
      boostCount = 0;
      winStart = 0;
    }

    function update(nowMs, me, opp, arena) {
      if (!me || !opp) return get();
      if (!winStart) winStart = nowMs;
      const dt = lastT > 0 ? Math.max(0.05, (nowMs - lastT) / 1000) : 0.1;
      if (nowMs - lastT < 80 && samples > 0) return get();
      const vx = Number.isFinite(lastX) ? (opp.x - lastX) / dt : (opp.vx || 0);
      const vy = Number.isFinite(lastY) ? (opp.y - lastY) / dt : (opp.vy || 0);
      lastX = opp.x;
      lastY = opp.y;
      lastT = nowMs;

      const spd = Math.hypot(vx, vy);
      const dx = me.x - opp.x;
      const dy = me.y - opp.y;
      const d = Math.hypot(dx, dy) || 1;
      // Скорость сближения врага к нам (>0 — идёт в атаку, <=0 — держит дистанцию/отходит).
      const closing = (vx * dx + vy * dy) / d;
      if (spd > 82 && nowMs - lastBoostAt > 900) {
        lastBoostAt = nowMs;
        boostCount++;
      }
      const elapsedMin = Math.max(0.15, (nowMs - winStart) / 60000);
      const boostsPerMin = boostCount / elapsedMin;

      // Признаки пассивного топа: низкая скорость или удержание дистанции >50px без агрессивного сближения.
      const passiveTick = ((spd < 42 || closing < 8) && d > 44) ? 1 : (closing > 30 ? 0 : 0.35);
      const aggroTick = (closing > 28 || spd > 80) ? 1 : (spd < 38 && d > 50 ? 0 : 0.4);
      const alpha = samples < 10 ? 0.18 : 0.07;
      passive += (passiveTick - passive) * alpha;
      aggro += (aggroTick - aggro) * alpha;
      if (samples > 20 && boostsPerMin < 10 && d > 45) passive = Math.min(1, passive + 0.015);
      samples++;
      return get();
    }

    function get() {
      return {
        passive: Math.round(passive * 100) / 100,
        aggro: Math.round(aggro * 100) / 100,
        samples
      };
    }

    return { reset, update, get };
  }

  // Человеческая задержка: пока соперник идёт ровно, глаз отстаёт на долю секунды
  // и достраивает путь старой скоростью. На резком повороте картинка держится,
  // пока не пройдёт новая реакция (обычно 140–210 мс, иногда дольше).
  function createHumanEye() {
    let id = '';
    let samples = [];
    let believed = null;
    let pendingSince = 0;
    let reaction = 160;
    function roll(now) {
      const u = (now ^ (samples.length * 131)) >>> 0;
      return (u % 9 === 0) ? 165 + (u % 45) : 85 + (u % 55);
    }
    function coast(ent, pic, now) {
      const dt = Math.max(0, Math.min(0.32, (now - pic.t) / 1000));
      return {
        ...ent,
        x: pic.x + pic.vx * dt,
        y: pic.y + pic.vy * dt,
        vx: pic.vx,
        vy: pic.vy,
        combatVx: pic.vx,
        combatVy: pic.vy,
        angle: pic.angle
      };
    }
    return {
      see(now, ent, opts) {
        if (!ent || !Number.isFinite(ent.x) || !Number.isFinite(ent.y)) return ent;
        const eid = String(ent.id || '');
        if (eid !== id) {
          id = eid;
          samples = [];
          believed = null;
          pendingSince = 0;
        }
        const cur = {
          t: now,
          x: ent.x,
          y: ent.y,
          vx: Number.isFinite(ent.combatVx) ? ent.combatVx : (ent.vx || 0),
          vy: Number.isFinite(ent.combatVy) ? ent.combatVy : (ent.vy || 0),
          angle: ent.angle || 0
        };
        samples.push(cur);
        if (samples.length > 24) samples.shift();
        // Хвост уже открыт: сильный игрок смотрит на живую позицию, а не на призрак.
        if (opts && opts.immediate) {
          believed = cur;
          pendingSince = 0;
          return ent;
        }
        if (!believed) {
          believed = cur;
          return coast(ent, cur, now);
        }
        const turn = Math.abs(angleDiff(cur.angle, believed.angle));
        const spd = Math.hypot(cur.vx, cur.vy);
        const vTurn = spd > 45 ? Math.abs(angleDiff(Math.atan2(cur.vy, cur.vx), Math.atan2(believed.vy, believed.vx))) : 0;
        if (turn > 0.5 || vTurn > 0.65) {
          if (!pendingSince) {
            pendingSince = now;
            reaction = roll(now);
          }
          if (now - pendingSince < reaction) return coast(ent, believed, now);
          believed = cur;
          pendingSince = 0;
          return coast(ent, cur, now);
        }
        pendingSince = 0;
        const want = now - reaction;
        let pick = samples[0];
        for (let i = samples.length - 1; i >= 0; i--) {
          if (samples[i].t <= want) { pick = samples[i]; break; }
        }
        believed = pick;
        return coast(ent, pick, now);
      }
    };
  }

  // Легит: рука с инерцией, перелётом и тремором. Бог забирает угол решателя сразу.
  function humanHand(st, sample, now) {
    const t = Number.isFinite(now) ? now : 0;
    if (!st.started) {
      st.started = true;
      st.ang = sample.solverAngle;
      st.thr = sample.solverThr;
      st.lastT = t;
      st.boostWantAt = 0;
      st.boostArm = 0;
      st.nextBoostAt = 0;
      st.flickUntil = 0;
      st.sideBias = ((t >>> 0) % 2 === 0 ? 1 : -1) * (0.05 + ((t / 9) >>> 0) % 4 * 0.01);
      st.hp = null;
      st.hurtUntil = 0;
      st.resetHold = 0;
    }
    const face = Math.abs(angleDiff(sample.toOpp, sample.myAng));
    if (sample.power === 'rage') {
      st.ang = sample.solverAngle;
      st.thr = sample.solverThr;
      return { angle: sample.solverAngle, throttle: sample.solverThr, allowBoost: true, gesture: 'track' };
    }
    const dt = Math.min(0.05, Math.max(0.008, st.lastT ? (t - st.lastT) / 1000 : 0.016));
    st.lastT = t;
    if (Number.isFinite(sample.hp)) {
      if (st.hp != null && sample.hp < st.hp - 0.4) st.hurtUntil = t + 1500;
      st.hp = sample.hp;
    }
    let aim = sample.solverAngle;
    if (sample.macro === 'CENTER_RESET') {
      if (!st.resetHold) st.resetHold = t + 150 + ((t / 19) >>> 0) % 130;
      if (t < st.resetHold) aim = sample.toOpp;
    } else {
      st.resetHold = 0;
    }
    const tau = 0.05 + 0.03 * (0.5 + 0.5 * Math.sin(t * 0.0041)) + (st.hurtUntil > t ? 0.045 : 0);
    let err = angleDiff(aim, st.ang);
    if (Math.abs(err) > 1.2 && !(st.flickUntil > t)) {
      st.flickUntil = t + 90 + ((t / 13) >>> 0) % 40;
      st.flick = Math.sign(err || 1) * Math.min(0.24, Math.abs(err) * 0.12);
    }
    if (st.flickUntil > t) err += st.flick || 0;
    const k = 1 - Math.exp(-dt / tau);
    st.ang = normAngle(st.ang + err * k);
    const trem = 0.08 * Math.sin(t * 0.011) + 0.045 * Math.sin(t * 0.0273) + 0.03 * Math.sin(t * 0.0063);
    const deep = face > 1.05 && sample.dist < (sample.bite || 40) * 0.9;
    const noise = 0.06 * Math.sin(t * 0.0087);
    const baseThr = deep ? Math.min(sample.solverThr, 0.46) : sample.solverThr;
    const want = clamp(baseThr + noise, 0.22, 1);
    const thrK = 1 - Math.exp(-dt / 0.16);
    st.thr += (want - st.thr) * thrK;
    let allowBoost = false;
    if (sample.solverBoost) {
      if (!st.boostWantAt) {
        st.boostWantAt = t;
        st.boostArm = 60 + ((t / 17) >>> 0) % 90;
      }
      if (t - st.boostWantAt >= st.boostArm && t >= (st.nextBoostAt || 0)) {
        allowBoost = true;
        st.nextBoostAt = t + 1600 + ((t / 23) >>> 0) % 800;
        st.boostWantAt = 0;
      }
    } else {
      st.boostWantAt = 0;
    }
    return { angle: normAngle(st.ang + trem + (st.sideBias || 0)), throttle: st.thr, allowBoost, gesture: 'track' };
  }

  return { ROOT_ACTIONS, PRESETS, NO_REGEN_SPECIES, NO_REGEN_TIMER_WATER, DEFAULT_WEIGHTS, DEFAULT_SOLVER_CFG, boostHitsWall, threat, evalValue, policy, createRng, createOppProfiler, createHumanEye, solve, humanHand };
});
