// Таблицы игры, извлечённые из клиента C7lLomsL.js: rm (животные), el (биомы), Ap (зоны комфорта), nl/zb (еда), em (XP).
// Подключается и в MAIN (telemetry.js), и в изолированном мире (automation.js).
// Порядок ключей ANIMALS и FOODS совпадает с числовыми id протокола: не переставлять.
globalThis.MopeGameData = (() => {
  'use strict';

  const MAP = { width: 8500, height: 7500 };

  // Прямоугольники биомов строго из _D (BUM2pg4Z.js): arctic/desert z=1 перекрывают land (1300..6200).
  const BIOME_RECTS = {
    arctic: { x0: 0, y0: 0, x1: 8500, y1: 1350 },
    desert: { x0: 0, y0: 6150, x1: 8500, y1: 7500 },
    land: { x0: 1550, y0: 1350, x1: 6950, y1: 6150 },
    leftOcean: { x0: 0, y0: 1350, x1: 1550, y1: 6150 },
    rightOcean: { x0: 6950, y0: 1350, x1: 8500, y1: 6150 }
  };

  const BIOMES = ['land', 'arctic', 'desert', 'ocean', 'volcano'];
  const LAVA_PUDDLE = 3;

  // zones: зоны комфорта (Ap). speed: множитель скорости на поверхности (terrainSpeedComfort).
  // overrides: отличия редких подвидов (subspeciesOverrides), ключ равен номеру подвида.
  const ANIMALS = {
    mouse: { tier: 1, biome: 'land', zones: ['land'], speed: { water: 0.5, mud: 0.5, land: 1 }, tree: true, cooldown: 0, duration: Infinity },
    shrimp: { tier: 1, biome: 'ocean', zones: ['water'], speed: { water: 1, mud: 0.5, land: 0.25 }, cooldown: 0, duration: Infinity },
    chipmunk: { tier: 1, biome: 'arctic', zones: ['land'], speed: { water: 0.5, mud: 0.5, land: 1 }, tree: true, cooldown: 0, duration: Infinity },
    kangaroo_rat: { tier: 1, biome: 'desert', zones: ['land'], speed: { water: 0.5, mud: 0.5, land: 1 }, cooldown: 0, duration: Infinity },
    lemming: { tier: 1, biome: 'arctic', zones: ['land'], speed: { water: 0.5, mud: 0.5, land: 1 }, cooldown: 0, duration: 0 },
    rabbit: { tier: 2, biome: 'land', zones: ['land', 'mud'], speed: { water: 0.5, mud: 1, land: 1 }, cooldown: 20000, duration: 0 },
    pigeon: { tier: 2, biome: 'land', zones: ['land'], speed: { water: 0.5, mud: 0.5, land: 1 }, hill: true, tree: true, cooldown: 8000, duration: 20000, forms: ['default', 'dove'], rarities: [9, 1], overrides: { '1': { zones: ['land', 'mud', 'cold'], speed: { water: 0.6, mud: 1.2, land: 1.2 } } } },
    trout: { tier: 2, biome: 'ocean', zones: ['water'], speed: { water: 1, mud: 0.5, land: 0.25 }, cooldown: 2500, duration: 5000 },
    arctic_hare: { tier: 2, biome: 'arctic', zones: ['land'], speed: { water: 0.5, mud: 0.5, land: 1 }, cooldown: 6000, duration: 3000 },
    desert_chipmunk: { tier: 2, biome: 'desert', zones: ['land'], speed: { water: 0.5, mud: 0.5, land: 1 }, tree: true, cooldown: 9000, duration: 0 },
    mole: { tier: 3, biome: 'land', zones: ['land', 'mud'], speed: { water: 0.725, mud: 1, land: 1 }, cooldown: 10000, duration: Infinity },
    chicken: { tier: 3, biome: 'land', zones: ['land', 'mud'], speed: { water: 0.5, mud: 1, land: 1 }, hill: true, tree: true, cooldown: 6000, duration: 4000 },
    crab: { tier: 3, biome: 'ocean', zones: ['land', 'water'], speed: { water: 1, mud: 0.17, land: 0.34 }, hill: true, rock: true, cooldown: 1000, duration: Infinity },
    penguin: { tier: 3, biome: 'arctic', zones: ['land', 'water'], speed: { water: 1, mud: 0.5, land: 1 }, cooldown: 0, duration: Infinity },
    meerkat: { tier: 3, biome: 'desert', zones: ['land', 'mud'], speed: { water: 0.5, mud: 1, land: 1 }, cooldown: 10000, duration: Infinity },
    pig: { tier: 4, biome: 'land', zones: ['land', 'water', 'mud'], speed: { water: 1, mud: 1, land: 1 }, cooldown: 11000, duration: 0, forms: ['default', 'pinky', 'stinky'], rarities: [450, 49, 1], overrides: { '1': {  }, '2': {  } } },
    woodpecker: { tier: 4, biome: 'land', zones: ['land'], speed: { water: 0.5, mud: 0.5, land: 1 }, hill: true, tree: true, cooldown: 8000, duration: 5000 },
    baby_duck: { tier: 3, biome: 'land', zones: ['land', 'water', 'cold'], speed: { water: 1, mud: 0.5, land: 1 }, cooldown: 8000, duration: 3000 },
    sea_horse: { tier: 4, biome: 'ocean', zones: ['water'], speed: { water: 1, mud: 0.5, land: 0.25 }, cooldown: 4000, duration: 1000 },
    seal: { tier: 4, biome: 'arctic', zones: ['land', 'water'], speed: { water: 1, mud: 0.5, land: 1 }, hill: true, rock: true, cooldown: 0, duration: Infinity },
    armadillo: { tier: 4, biome: 'desert', zones: ['land'], speed: { water: 0.5, mud: 0.5, land: 1 }, hill: true, cooldown: 9500, duration: 6000 },
    deer: { tier: 5, biome: 'land', zones: ['land'], speed: { water: 0.5, mud: 0.5, land: 1 }, cooldown: 10000, duration: 6500, toggle: true, forms: ['default', 'doe', 'marsh'], rarities: [237, 60, 3], overrides: { '1': { hill: true }, '2': { hill: true, rock: true } } },
    flamingo: { tier: 5, biome: 'ocean', zones: ['land', 'water'], speed: { water: 1, mud: 0.5, land: 1 }, hill: true, tree: true, cooldown: 10000, duration: 6500, toggle: true },
    squid: { tier: 5, biome: 'ocean', zones: ['water'], speed: { water: 1, mud: 0.5, land: 0.25 }, cooldown: 8000, duration: 0 },
    reindeer: { tier: 5, biome: 'arctic', zones: ['land'], speed: { water: 0.5, mud: 0.5, land: 1 }, cooldown: 10000, duration: 6500, toggle: true, forms: ['default', 'musk'], rarities: [195, 5], overrides: { '1': { hill: true, rock: true } } },
    gazelle: { tier: 5, biome: 'desert', zones: ['land'], speed: { water: 0.5, mud: 0.5, land: 1 }, hill: true, rock: true, tree: true, cooldown: 9000, duration: 8000 },
    hedgehog: { tier: 6, biome: 'land', zones: ['land'], speed: { water: 0.5, mud: 0.5, land: 1 }, bush: true, cooldown: 8000, duration: 15000 },
    fox: { tier: 6, biome: 'land', zones: ['land'], speed: { water: 0.5, mud: 0.5, land: 1 }, tree: true, bush: true, cooldown: 9000, duration: 500 },
    peacock: { tier: 6, biome: 'land', zones: ['land'], speed: { water: 0.5, mud: 0.5, land: 1 }, hill: true, tree: true, bush: true, cooldown: 10000, duration: 6000 },
    jellyfish: { tier: 6, biome: 'ocean', zones: ['water'], speed: { water: 1, mud: 0.5, land: 0.25 }, bush: true, cooldown: 1500, duration: 0 },
    arctic_fox: { tier: 6, biome: 'arctic', zones: ['land'], speed: { water: 0.5, mud: 0.5, land: 1 }, tree: true, bush: true, cooldown: 9000, duration: 500 },
    fennec_fox: { tier: 6, biome: 'desert', zones: ['land'], speed: { water: 0.5, mud: 0.5, land: 1 }, bush: true, cooldown: 12000, duration: 0 },
    zebra: { tier: 7, biome: 'land', zones: ['land'], speed: { water: 0.5, mud: 0.5, land: 1 }, bush: true, cooldown: 8650, duration: 0 },
    donkey: { tier: 7, biome: 'land', zones: ['land', 'mud'], speed: { water: 0.5, mud: 1, land: 1 }, bush: true, cooldown: 8650, duration: 0, forms: ['default', 'jackass'], rarities: [1375, 25], overrides: { '1': { zones: ['land', 'cold', 'hot'], speed: { water: 0.5, mud: 0.5, land: 1 } } } },
    macaw: { tier: 7, biome: 'land', zones: ['land'], speed: { water: 0.5, mud: 0.5, land: 1 }, hill: true, tree: true, bush: true, cooldown: 5000, duration: Infinity, forms: ['default', 'blue', 'spix'], rarities: [2699, 300, 1], overrides: { '1': { rock: true }, '2': { zones: ['land', 'cold', 'hot'], speed: { water: 0.5, mud: 0.5, land: 1 }, rock: true, cooldown: 2000 } } },
    turtle: { tier: 7, biome: 'ocean', zones: ['land', 'water'], speed: { water: 1, mud: 0.5, land: 1 }, hill: true, rock: true, bush: true, cooldown: 1000, duration: Infinity },
    muskox: { tier: 7, biome: 'arctic', zones: ['land'], speed: { water: 0.5, mud: 0.5, land: 1 }, bush: true, cooldown: 8500, duration: 3000 },
    warthog: { tier: 7, biome: 'desert', zones: ['land'], speed: { water: 0.5, mud: 0.5, land: 1 }, bush: true, cooldown: 10000, duration: 4000 },
    angry_duck: { tier: 7, biome: 'land', zones: ['land', 'water', 'cold'], speed: { water: 1, mud: 0.5, land: 1 }, bush: true, cooldown: 10000, duration: 7000 },
    duck: { tier: 7, biome: 'land', zones: ['land', 'water', 'cold'], speed: { water: 1, mud: 0.5, land: 1 }, bush: true, cooldown: 7000, duration: 4000, forms: ['default', 'fluffy'], rarities: [1, 1] },
    frog: { tier: 7, biome: 'land', zones: ['land', 'water'], speed: { water: 1, mud: 0.5, land: 1 }, hill: true, rock: true, bush: true, cooldown: 2000, duration: 1000 },
    bee: { tier: 6, biome: 'land', zones: ['land'], speed: { water: 0.5, mud: 0.5, land: 1 }, hill: true, rock: true, hover: true, bush: true, cooldown: 1500, duration: 1000 },
    cobra: { tier: 8, biome: 'land', zones: ['land', 'mud', 'hot'], speed: { water: 0.5, mud: 1, land: 1 }, tree: true, bush: true, cooldown: 7000, duration: 10000 },
    giraffe: { tier: 12, biome: 'land', zones: ['land'], speed: { water: 0.5, mud: 0.5, land: 1 }, bush: true, cooldown: 5000, duration: 3600, toggle: true, forms: ['default', 'white', 'family'], rarities: [675, 15, 10] },
    momaffie: { tier: 8, biome: 'land', zones: ['land'], speed: { water: 0.5, mud: 0.5, land: 1 }, bush: true, cooldown: 5000, duration: 3600, toggle: true },
    girabie: { tier: 7, biome: 'land', zones: ['land'], speed: { water: 0.5, mud: 0.5, land: 1 }, bush: true, cooldown: 5000, duration: 3600, toggle: true },
    stingray: { tier: 8, biome: 'ocean', zones: ['water'], speed: { water: 1, mud: 0.5, land: 0.25 }, bush: true, cooldown: 8000, duration: 250 },
    snail: { tier: 8, biome: 'ocean', zones: ['land', 'water'], speed: { water: 1, mud: 0.5, land: 1 }, bush: true, cooldown: 10000, duration: Infinity },
    snowy_owl: { tier: 8, biome: 'arctic', zones: ['land'], speed: { water: 0.5, mud: 0.5, land: 1 }, hill: true, tree: true, bush: true, cooldown: 12000, duration: 10000, toggle: true },
    walrus: { tier: 10, biome: 'arctic', zones: ['land', 'water'], speed: { water: 1, mud: 0.5, land: 1 }, hill: true, rock: true, bush: true, cooldown: 0, duration: Infinity },
    camel: { tier: 8, biome: 'desert', zones: ['land', 'mud'], speed: { water: 0.5, mud: 1, land: 1 }, bush: true, resource: { type: 'water', max: 125 }, cooldown: 7000, duration: 1000 },
    cheetah: { tier: 8, biome: 'land', zones: ['land'], speed: { water: 0.5, mud: 0.5, land: 1 }, tree: true, bush: true, cooldown: 5000, duration: 0, boostCooldown: 750, forms: ['default', 'jaguar', 'leopard', 'black_panther'], rarities: [80, 10, 9, 1], overrides: { '1': { hill: true, cooldown: 4500 }, '2': { hill: true, cooldown: 4000 }, '3': { zones: ['land', 'water', 'mud'], speed: { water: 1.15, mud: 1.15, land: 1.15 }, hill: true, rock: true, cooldown: 4000 } } },
    gorilla: { tier: 9, biome: 'land', zones: ['land', 'water'], speed: { water: 0.75, mud: 0.5, land: 1 }, hill: true, tree: true, bush: true, cooldown: 6000, duration: 0 },
    toucan: { tier: 9, biome: 'land', zones: ['land'], speed: { water: 0.5, mud: 0.5, land: 1 }, hill: true, tree: true, bush: true, cooldown: 10000, duration: 7200, forms: ['toco', 'choco', 'keel_billed', 'fiery', 'lava', 'helmeted_hornbill'], rarities: [1000, 900, 700, 375, 24, 1], overrides: { '1': { cooldown: 8500 }, '2': { duration: 10200 }, '3': {  }, '4': { biome: 'volcano', zones: ['land', 'lava', 'hot'], speed: { water: 0.5, mud: 0.5, land: 1 }, resource: { type: 'lava', max: 100 }, cooldown: 8000 }, '5': { zones: ['land', 'lava', 'cold', 'hot'], speed: { water: 0.5, mud: 0.5, land: 1 }, cooldown: 4000 } } },
    pufferfish: { tier: 9, biome: 'ocean', zones: ['water'], speed: { water: 1, mud: 0.5, land: 0.25 }, bush: true, cooldown: 6500, duration: 5000, forms: ['default', 'yellow', 'demon'], rarities: [550, 240, 10], overrides: { '1': {  }, '2': {  } } },
    snow_leopard: { tier: 9, biome: 'arctic', zones: ['land'], speed: { water: 0.5, mud: 0.5, land: 1 }, hill: true, rock: true, tree: true, bush: true, cooldown: 5000, duration: 0 },
    rattle_snake: { tier: 9, biome: 'desert', zones: ['land', 'mud'], speed: { water: 0.5, mud: 1, land: 1 }, tree: true, bush: true, cooldown: 12000, duration: 7000, toggle: true },
    bear: { tier: 10, biome: 'land', zones: ['land', 'water'], speed: { water: 0.8, mud: 0.5, land: 1 }, hill: true, tree: true, bush: true, cooldown: 5500, duration: 100 },
    tiger: { tier: 11, biome: 'land', zones: ['land', 'water'], speed: { water: 1, mud: 0.5, land: 1 }, hill: true, tree: true, bush: true, cooldown: 8000, duration: 6000, toggle: true, forms: ['default', 'white'], rarities: [190, 10], overrides: { '1': { zones: ['land', 'water', 'cold'], speed: { water: 1, mud: 0.5, land: 1 }, cooldown: 6000 } } },
    pelican: { tier: 10, biome: 'ocean', zones: ['land', 'water'], speed: { water: 1, mud: 0.5, land: 1 }, hill: true, tree: true, bush: true, cooldown: 10000, duration: 10000, toggle: true },
    swordfish: { tier: 10, biome: 'ocean', zones: ['water'], speed: { water: 1, mud: 0.5, land: 0.25 }, bush: true, cooldown: 7500, duration: 3000 },
    wolf: { tier: 8, biome: 'arctic', zones: ['land'], speed: { water: 0.5, mud: 0.5, land: 1 }, bush: true, cooldown: 6500, duration: 1500 },
    hyena: { tier: 10, biome: 'desert', zones: ['land'], speed: { water: 0.5, mud: 0.5, land: 1 }, bush: true, cooldown: 8000, duration: 1800, toggle: true },
    gobi_bear: { tier: 10, biome: 'desert', zones: ['land'], speed: { water: 0.5, mud: 0.5, land: 1 }, hill: true, rock: true, tree: true, bush: true, cooldown: 8500, duration: 100 },
    crocodile: { tier: 11, biome: 'land', zones: ['land', 'water', 'mud'], speed: { water: 1, mud: 1, land: 1 }, bush: true, cooldown: 11000, duration: 6000, toggle: true },
    lion: { tier: 10, biome: 'land', zones: ['land'], speed: { water: 0.5, mud: 0.5, land: 1 }, bush: true, cooldown: 10000, duration: 1500, forms: ['default', 'black_maned', 'white', 'black', 'lioness', 'white_lioness', 'black_lioness', 'cub', 'white_cub', 'black_cub'], rarities: [800, 13, 5, 2, 113, 5, 2, 53, 5, 2], overrides: { '1': { zones: ['land', 'mud'], speed: { water: 0.5, mud: 1, land: 1 }, cooldown: 8000 }, '2': { hill: true, tree: true, cooldown: 6500 }, '3': { hill: true, rock: true, tree: true, cooldown: 6500 }, '4': { speed: { land: 1.2, water: 0.6, mud: 0.6 }, hill: true, cooldown: 8000 }, '5': { zones: ['land', 'mud'], speed: { water: 0.65, mud: 1.3, land: 1.3 }, hill: true, tree: true, cooldown: 6500 }, '6': { zones: ['land', 'water', 'mud'], speed: { water: 1.4, mud: 1.4, land: 1.4 }, hill: true, rock: true, tree: true, cooldown: 6500 }, '7': { speed: { land: 1.5, water: 0.75, mud: 0.75 }, hill: true, cooldown: 5500, boostCooldown: 1200 }, '8': { zones: ['land', 'mud'], speed: { water: 0.75, mud: 1.5, land: 1.5 }, hill: true, tree: true, cooldown: 5000, boostCooldown: 900 }, '9': { zones: ['land', 'water', 'mud'], speed: { water: 1.5, mud: 1.5, land: 1.5 }, hill: true, rock: true, tree: true, cooldown: 4500, boostCooldown: 600 } } },
    falcon: { tier: 11, biome: 'land', zones: ['land'], speed: { water: 0.5, mud: 0.5, land: 1 }, hill: true, tree: true, bush: true, cooldown: 9000, duration: 10000, toggle: true, forms: ['default', 'predator', 'shaheen'], rarities: [3949, 50, 1], overrides: { '1': { zones: ['land', 'mud'], speed: { water: 0.5, mud: 1, land: 1 }, rock: true, cooldown: 12000 }, '2': { zones: ['land', 'water', 'mud', 'cold', 'hot'], speed: { water: 1, mud: 1, land: 1 }, rock: true, cooldown: 10000 } } },
    octopus: { tier: 11, biome: 'ocean', zones: ['water'], speed: { water: 1, mud: 0.5, land: 0.25 }, bush: true, cooldown: 6000, duration: Infinity, toggle: true },
    polar_bear: { tier: 12, biome: 'arctic', zones: ['land', 'water'], speed: { water: 1, mud: 0.5, land: 1 }, hill: true, tree: true, bush: true, cooldown: 5500, duration: 100 },
    vulture: { tier: 11, biome: 'desert', zones: ['land'], speed: { water: 0.5, mud: 0.5, land: 1 }, hill: true, rock: true, tree: true, bush: true, cooldown: 12000, duration: 6000, toggle: true, forms: ['default', 'argentavis'], rarities: [2499, 1], overrides: { '1': { zones: ['land', 'water', 'mud', 'cold', 'hot'], speed: { water: 1, mud: 1, land: 1 }, cooldown: 10000, duration: 8000 } } },
    rhinoceros: { tier: 12, biome: 'land', zones: ['land', 'mud'], speed: { water: 0.7, mud: 1, land: 1 }, bush: true, cooldown: 8000, duration: 3500, forms: ['default', 'white', 'black'], rarities: [994, 4, 2], overrides: { '1': { cooldown: 6000 }, '2': { cooldown: 6000 } } },
    eagle: { tier: 12, biome: 'land', zones: ['land'], speed: { water: 0.5, mud: 0.5, land: 1 }, hill: true, tree: true, bush: true, cooldown: 13000, duration: 7500, toggle: true, forms: ['default', 'golden', 'harpy', 'greater_spotted'], rarities: [6970, 28, 1, 1], overrides: { '1': { zones: ['land', 'cold', 'hot'], speed: { water: 0.5, mud: 0.5, land: 1 }, cooldown: 10000, duration: 7500 }, '2': { zones: ['land', 'water', 'mud', 'cold', 'hot'], speed: { water: 1, mud: 1, land: 1 }, rock: true, resource: { type: 'water', max: 150 }, cooldown: 8000, duration: 10000 }, '3': { zones: ['land', 'water', 'mud', 'cold', 'hot'], speed: { water: 1, mud: 1, land: 1 }, rock: true, resource: { type: 'water', max: 150 }, cooldown: 10000, duration: 12500 } } },
    shark: { tier: 12, biome: 'ocean', zones: ['water'], speed: { water: 1, mud: 0.5, land: 0.25 }, bush: true, cooldown: 9000, duration: 5000, toggle: true },
    markhor: { tier: 11, biome: 'arctic', zones: ['land'], speed: { water: 0.5, mud: 0.5, land: 1 }, hill: true, rock: true, tree: true, bush: true, cooldown: 7000, duration: Infinity, toggle: true, forms: ['default', 'big_goat'], rarities: [685, 15], overrides: { '1': { zones: ['land', 'mud', 'cold', 'hot'], speed: { water: 0.5, mud: 1, land: 1 }, cooldown: 8000 } } },
    wolverine: { tier: 11, biome: 'arctic', zones: ['land', 'water', 'mud'], speed: { water: 1, mud: 1, land: 1 }, tree: true, bush: true, cooldown: 9500, duration: 900, toggle: true },
    bison: { tier: 12, biome: 'desert', zones: ['land'], speed: { water: 0.5, mud: 0.5, land: 1 }, bush: true, cooldown: 9000, duration: 3000 },
    hippopotamus: { tier: 13, biome: 'land', zones: ['land', 'water', 'mud'], speed: { water: 1, mud: 1, land: 1 }, bush: true, cooldown: 11500, duration: 1000 },
    boa: { tier: 13, biome: 'land', zones: ['land', 'mud'], speed: { water: 0.5, mud: 1, land: 1 }, hill: true, tree: true, bush: true, cooldown: 7000, duration: 6000, toggle: true },
    ostrich: { tier: 13, biome: 'land', zones: ['land', 'mud'], speed: { water: 0.5, mud: 1, land: 1 }, bush: true, cooldown: 3000, duration: 3000, boostCooldown: 600 },
    ostrich_baby: { tier: 13, biome: 'land', zones: ['land', 'mud'], speed: { water: 0.5, mud: 0.85, land: 1 }, bush: true, cooldown: 2000, duration: 0, forms: ['default', 'classic', 'gold', 'ruffled', 'jogging', 'sunset'], rarities: [1, 1, 1, 1, 1, 1] },
    orca: { tier: 13, biome: 'ocean', zones: ['water'], speed: { water: 1, mud: 0.5, land: 0.25 }, bush: true, cooldown: 10000, duration: 5000 },
    sabertooth_tiger: { tier: 13, biome: 'arctic', zones: ['land', 'water'], speed: { water: 1, mud: 0.5, land: 1 }, hill: true, bush: true, cooldown: 6000, duration: 100 },
    komodo_dragon: { tier: 13, biome: 'desert', zones: ['land', 'mud'], speed: { water: 0.5, mud: 1, land: 1 }, tree: true, bush: true, cooldown: 10000, duration: 1000 },
    elephant: { tier: 14, biome: 'land', zones: ['land', 'water', 'mud'], speed: { water: 0.75, mud: 0.8, land: 1 }, bush: true, cooldown: 5500, duration: 200, toggle: true },
    cassowary: { tier: 14, biome: 'land', zones: ['land', 'water', 'mud'], speed: { water: 0.85, mud: 0.8, land: 1 }, bush: true, cooldown: 8000, duration: 5500 },
    giant_spider: { tier: 14, biome: 'land', zones: ['land'], speed: { water: 0.5, mud: 0.5, land: 1 }, hill: true, tree: true, bush: true, cooldown: 8000, duration: 15000 },
    blue_whale: { tier: 14, biome: 'ocean', zones: ['water'], speed: { water: 1, mud: 0.5, land: 0.25 }, bush: true, cooldown: 5500, duration: 800 },
    mammoth: { tier: 14, biome: 'arctic', zones: ['land', 'water'], speed: { water: 0.8, mud: 0.5, land: 1 }, bush: true, cooldown: 6000, duration: 1250 },
    black_widow: { tier: 14, biome: 'desert', zones: ['land', 'mud'], speed: { water: 0.5, mud: 1, land: 1 }, hill: true, rock: true, tree: true, bush: true, cooldown: 8000, duration: Infinity, toggle: true },
    dragon: { tier: 15, biome: 'land', zones: ['land', 'water', 'mud', 'lava'], speed: { water: 1, mud: 1, land: 1 }, hill: true, rock: true, hover: true, bush: true, cooldown: 2000, duration: 0 },
    phoenix: { tier: 15, biome: 'volcano', zones: ['land', 'mud', 'lava'], speed: { water: 0.5, mud: 1, land: 1 }, hill: true, rock: true, hover: true, bush: true, resource: { type: 'lava', max: 100 }, cooldown: 9500, duration: 3000 },
    trex: { tier: 15, biome: 'land', zones: ['land', 'mud', 'hot'], speed: { water: 0.5, mud: 1, land: 1 }, bush: true, cooldown: 10000, duration: 5500, toggle: true },
    king_crab: { tier: 15, biome: 'ocean', zones: ['land', 'water'], speed: { water: 1, mud: 0.21, land: 0.42 }, hill: true, rock: true, bush: true, cooldown: 8000, duration: 450 },
    kraken: { tier: 15, biome: 'ocean', zones: ['water'], speed: { water: 1, mud: 0.5, land: 0.25 }, bush: true, cooldown: 10000, duration: 3500 },
    yeti: { tier: 15, biome: 'arctic', zones: ['land', 'cold'], speed: { water: 0.5, mud: 0.5, land: 1 }, hill: true, bush: true, cooldown: 8000, duration: Infinity, toggle: true, forms: ['default', 'aqua', 'forgotten_one'], rarities: [289, 10, 1], overrides: { '1': { rock: true }, '2': { zones: ['land', 'water', 'mud', 'cold'], speed: { water: 1, mud: 1, land: 1 }, rock: true, cooldown: 7000 } } },
    pterodactyl: { tier: 15, biome: 'desert', zones: ['land'], speed: { water: 0.5, mud: 0.5, land: 1 }, hill: true, rock: true, tree: true, bush: true, resource: { type: 'energy', max: 100 }, cooldown: 16000, duration: Infinity, toggle: true },
    dino_monster: { tier: 16, biome: 'land', zones: ['land', 'mud', 'hot'], speed: { water: 0.5, mud: 1, land: 1 }, hill: true, bush: true, cooldown: 12000, duration: 2500 },
    lava_monster: { tier: 16, biome: 'volcano', zones: ['land', 'mud', 'lava'], speed: { water: 0.5, mud: 1, land: 1 }, hill: true, rock: true, hover: true, bush: true, resource: { type: 'lava', max: 100 }, cooldown: 9000, duration: 4000 },
    sea_monster: { tier: 16, biome: 'ocean', zones: ['water'], speed: { water: 1, mud: 0.5, land: 0.25 }, bush: true, cooldown: 10000, duration: 4500 },
    ice_monster: { tier: 16, biome: 'arctic', zones: ['land'], speed: { water: 0.8, mud: 0.5, land: 1 }, hill: true, rock: true, bush: true, cooldown: 3000, duration: 0 },
    giant_scorpion: { tier: 16, biome: 'desert', zones: ['land', 'mud', 'lava'], speed: { water: 0.5, mud: 1, land: 1 }, hill: true, rock: true, bush: true, cooldown: 8000, duration: 2500 },
    black_dragon: { tier: 17, biome: 'volcano', zones: ['land', 'water', 'mud', 'lava', 'cold', 'hot'], speed: { water: 1, mud: 1, land: 1 }, hill: true, rock: true, hover: true, bush: true, resource: { type: 'lava', max: 100 }, cooldown: 2000, duration: 0 },
    king_dragon: { tier: 17, biome: 'volcano', zones: ['land', 'water', 'mud', 'lava', 'cold', 'hot'], speed: { water: 1, mud: 1, land: 1 }, hill: true, rock: true, hover: true, bush: true, resource: { type: 'lava', max: 125 }, cooldown: 4000, duration: 1000 },
  };

  // min/max: тиры съедобности из zb. bites: еда с полоской HP, её едят в несколько укусов.
  // eatTimeSec: время съедания. spotType: предпочтительный спот на карте (порядок ключей НЕ менять!).
  // Реальная экономика XP по Mope.io Wiki (порядок ключей FOODS = id протокола, не переставлять!).
  const FOODS = {
    water: { min: 1, max: Infinity, value: 4, eatTimeSec: 0.1, spotType: 'lakes' },
    berry: { min: 1, max: 8, value: 5, eatTimeSec: 0.22, spotType: 'land' },
    mushroom: { min: 4, max: 17, value: 14, eatTimeSec: 0.3, spotType: 'mud' },
    red_mushroom: { min: 6, max: 17, value: 240, eatTimeSec: 0.5, spotType: 'mud' },
    mushroom_bush: { min: 9, max: 17, value: 5200, bites: true, eatTimeSec: 2.2, spotType: 'mud' },
    ostrich_egg: { min: 5, max: 17, value: 900, bites: true, eatTimeSec: 1.6, spotType: 'desert' },
    golden_egg: { min: 3, max: 9, value: 420, bites: true, eatTimeSec: 1.4, spotType: 'lakes' },
    duck_egg: { min: 3, max: 9, value: 80, bites: true, eatTimeSec: 1.1, spotType: 'lakes' },
    flesh: { min: 1, max: Infinity, value: 2200, eatTimeSec: 0.4, spotType: 'land' },
    pepper: { min: 11, max: 17, value: 280, eatTimeSec: 0.35, spotType: 'desert' },
    carcass: { min: 1, max: Infinity, value: 3200, bites: true, eatTimeSec: 1.8, spotType: 'land' },
    coin: { min: 1, max: Infinity, value: 350, eatTimeSec: 0.25, spotType: 'land' },
    gem: { min: 1, max: Infinity, value: 900, bites: true, eatTimeSec: 1.4, spotType: 'land' },
    bone: { min: 11, max: Infinity, value: 650, eatTimeSec: 0.45, spotType: 'desert' },
    carrot: { min: 2, max: 17, value: 48, eatTimeSec: 0.3, spotType: 'mud' },
    banana: { min: 8, max: 17, value: 800, eatTimeSec: 0.35, spotType: 'land' },
    pear: { min: 5, max: 17, value: 1200, eatTimeSec: 0.35, spotType: 'land' },
    coconut: { min: 9, max: 17, value: 900, eatTimeSec: 0.4, spotType: 'ocean' },
    lilypad: { min: 5, max: 17, value: 140, eatTimeSec: 0.35, spotType: 'lakes' },
    beehive: { min: 10, max: 17, value: 20, bites: true, eatTimeSec: 25.0, spotType: 'land' }, // ловушка (100 ударов до T17)
    honeycomb: { min: 1, max: 17, value: 240, bites: true, eatTimeSec: 1.1, spotType: 'land' },
    starfish: { min: 4, max: 17, value: 75, eatTimeSec: 0.35, spotType: 'ocean' },
    sea_weed: { min: 2, max: 17, value: 14, eatTimeSec: 0.28, spotType: 'ocean' },
    kelp: { min: 6, max: 17, value: 520, eatTimeSec: 0.4, spotType: 'ocean' },
    clam: { min: 9, max: 17, value: 620, eatTimeSec: 0.5, spotType: 'ocean' },
    conch: { min: 9, max: 17, value: 14000, bites: true, eatTimeSec: 1.7, spotType: 'ocean' }, // с T9 по Wiki (6k-98k XP)
    cloud_berry: { min: 5, max: 17, value: 300, eatTimeSec: 0.35, spotType: 'arctic' },
    nut: { min: 7, max: 17, value: 1000, eatTimeSec: 0.35, spotType: 'arctic' },
    raspberry: { min: 3, max: 17, value: 38, eatTimeSec: 0.3, spotType: 'arctic' },
    aloevera: { min: 11, max: 17, value: 26000, bites: true, eatTimeSec: 2.0, spotType: 'desert' }, // 18k-36k XP + реген T11-14
    aloevera_leaf: { min: 5, max: 17, value: 320, eatTimeSec: 0.38, spotType: 'desert' },
    cactus: { min: 12, max: 17, value: 42000, bites: true, eatTimeSec: 2.4, spotType: 'desert' }, // 20k-60k+ XP (5 ударов)
    cactus_pear: { min: 3, max: 9, value: 45, eatTimeSec: 0.32, spotType: 'desert' },
    date: { min: 1, max: 9, value: 14, eatTimeSec: 0.28, spotType: 'desert' },
    mango: { min: 4, max: 17, value: 180, eatTimeSec: 0.35, spotType: 'desert' },
    melon: { min: 9, max: 17, value: 2100, bites: true, eatTimeSec: 1.5, spotType: 'desert' }, // Пустыня: оазисы/пески
    melon_slice: { min: 6, max: 17, value: 660, eatTimeSec: 0.35, spotType: 'desert' },
    orange: { min: 7, max: 17, value: 240, eatTimeSec: 0.35, spotType: 'desert' },
    watermelon: { min: 11, max: 17, value: 3200, eatTimeSec: 1.1, spotType: 'volcano' },
    watermelon_slice: { min: 6, max: 17, value: 500, eatTimeSec: 0.35, spotType: 'volcano' },
    cake_slice: { min: 10, max: 17, value: 1800, eatTimeSec: 0.6, spotType: 'land' },
    cake_crumb: { min: 1, max: 9, value: 30, eatTimeSec: 0.25, spotType: 'land' },
    cupcake: { min: 7, max: 17, value: 900, eatTimeSec: 0.4, spotType: 'land' },
    cookie: { min: 4, max: 17, value: 240, eatTimeSec: 0.35, spotType: 'land' },
    gift: { min: 12, max: 17, value: 6500, eatTimeSec: 0.8, spotType: 'land' },
  };

  // Матрица ценности AI-мобов и лёгких жертв для экономики XP/сек (по Mope.io Wiki).
  const AI_TARGETS = {
    duck: { minTier: 3, xpValue: 4500, eatTimeSec: 1.1, spotType: 'lakes' },
    baby_duck: { minTier: 3, xpValue: 320, eatTimeSec: 0.7, spotType: 'lakes' },
    angry_duck: { minTier: 8, xpValue: 7500, eatTimeSec: 1.5, spotType: 'lakes' },
    snail: { minTier: 9, xpValue: 6500, eatTimeSec: 1.3, spotType: 'ocean' },
    frog: { minTier: 8, xpValue: 2200, eatTimeSec: 1.0, spotType: 'lakes' },
    bee: { minTier: 7, xpValue: 1800, eatTimeSec: 0.9, spotType: 'land' }
  };

  // Тировое масштабирование XP по Mope.io Wiki (T1..T17).
  function getFoodXp(slug, tier = 1) {
    const f = FOODS[slug];
    if (!f) return 10;
    const t = Math.max(1, Number(tier) || 1);
    if (slug === 'cactus') return t >= 15 ? 65000 : t >= 14 ? 52000 : t >= 13 ? 42000 : 28000;
    if (slug === 'aloevera') return t >= 14 ? 34000 : t >= 12 ? 26000 : 18000;
    if (slug === 'conch') return t >= 14 ? 48000 : t >= 12 ? 26000 : t >= 10 ? 12000 : 6500;
    if (slug === 'mushroom_bush') return t >= 14 ? 9500 : t >= 11 ? 5800 : 3400;
    if (slug === 'flesh') return t >= 13 ? 38000 : t >= 11 ? 28000 : t >= 7 ? 2800 : t >= 3 ? 220 : 120;
    if (slug === 'carcass') return t >= 11 ? 12000 : 3000;
    if (slug === 'watermelon') return t >= 12 ? 4800 : 1400;
    if (slug === 'melon') return t >= 12 ? 3000 : 1600;
    if (slug === 'red_mushroom') return t >= 8 ? 300 : 150;
    if (slug === 'kelp') return t >= 9 ? 900 : 380;
    return f.value;
  }

  function getFoodMeta(slug, tier = 1) {
    const f = FOODS[slug];
    if (!f) return { minTier: 1, xpValue: 10, eatTimeSec: 0.35, spotType: 'land', bites: false };
    const t = Math.max(1, Number(tier) || 1);
    let eat = f.eatTimeSec || (f.bites ? 1.8 : 0.35);
    if (t >= 16 && (slug === 'mushroom_bush' || slug === 'conch' || slug === 'cactus')) eat = 0.55;
    else if (t >= 15 && slug === 'mushroom_bush') eat = 1.5;
    return {
      minTier: f.min,
      xpValue: getFoodXp(slug, t),
      eatTimeSec: eat,
      spotType: f.spotType || 'land',
      bites: Boolean(f.bites)
    };
  }

  function getAiTargetMeta(slug) {
    return AI_TARGETS[slug] || null;
  }

  // Профили лучших POI по биому и тиру (для макро-планировщика маршрутов).
  function getPoiProfile(homeBiome, tier) {
    const t = tier || 1;
    if (homeBiome === 'land' || homeBiome === 'volcano') {
      if (t <= 1) return [];
      if (t <= 5) return [{ group: 'mud', label: 'Грязь (морковь)', rate: 140 }];
      if (t <= 10) return [
        { group: 'lakes', label: 'Озеро (утки)', rate: 1400 },
        { group: 'mud', label: 'Грязь (грибы/кусты)', rate: 950 }
      ];
      return [
        { group: 'lakes', label: 'Озеро (утки)', rate: 2400 },
        { group: 'volcano', label: 'Вулкан (арбузы)', rate: 1600 }
      ];
    }
    if (homeBiome === 'ocean') {
      return [{ group: 'ocean_spots', label: t >= 9 ? 'Океан (раковины/улитки)' : 'Океан (ламинария)', rate: t >= 9 ? 3200 : 450 }];
    }
    if (homeBiome === 'arctic') {
      return [{ group: 'arctic_spots', label: t >= 9 ? 'Арктика (кусты/орехи)' : 'Арктика (озеро)', rate: t >= 9 ? 1400 : 420 }];
    }
    if (homeBiome === 'desert') {
      if (t <= 5) return [{ group: 'desert_spots', label: 'Пустыня (финики/манго)', rate: 220 }];
      if (t <= 10) return [{ group: 'desert_spots', label: 'Пустыня (оазис/дыни)', rate: 1500 }];
      return [{ group: 'desert_spots', label: 'Пустыня (Алоэ + Кактусы)', rate: 6500 }];
    }
    return [];
  }

  const TIER_XP = [0, 100, 400, 1000, 2000, 4000, 12000, 25000, 40000, 60000, 90000, 145000, 350000, 650000, 1000000, 5000000, 10000000];
  const NO_HUNT = new Set(['duck', 'baby_duck', 'angry_duck', 'snail', 'bee', 'frog']);
  const GIRAFFES = new Set(['giraffe', 'momaffie', 'girabie']);
  const FLYERS = new Set([
    'pigeon', 'macaw', 'toucan', 'snowy_owl', 'pelican', 'falcon', 'vulture', 'eagle',
    'dragon', 'phoenix', 'pterodactyl', 'lava_monster', 'black_dragon', 'king_dragon', 'bee'
  ]);

  // Алиасы названий еды (внешние клиенты / UI / тесты -> реальные ключи zb).
  const FOOD_ALIASES = {
    brown_mushroom: 'mushroom',
    arctic_berry: 'berry',
    cloudberry: 'cloud_berry',
    seaweed: 'sea_weed',
    arctic_nut: 'nut',
    blackberry: 'raspberry',
    meat: 'flesh',
    small_meat: 'flesh',
    medium_meat: 'flesh',
    large_meat: 'flesh',
    water_drop: 'water'
  };

  // Пресеты веток эволюции для спидран-фарма (M1).
  const EVOLUTION_PATHS = {
    desert_speedrun: [
      'kangaroo_rat', 'desert_chipmunk', 'meerkat', 'armadillo', 'gazelle',
      'fennec_fox', 'warthog', 'camel', 'rattle_snake', 'gobi_bear', 'hyena',
      'vulture', 'bison', 'komodo_dragon', 'black_widow', 'pterodactyl',
      'giant_scorpion', 'black_dragon', 'king_dragon'
    ],
    land_classic: [
      'mouse', 'rabbit', 'pig', 'mole', 'deer', 'fox', 'zebra', 'donkey',
      'cheetah', 'gorilla', 'bear', 'eagle', 'crocodile', 'rhinoceros',
      'hippopotamus', 'elephant', 'dragon'
    ],
    arctic_safe: [
      'chipmunk', 'lemming', 'arctic_hare', 'penguin', 'seal', 'reindeer',
      'arctic_fox', 'muskox', 'wolf', 'snow_leopard', 'walrus', 'polar_bear',
      'wolverine', 'sabertooth_tiger', 'mammoth', 'yeti', 'ice_monster'
    ],
    ocean_safe: [
      'shrimp', 'trout', 'crab', 'sea_horse', 'squid', 'jellyfish', 'turtle',
      'stingray', 'pufferfish', 'pelican', 'swordfish', 'octopus', 'shark',
      'orca', 'blue_whale', 'kraken', 'sea_monster'
    ],
    desert_safe: [
      'kangaroo_rat', 'desert_chipmunk', 'meerkat', 'armadillo', 'gazelle',
      'fennec_fox', 'warthog', 'camel', 'rattle_snake', 'gobi_bear', 'hyena',
      'vulture', 'bison', 'komodo_dragon', 'black_widow', 'pterodactyl', 'giant_scorpion'
    ],
    biome_auto: []
  };

  const ADAPTIVE_TACTICS = {
    chains: {
      desert: ['kangaroo_rat', 'desert_chipmunk', 'meerkat', 'armadillo', 'gazelle', 'fennec_fox', 'warthog', 'camel', 'bison', 'komodo_dragon', 'elephant', 'black_dragon'],
      land: ['mouse', 'rabbit', 'pig', 'deer', 'fox', 'zebra', 'cheetah', 'bear', 'eagle', 'rhinoceros', 'elephant', 'dragon'],
      arctic: ['chipmunk', 'lemming', 'arctic_hare', 'penguin', 'reindeer', 'arctic_fox', 'wolf', 'polar_bear', 'mammoth', 'yeti'],
      ocean: ['shrimp', 'trout', 'crab', 'squid', 'turtle', 'swordfish', 'shark', 'orca', 'blue_whale', 'kraken']
    },
    foods: {
      bison: ['aloevera', 'aloevera_leaf', 'cactus', 'cactus_small'],
      elephant: ['frog', 'flesh', 'cactus'],
      ocean: ['duck', 'angry_duck', 'snail'],
      low: ['berry', 'mushroom', 'aloevera', 'bee']
    }
  };

  // Единые цепочки для селектора targetBiome (auto / arctic / land / ocean / desert).
  const TARGET_BIOME_PATHS = {
    auto: EVOLUTION_PATHS.land_classic,
    arctic: EVOLUTION_PATHS.arctic_safe,
    land: EVOLUTION_PATHS.land_classic,
    ocean: EVOLUTION_PATHS.ocean_safe,
    desert: EVOLUTION_PATHS.desert_safe
  };

  const cache = new Map();

  // Свойства животного с учётом подвида. Аналог om() из клиента.
  function traits(species, subspecies = 0) {
    const key = `${species}:${subspecies}`;
    let t = cache.get(key);
    if (t) return t;
    const base = ANIMALS[species] || ANIMALS.mouse;
    const merged = { ...base, ...base.overrides?.[subspecies] };
    t = {
      tier: merged.tier,
      // Лавовые животные считают домом вулкан (так же делает подсказка wrong-biome в клиенте).
      home: merged.resource?.type === 'lava' ? 'volcano' : merged.biome,
      zones: new Set(merged.zones),
      speed: merged.speed,
      hill: Boolean(merged.hill),
      rock: Boolean(merged.rock),
      tree: Boolean(merged.tree),
      hover: Boolean(merged.hover),
      bush: Boolean(merged.bush),
      resource: merged.resource || { type: 'water', max: 100 },
      cooldown: merged.cooldown || 0,
      duration: merged.duration || 0,
      toggle: Boolean(merged.toggle),
      boostCooldown: merged.boostCooldown ?? 1500
    };
    cache.set(key, t);
    return t;
  }

  function biomeAt(x, y) {
    if (y < BIOME_RECTS.arctic.y1) return 'arctic';
    if (y > BIOME_RECTS.desert.y0) return 'desert';
    return x >= BIOME_RECTS.land.x0 && x <= BIOME_RECTS.land.x1 ? 'land' : 'ocean';
  }

  // 0: свой биом, 0.3: терпимо, 1: чужой, животное там страдает.
  function biomeHostility(t, biome) {
    if (biome === t.home) return 0;
    if (biome === 'ocean') return t.home === 'ocean' ? 0 : (t.zones.has('water') && t.home !== 'land' ? 0.3 : 1);
    if (biome === 'volcano') return t.zones.has('lava') || t.zones.has('hot') ? 0 : 1;
    if (!t.zones.has('land')) return 1;
    if (biome === 'arctic') return t.zones.has('cold') ? 0 : 1;
    if (biome === 'desert') return t.zones.has('hot') ? 0 : 1;
    return t.home === 'volcano' ? 0 : 0.3;
  }

  function isBiomeSafe(t, biome) {
    return biomeHostility(t, biome) === 0;
  }

  function allowedBiomes(t) {
    const out = [t.home === 'volcano' ? 'land' : t.home];
    if (t.home !== 'arctic' && t.zones.has('cold') && !out.includes('arctic')) out.push('arctic');
    if (t.home !== 'desert' && t.zones.has('hot') && !out.includes('desert')) out.push('desert');
    if (t.home === 'volcano' && !out.includes('land')) out.push('land');
    return out;
  }

  function foodEdible(species, tier) {
    const slug = FOOD_ALIASES[species] || species;
    const f = FOODS[slug];
    return Boolean(f) && tier >= f.min && tier <= f.max;
  }

  // Строгая клиентская проверка съедобности (zb + переопределения ei(e) из BUM2pg4Z.js).
  function canEatFood(selfSpecies, selfTier, foodType, meta) {
    const tier = Number(selfTier) || 1;
    const raw = String(foodType || '').toLowerCase();
    const slug = FOOD_ALIASES[raw] || raw;
    const f = FOODS[slug];
    if (!f) return false;
    if (tier < f.min || tier > f.max) return false;

    // Алиасы мяса по размеру (small/medium/large)
    if (raw === 'medium_meat' && tier < 6) return false;
    if (raw === 'large_meat' && tier < 11) return false;

    if (slug === 'water') {
      const t = selfSpecies ? traits(selfSpecies) : null;
      return !t || t.resource.type === 'water';
    }
    if (slug === 'ostrich_egg') return tier !== 13;
    if (slug === 'flesh' && meta) {
      if (meta.droppedById && meta.selfId && String(meta.droppedById) === String(meta.selfId)) return false;
      if (meta.foodSub === 1 && tier < 6) return false;
      if (meta.foodSub === 2 && tier < 11) return false;
    }
    return true;
  }

  // Флаги мобильности по террейну из BUM2pg4Z.js (comfortZones / terrainSpeedComfort / hover).
  function getMobility(species, subspecies = 0) {
    const t = traits(species, subspecies);
    const sp = String(species || '').toLowerCase();
    return {
      waterFast: t.zones.has('water') || (t.speed?.water || 0) >= 0.85,
      mudFast: t.zones.has('mud') || (t.speed?.mud || 0) >= 0.78,
      canFly: Boolean(t.hover || FLYERS.has(sp)),
      climbsHills: Boolean(t.hill),
      climbsRocks: Boolean(t.rock),
      climbsTrees: Boolean(t.tree),
      lavaSafe: t.zones.has('lava'),
      nativeBiome: t.home
    };
  }

  // Zs() из клиента: может ли pred съесть prey.
  function canEatAnimal(pred, prey) {
    if (pred.tier <= prey.tier || NO_HUNT.has(pred.species)) return false;
    if (GIRAFFES.has(pred.species) && GIRAFFES.has(prey.species)) return false;
    return prey.tier >= Math.floor((pred.tier - 1) / 2 - 0.5);
  }

  // Редкость формы: доля веса подвида. null, если это обычная форма.
  function rarity(species, subspecies) {
    if (!(subspecies > 0)) return null;
    const a = ANIMALS[species];
    const form = a?.forms?.[subspecies];
    if (!form || form === 'default') return null;
    const total = (a.rarities || []).reduce((s, v) => s + v, 0);
    const weight = a.rarities?.[subspecies] || 0;
    return { form, chance: total > 0 && weight > 0 ? weight / total : 0 };
  }

  // Русские названия для подписей на экране. Нет перевода: показываем исходное имя.
  const RU = {
    mouse: 'мышь', shrimp: 'креветка', chipmunk: 'бурундук', kangaroo_rat: 'тушканчик', lemming: 'лемминг',
    rabbit: 'кролик', pigeon: 'голубь', trout: 'форель', arctic_hare: 'заяц-беляк',
    desert_chipmunk: 'пустынный бурундук', mole: 'крот', chicken: 'курица', crab: 'краб', penguin: 'пингвин',
    meerkat: 'сурикат', pig: 'свинья', woodpecker: 'дятел', baby_duck: 'утёнок', sea_horse: 'морской конёк',
    seal: 'тюлень', armadillo: 'броненосец', deer: 'олень', flamingo: 'фламинго', squid: 'кальмар',
    reindeer: 'северный олень', gazelle: 'газель', hedgehog: 'ёж', fox: 'лиса', peacock: 'павлин',
    jellyfish: 'медуза', arctic_fox: 'песец', fennec_fox: 'фенек', zebra: 'зебра', donkey: 'осёл', macaw: 'ара',
    turtle: 'черепаха', muskox: 'овцебык', warthog: 'бородавочник', angry_duck: 'злая утка', duck: 'утка',
    frog: 'лягушка', bee: 'пчела', cobra: 'кобра', giraffe: 'жираф', stingray: 'скат', snail: 'улитка',
    snowy_owl: 'полярная сова', walrus: 'морж', camel: 'верблюд', cheetah: 'гепард', gorilla: 'горилла',
    toucan: 'тукан', pufferfish: 'рыба-фугу', snow_leopard: 'снежный барс', rattle_snake: 'гремучая змея',
    bear: 'медведь', tiger: 'тигр', pelican: 'пеликан', swordfish: 'рыба-меч', wolf: 'волк', hyena: 'гиена',
    gobi_bear: 'гобийский медведь', crocodile: 'крокодил', lion: 'лев', falcon: 'сокол', octopus: 'осьминог',
    polar_bear: 'белый медведь', vulture: 'гриф', rhinoceros: 'носорог', eagle: 'орёл', shark: 'акула',
    markhor: 'мархур', wolverine: 'росомаха', bison: 'бизон', hippopotamus: 'бегемот', boa: 'удав', ostrich: 'страус',
    ostrich_baby: 'страусёнок', orca: 'косатка', sabertooth_tiger: 'саблезубый тигр', komodo_dragon: 'варан',
    elephant: 'слон', cassowary: 'казуар', giant_spider: 'гигантский паук', blue_whale: 'синий кит',
    mammoth: 'мамонт', black_widow: 'чёрная вдова', dragon: 'дракон', phoenix: 'феникс', trex: 'тираннозавр',
    king_crab: 'королевский краб', kraken: 'кракен', yeti: 'йети', pterodactyl: 'птеродактиль',
    dino_monster: 'дино-монстр', lava_monster: 'лавовый монстр', sea_monster: 'морской монстр',
    ice_monster: 'ледяной монстр', giant_scorpion: 'гигантский скорпион', black_dragon: 'чёрный дракон',
    king_dragon: 'король драконов', water: 'вода', berry: 'ягоды', mushroom: 'грибы', red_mushroom: 'красные грибы',
    mushroom_bush: 'грибной куст', ostrich_egg: 'страусиное яйцо', golden_egg: 'золотое яйцо',
    duck_egg: 'утиное яйцо', flesh: 'мясо', pepper: 'перец', carcass: 'туша', coin: 'монета', gem: 'самоцвет',
    bone: 'кость', carrot: 'морковь', banana: 'бананы', pear: 'груши', coconut: 'кокосы', lilypad: 'кувшинки',
    beehive: 'улей', honeycomb: 'соты', starfish: 'морские звёзды', sea_weed: 'водоросли', kelp: 'ламинария',
    clam: 'моллюски', conch: 'раковина', cloud_berry: 'морошка', nut: 'орехи', raspberry: 'малина', aloevera: 'алоэ',
    aloevera_leaf: 'лист алоэ', cactus: 'кактус', cactus_small: 'малый кактус', cactus_pear: 'плоды кактуса',
    date: 'финики', mango: 'манго', melon: 'дыня', melon_slice: 'ломтик дыни', orange: 'апельсины',
    watermelon: 'арбуз', watermelon_slice: 'ломтик арбуза', cake_slice: 'кусок торта', cake_crumb: 'крошки торта',
    cupcake: 'кексы', cookie: 'печенье', gift: 'подарок', flytrap_head: 'мухоловка', flytrap: 'мухоловка',
    puddle: 'лужа', lake: 'озеро', river: 'река', drop: 'капля воды', hill: 'холм', rock: 'скала', tree: 'дерево'
  };
  const ru = (slug) => RU[slug] || String(slug || '').replaceAll('_', ' ');

  const title = (slug) => slug.split('_').map((w) => (w ? w[0].toUpperCase() + w.slice(1) : '')).join(' ');

  return {
    MAP, BIOMES, BIOME_RECTS, LAVA_PUDDLE, ANIMALS, FOODS, AI_TARGETS, EVOLUTION_PATHS, ADAPTIVE_TACTICS, TARGET_BIOME_PATHS, TIER_XP,
    ANIMAL_IDS: Object.keys(ANIMALS),
    FOOD_IDS: Object.keys(FOODS),
    traits, getMobility, biomeAt, biomeHostility, isBiomeSafe, allowedBiomes,
    getFoodXp, getFoodMeta, getAiTargetMeta, getPoiProfile,
    foodEdible, canEatFood, canEatAnimal, rarity, title, ru
  };
})();
