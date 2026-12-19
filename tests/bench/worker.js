/* One benchmark job, run in its own process by run.js (forked with an IPC channel).

   Receives { engine, input, output, options, cacheDir, samples, truth } and sends
     { phase: 'repaired', ms, engine: {...} }   right after the engine returns (run.js stops the repair clock here)
     { phase: 'scored', score, inputProfile }   after the independent referee has scored the output
     { phase: 'error', error }                  if the engine throws
*/
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const S = require('./score.js');

process.on('message', (job) => {
  let out;
  try { out = run(job); } catch (e) { process.send({ phase: 'error', error: String(e && e.stack || e) }, () => process.exit(3)); return; }
  process.send({ phase: 'scored', score: out.score, inputProfile: out.inputProfile }, () => process.exit(0));
});

function run(job) {
  const buf = fs.readFileSync(job.input);
  // ---------------------------------------------------------------- engine (the only engine code used here)
  const E = require(path.resolve(job.engine));
  const t0 = process.hrtime.bigint();
  let r, engineError = null;
  try {
    const parsed = E.parseSTL(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength), path.basename(job.input));
    r = E.repair(parsed, job.options);
  } catch (e) { engineError = e; }
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  if (engineError) throw engineError;
  const s = r.repaired;
  const stl = Buffer.from(E.exportBinarySTL(s.V, s.F, s.nf, 'bench'));
  fs.mkdirSync(path.dirname(job.output), { recursive: true });
  fs.writeFileSync(job.output, stl);
  const a = r.after;
  const engineInfo = {
    printable: !!a.printable, selfIntersections: a.selfIntersections, shells: a.shells, naked: a.nakedEdges, nonManifold: a.nonManifoldEdges,
    volume: a.stats && a.stats.volume, triangles: a.stats && a.stats.triangles, mergeSkipped: r.mergeSkipped ? (r.mergeSkipped.reason || String(r.mergeSkipped)) : null,
    log: (r.log || []).map((l) => l.t),
  };
  process.send({ phase: 'repaired', ms, engine: engineInfo });

  // ---------------------------------------------------------------- referee (independent code only)
  const inTris = S.readSTL(buf).tris;
  const outTris = S.readSTL(stl).tris;
  const hash = crypto.createHash('sha256').update(buf).digest('hex');
  let prof = null; const cacheFile = job.cacheDir && path.join(job.cacheDir, `input-${hash}-v${S.VERSION}.json`);
  if (cacheFile && fs.existsSync(cacheFile)) { try { prof = JSON.parse(fs.readFileSync(cacheFile, 'utf8')); } catch (e) { prof = null; } }
  if (!prof) {
    prof = S.inputProfile(inTris, { rays: 200 }); prof.sha256 = hash;
    if (cacheFile) { fs.mkdirSync(job.cacheDir, { recursive: true }); fs.writeFileSync(cacheFile + '.' + process.pid, JSON.stringify(prof)); fs.renameSync(cacheFile + '.' + process.pid, cacheFile); }
  }
  // ground truth: given (fuzz cases), or derived from the input when the input itself is unambiguous
  const t = Object.assign({}, job.truth || {});
  if (t.volume == null && !job.fill) {
    if (prof.clean) { t.volume = prof.volume; t.shells = prof.shells; t.source = 'input (clean solid)'; }
    else if (prof.closed && prof.sameDirEdges === 0 && prof.volume > 0 && prof.duplicateFaces === 0) { t.volume = prof.rayVolumeWinding; t.source = 'input (closed and oriented: union by winding rule, estimate)'; }
  }
  const score = S.scoreMesh(outTris, {
    input: inTris, samples: job.samples, truthVolume: t.volume, truthShells: t.shells,
    inputVolume: prof.estimatedVolume, inputSolid: prof.clean ? inTris : null,
  });
  score.truth = t;
  return { score, inputProfile: summary(prof) };
}

function summary(p) {
  const k = ['nestingValid', 'triangles', 'closed', 'oriented', 'manifold', 'openEdges', 'nonManifoldEdges', 'nonManifoldVertices', 'sameDirEdges', 'duplicateFaces', 'degenerateFaces', 'shells', 'selfIntersections', 'coplanarOverlaps', 'volume', 'clean', 'estimatedVolume', 'estimatedVolumeMethod', 'rayVolumeParity', 'rayVolumeWinding'];
  const o = {}; for (const x of k) o[x] = p[x]; return o;
}
