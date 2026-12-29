// Сжатая копия одного боя без ников и id: node mope-solver/make-fixture.js --file fights-xxx.json --arena 4806
'use strict';
const fs = require('fs'); const path = require('path');
const { loadFights, argValue } = require('./lib.js');
const arena = argValue('arena', '4806');
const f = loadFights().filter((x) => x.arenaId === arena).sort((a, b) => b.frames.length - a.frames.length)[0];
const ent = (e) => ({ x: e.x, y: e.y, angle: e.angle, angularVel: e.angularVel, radius: e.radius, hp: e.hp, water: e.water, boosting: e.boosting, biteCombo: e.biteCombo });
const out = { fights: [{ id: arena, arenaId: arena, isSelf: f.isSelf, p1Meta: { species: f.p1Meta.species }, p2Meta: { species: f.p2Meta.species },
  frames: f.frames.map((x) => ({ t: x.t, arena: x.arena, p1: ent(x.p1), p2: ent(x.p2) })) }] };
fs.writeFileSync(path.join(__dirname, `fights-${arena}-fixture.json`), JSON.stringify(out));
