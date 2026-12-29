// Web Worker для расчёта 1v1 Arena Solver вне основного потока UI.
'use strict';

if (typeof importScripts === 'function' && !globalThis.MopeArenaSolver) {
  importScripts('core/arena-physics.js', 'core/predictor.js', 'core/arena-solver.js');
}

self.addEventListener('message', (e) => {
  const msg = e.data;
  if (!msg || msg.type !== 'solve') return;
  try {
    const res = globalThis.MopeArenaSolver.solve(msg.state, msg.options);
    self.postMessage({ type: 'result', id: msg.id, result: res });
  } catch (err) {
    self.postMessage({ type: 'error', id: msg.id, error: String(err?.message || err) });
  }
});
