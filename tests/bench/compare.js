#!/usr/bin/env node
/* Compare two benchmark result files: per-file improvements and regressions, then a summary.

   node tests/bench/compare.js results/A.json results/B.json [--all] [--slow-factor 1.25] [--slow-min-ms 2000] [--ignore-time]

   A is the reference (e.g. the baseline), B the candidate. Exit code 1 if B has any regression.

   A case REGRESSES when any of these holds (thresholds are the constants in THRESHOLDS below):
   - status: A finished, B crashed, timed out, failed to score, or is missing
   - closed / manifold / oriented / positive volume / clean: true in A, false in B
   - selfIntersections, coplanarOverlaps, degenerateFaces, openEdges, nonManifoldEdges: B > A (any increase)
   - volume error vs ground truth: |errB| > |errA| + max(volumeTol, 3 * truth sigma)
   - shells vs ground truth: |shellsB - truth| > |shellsA - truth|
   - material lost (clean inputs): lostB > lostA + materialTol
   - surface deviation (p99, either direction, fraction of the input diagonal):
       devB > devA + max(deviationAbs, deviationRel * devA)
   - runtime: msB > slowFactor * msA and msB - msA > slowMinMs (skipped with --ignore-time)
   An IMPROVEMENT is the mirror image of each rule. A case can both improve and regress (different metrics).
*/
'use strict';
const fs = require('fs');

const THRESHOLDS = {
  volumeTol: 0.002,      // 0.2 percentage points of relative volume error
  materialTol: 0.002,    // 0.2 % of the input volume
  deviationAbs: 0.002,   // 0.2 % of the input bounding-box diagonal
  deviationRel: 0.5,     // or 50 % worse, whichever is larger
  slowFactor: 1.25,
  slowMinMs: 2000,       // runtime differences below 2 s are noise on a shared machine
};

const args = process.argv.slice(2);
const files = args.filter((a, i) => !a.startsWith('--') && !(i > 0 && /^--(slow-factor|slow-min-ms)$/.test(args[i - 1])));
const opt = (k, d) => { const i = args.indexOf(k); return i >= 0 ? +args[i + 1] : d; };
THRESHOLDS.slowFactor = opt('--slow-factor', THRESHOLDS.slowFactor);
THRESHOLDS.slowMinMs = opt('--slow-min-ms', THRESHOLDS.slowMinMs);
if (files.length !== 2) { console.error('usage: node tests/bench/compare.js A.json B.json [--all] [--slow-factor 1.25] [--slow-min-ms 2000]'); process.exit(2); }
const [A, B] = files.map((f) => JSON.parse(fs.readFileSync(f, 'utf8')));
if (A.meta.loadAvgMean != null && B.meta.loadAvgMean != null && Math.abs(A.meta.loadAvgMean - B.meta.loadAvgMean) > 0.5 * Math.min(A.meta.loadAvgMean, B.meta.loadAvgMean) + 0.5)
  console.log(`WARNING: the machine load differed between the runs (mean load average ${A.meta.loadAvgMean} vs ${B.meta.loadAvgMean}); runtime comparisons are unreliable.\n`);
if (A.meta.workers !== B.meta.workers) console.log(`WARNING: different worker counts (${A.meta.workers} vs ${B.meta.workers}); runtime comparisons are unreliable.\n`);
if (JSON.stringify(A.meta.options) !== JSON.stringify(B.meta.options)) console.log(`WARNING: engine options differ: ${JSON.stringify(A.meta.options)} vs ${JSON.stringify(B.meta.options)}\n`);

const byId = (R) => new Map(R.results.map((r) => [r.id, r]));
const mA = byId(A), mB = byId(B);
const ids = [...new Set([...mA.keys(), ...mB.keys()])].sort();

const pct = (x) => (x * 100).toFixed(2) + '%';
function compareOne(a, b) {
  const reg = [], imp = [];
  if (!a) return { reg, imp: [], note: 'new case (not in A)' };
  if (!b) { reg.push('missing in B'); return { reg, imp }; }
  if (a.status === 'ok' && b.status !== 'ok') { reg.push(`${b.status}${b.error ? ': ' + b.error.split('\n')[0].slice(0, 80) : ''}`); return { reg, imp }; }
  if (a.status !== 'ok' && b.status === 'ok') imp.push(`${a.status} fixed`);
  if (a.status !== 'ok' || b.status !== 'ok') return { reg, imp };
  const sa = a.score, sb = b.score;
  for (const k of ['closed', 'manifold', 'oriented', 'clean']) {
    if (sa[k] && !sb[k]) reg.push(`no longer ${k}`); else if (!sa[k] && sb[k]) imp.push(`now ${k}`);
  }
  if (sa.volume > 0 && !(sb.volume > 0)) reg.push('volume no longer positive'); else if (!(sa.volume > 0) && sb.volume > 0) imp.push('volume now positive');
  for (const k of ['selfIntersections', 'coplanarOverlaps', 'degenerateFaces', 'openEdges', 'nonManifoldEdges', 'nonManifoldVertices']) {
    if (sb[k] > sa[k]) reg.push(`${k} ${sa[k]} -> ${sb[k]}`); else if (sb[k] < sa[k]) imp.push(`${k} ${sa[k]} -> ${sb[k]}`);
  }
  if (sa.volumeError != null && sb.volumeError != null) {
    const sig = sb.truth && sb.truth.volumeSigma && sb.truth.volume ? sb.truth.volumeSigma / sb.truth.volume : 0;
    const tol = Math.max(THRESHOLDS.volumeTol, 3 * sig);
    if (Math.abs(sb.volumeError) > Math.abs(sa.volumeError) + tol) reg.push(`volume error ${pct(sa.volumeError)} -> ${pct(sb.volumeError)}`);
    else if (Math.abs(sb.volumeError) < Math.abs(sa.volumeError) - tol) imp.push(`volume error ${pct(sa.volumeError)} -> ${pct(sb.volumeError)}`);
  }
  const ts = sb.truth && sb.truth.shells;
  if (ts != null) {
    const da = Math.abs(sa.shells - ts), db = Math.abs(sb.shells - ts);
    if (db > da) reg.push(`shells ${sa.shells} -> ${sb.shells} (truth ${ts})`); else if (db < da) imp.push(`shells ${sa.shells} -> ${sb.shells} (truth ${ts})`);
  }
  if (sa.materialLost != null && sb.materialLost != null) {
    if (sb.materialLost > sa.materialLost + THRESHOLDS.materialTol) reg.push(`material lost ${pct(sa.materialLost)} -> ${pct(sb.materialLost)}`);
    else if (sb.materialLost < sa.materialLost - THRESHOLDS.materialTol) imp.push(`material lost ${pct(sa.materialLost)} -> ${pct(sb.materialLost)}`);
  }
  for (const dir of ['outToIn', 'inToOut']) {
    const da = sa.deviation && sa.deviation[dir], db = sb.deviation && sb.deviation[dir];
    if (!da || !db) continue;
    const tolUp = Math.max(THRESHOLDS.deviationAbs, THRESHOLDS.deviationRel * da.p99), tolDown = Math.max(THRESHOLDS.deviationAbs, THRESHOLDS.deviationRel * db.p99);
    if (db.p99 > da.p99 + tolUp) reg.push(`deviation ${dir} p99 ${pct(da.p99)} -> ${pct(db.p99)}`);
    else if (db.p99 < da.p99 - tolDown) imp.push(`deviation ${dir} p99 ${pct(da.p99)} -> ${pct(db.p99)}`);
  }
  if (args.includes('--ignore-time')) return { reg, imp };
  if (b.ms > THRESHOLDS.slowFactor * a.ms && b.ms - a.ms > THRESHOLDS.slowMinMs) reg.push(`slower ${(a.ms / 1000).toFixed(1)}s -> ${(b.ms / 1000).toFixed(1)}s`);
  else if (a.ms > THRESHOLDS.slowFactor * b.ms && a.ms - b.ms > THRESHOLDS.slowMinMs) imp.push(`faster ${(a.ms / 1000).toFixed(1)}s -> ${(b.ms / 1000).toFixed(1)}s`);
  return { reg, imp };
}

let nReg = 0, nImp = 0, nSame = 0; const out = [];
for (const id of ids) {
  const c = compareOne(mA.get(id), mB.get(id));
  if (c.reg.length) nReg++; if (c.imp.length) nImp++; if (!c.reg.length && !c.imp.length) nSame++;
  if (c.reg.length || c.imp.length || c.note || args.includes('--all')) out.push({ id, c });
}
const w = Math.max(10, ...out.map((o) => o.id.length));
for (const { id, c } of out) {
  const tag = c.reg.length ? 'REGRESSION ' : c.imp.length ? 'improved   ' : c.note ? 'note       ' : 'same       ';
  console.log(`${tag} ${id.padEnd(w)}  ${[...c.reg.map((x) => '- ' + x), ...c.imp.map((x) => '+ ' + x), ...(c.note ? [c.note] : [])].join('; ')}`);
}
const summ = (R) => { const ok = R.results.filter((r) => r.status === 'ok'); return { n: R.results.length, clean: ok.filter((r) => r.score.clean).length, fail: R.results.length - ok.length, ms: R.results.reduce((s, r) => s + (r.ms || 0), 0) }; };
const sA = summ(A), sB = summ(B);
console.log(`\nA ${A.meta.label}: ${sA.clean}/${sA.n} clean, ${sA.fail} crash/timeout, engine time ${(sA.ms / 1000).toFixed(0)} s`);
console.log(`B ${B.meta.label}: ${sB.clean}/${sB.n} clean, ${sB.fail} crash/timeout, engine time ${(sB.ms / 1000).toFixed(0)} s`);
console.log(`${ids.length} cases: ${nReg} with regressions, ${nImp} with improvements, ${nSame} unchanged`);
console.log(nReg ? 'RESULT: REGRESSIONS FOUND' : 'RESULT: no regressions');
process.exit(nReg ? 1 : 0);
