#!/usr/bin/env node
/* Cross-check the referee (score.js) against the independent numpy checker (tools/verify_stl.py).

   node tests/bench/crosscheck.js file.stl [more.stl ...]
   node tests/bench/crosscheck.js --dir tests/bench/results/baseline-default [--max-tris 20000] [--limit 60]

   For every file both checkers run and the shared metrics are compared:
   open edges, non-manifold edges, same-direction edges, zero-area triangles, shells, volume
   and crossing triangle pairs. Volume is only compared for closed, consistently oriented meshes (otherwise it
   depends on the origin). score.js also tests pairs that share one vertex (verify_stl.py skips every pair that
   shares a vertex), so its crossing count may be higher; it must never be lower. Exit code 1 on any disagreement.
   Needs python3 with numpy.
*/
'use strict';
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const S = require('./score.js');

const args = process.argv.slice(2);
const opt = (k, d) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : d; };
let files = args.filter((a, i) => !a.startsWith('--') && !(i > 0 && args[i - 1].startsWith('--')));
if (opt('--dir')) {
  const maxT = +opt('--max-tris', 20000), lim = +opt('--limit', 60);
  files = fs.readdirSync(opt('--dir')).filter((f) => f.endsWith('.stl')).map((f) => path.join(opt('--dir'), f))
    .filter((f) => { const n = (fs.statSync(f).size - 84) / 50; return n > 0 && n <= maxT; }).slice(0, lim);
}
if (!files.length) { console.error('usage: node tests/bench/crosscheck.js file.stl ... | --dir DIR'); process.exit(2); }
const verify = path.join(__dirname, '..', '..', 'tools', 'verify_stl.py');
let bad = 0;
for (const f of files) {
  let py;
  try { py = execFileSync('python3', ['-I', verify, f], { encoding: 'utf8', maxBuffer: 1 << 26 }); } catch (e) { py = e.stdout || ''; }
  const v = {}; for (const l of py.split('\n')) { const m = /^\s+(\w+): (.*)$/.exec(l); if (m) v[m[1]] = m[2]; }
  if (v.triangles === undefined) { console.log(`SKIP ${f}: verify_stl.py gave no result`); continue; }
  const s = S.scoreMesh(S.readSTL(fs.readFileSync(f)).tris);
  const diffs = [];
  const eq = (name, a, b) => { if (a !== b) diffs.push(`${name} score=${a} verify=${b}`); };
  eq('triangles', s.triangles, +v.triangles);
  eq('openEdges', s.openEdges, +v.open_edges);
  eq('nonManifoldEdges', s.nonManifoldEdges, +v.non_manifold_edges);
  eq('sameDirEdges', s.sameDirEdges, +v.same_direction_edges);
  eq('degenerateFaces', s.degenerateFaces, +v.zero_area_triangles);
  eq('shells', s.shells, +v.shells);
  if (s.oriented) { const pv = +v.volume; if (Math.abs(s.volume - pv) > Math.max(1e-4 * Math.abs(pv), 1e-4)) diffs.push(`volume score=${s.volume} verify=${pv}`); }
  if (s.selfIntersections < +v.penetrating_pairs) diffs.push(`crossings score=${s.selfIntersections} < verify=${v.penetrating_pairs}`);
  const note = s.selfIntersections > +v.penetrating_pairs ? ` (score.js finds ${s.selfIntersections - v.penetrating_pairs} more crossing pairs that share a vertex)` : '';
  if (diffs.length) bad++;
  console.log(`${diffs.length ? 'DIFF' : 'ok  '} ${path.basename(f)} tris=${s.triangles} open=${s.openEdges} nm=${s.nonManifoldEdges} si=${s.selfIntersections}/${v.penetrating_pairs}${note}${diffs.length ? '\n     ' + diffs.join('\n     ') : ''}`);
}
console.log(`\n${files.length} files, ${bad} with disagreements`);
process.exit(bad ? 1 : 0);
