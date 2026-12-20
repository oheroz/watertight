#!/usr/bin/env node
/* Run the repair engine over the benchmark corpus and fuzz cases and score every output with the referee.

   node tests/bench/run.js --label NAME [options]

   --label NAME        results go to tests/bench/results/NAME.json (outputs in tests/bench/results/NAME/)
   --preset P          default | fill  (fill = Fill interior hollows at a 1 % gap: { fillHollows: 0.01 })
   --options JSON      engine options merged over the preset, e.g. '{"mergeTimeLimit":60}'
   --engine FILE       engine module to test (default src/engine.js); lets you benchmark another checkout
   --set S             corpus | fuzz | all (default all)
   --quick             the quick subset (corpus entries marked quick, every 5th fuzz case): about 5 minutes
   --only TEXT         only cases whose id contains TEXT (repeatable, comma separated)
   --workers N         parallel jobs (default 3)
   --timeout S         per-file repair time limit in seconds (default 300); scoring has its own limit (600 s)
   --samples N         surface deviation sample points per direction (default 20000)
   --no-outputs        delete repaired STL files after scoring

   Data must be prepared first: node tests/bench/fetch.js && node tests/bench/fuzz.js
*/
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { fork, execFileSync } = require('child_process');

const args = process.argv.slice(2);
const opt = (k, d) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : d; };
const multi = (k) => { const out = []; args.forEach((a, i) => { if (a === k && args[i + 1]) out.push(...args[i + 1].split(',')); }); return out; };
if (args.includes('-h') || args.includes('--help')) { console.log(fs.readFileSync(__filename, 'utf8').split('\n').slice(1, 20).join('\n')); process.exit(0); }

const ROOT = path.resolve(__dirname, '..', '..');
const label = opt('--label', 'run');
const preset = opt('--preset', 'default');
const PRESETS = { default: {}, fill: { fillHollows: 0.01 } };
if (!PRESETS[preset]) { console.error('unknown preset ' + preset); process.exit(1); }
const options = Object.assign({}, PRESETS[preset], JSON.parse(opt('--options', '{}')));
const fill = options.fillHollows > 0;
const engine = path.resolve(opt('--engine', path.join(ROOT, 'src', 'engine.js')));
const set = opt('--set', 'all'), quick = args.includes('--quick'), only = multi('--only');
const workers = Math.max(1, +opt('--workers', 3)), timeout = +opt('--timeout', 300), samples = +opt('--samples', 20000);
const keepOutputs = !args.includes('--no-outputs');
const RES = path.join(__dirname, 'results'), OUT = path.join(RES, label), CACHE = path.join(RES, '.cache');
fs.mkdirSync(OUT, { recursive: true });

/* ------------------------------------------------------------------ jobs */
const jobs = [];
if (set === 'all' || set === 'corpus') {
  const corpus = JSON.parse(fs.readFileSync(path.join(__dirname, 'corpus.json'), 'utf8')).files;
  for (const f of corpus) {
    if (quick && !f.quick) continue;
    const input = path.join(__dirname, 'data', f.id + '.stl');
    if (!fs.existsSync(input)) { console.error(`missing ${input}: run node tests/bench/fetch.js`); process.exit(1); }
    jobs.push({ id: f.id, set: 'corpus', input, triangles: f.triangles, truth: null, meta: { source: f.source, url: f.url, expect: f.expect || null } });
  }
}
if (set === 'all' || set === 'fuzz') {
  const mf = path.join(__dirname, 'fuzz', 'manifest.json');
  if (!fs.existsSync(mf)) { console.error('missing fuzz cases: run node tests/bench/fuzz.js'); process.exit(1); }
  const man = JSON.parse(fs.readFileSync(mf, 'utf8'));
  for (const c of man.cases) {
    if (quick && c.index % 5 !== 0) continue;
    const T = c.truth;
    const truth = fill ? { volume: T.fillVolume, volumeSigma: T.fillVolumeSigma, shells: T.fillShells, source: 'fuzz ground truth (filled)' } : { volume: T.volume, volumeSigma: T.volumeSigma, shells: T.shells, source: 'fuzz ground truth' };
    jobs.push({ id: c.id, set: 'fuzz', input: path.join(__dirname, 'fuzz', c.file), triangles: c.triangles, truth, meta: { family: c.family, difficulty: c.difficulty, ops: c.ops } });
  }
}
const sel = only.length ? jobs.filter((j) => only.some((o) => j.id.includes(o))) : jobs;
sel.sort((a, b) => b.triangles - a.triangles); // big files first: better packing of the workers

/* ------------------------------------------------------------------ run */
function runJob(j) {
  return new Promise((resolve) => {
    const row = { id: j.id, set: j.set, triangles: j.triangles, meta: j.meta, status: 'crash', ms: null };
    const output = path.join(OUT, j.id + '.stl');
    const child = fork(path.join(__dirname, 'worker.js'), [], { execArgv: ['--max-old-space-size=4096'], stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
    let stderr = ''; child.stderr.on('data', (d) => { stderr = (stderr + d).slice(-4000); });
    const started = Date.now(); let phase = 'repair';
    let timer = setTimeout(() => { row.status = 'timeout'; row.ms = timeout * 1000; child.kill('SIGKILL'); }, timeout * 1000);
    child.on('message', (m) => {
      if (m.phase === 'repaired') {
        row.ms = Math.round(m.ms); row.engine = m.engine; phase = 'score';
        clearTimeout(timer); timer = setTimeout(() => { row.status = 'score-timeout'; child.kill('SIGKILL'); }, 600000);
      } else if (m.phase === 'scored') { row.status = 'ok'; row.score = m.score; row.input = m.inputProfile; }
      else if (m.phase === 'error') { row.status = phase === 'repair' ? 'crash' : 'score-error'; row.error = m.error.split('\n').slice(0, 6).join('\n'); }
    });
    child.on('exit', (code, sig) => {
      clearTimeout(timer);
      if (row.status === 'crash' && !row.error) row.error = `exit ${code}${sig ? ' signal ' + sig : ''} during ${phase}: ${stderr.trim().split('\n').slice(-6).join('\n')}`;
      if (row.status === 'crash' && row.ms == null) row.ms = Date.now() - started;
      if (!keepOutputs) { try { fs.unlinkSync(output); } catch (e) { /* none */ } }
      resolve(row);
    });
    child.send({ engine, input: j.input, output, options, cacheDir: CACHE, samples, truth: j.truth, fill });
  });
}

function line(r, i, n) {
  const s = r.score;
  const tag = r.status !== 'ok' ? r.status.toUpperCase() : s.clean ? 'clean' : 'NOT-CLEAN';
  const ve = s && s.volumeError != null ? ` volErr ${(s.volumeError * 100).toFixed(2)}%` : '';
  const sh = s ? ` shells ${s.shells}${s.truth && s.truth.shells != null ? '/' + s.truth.shells : ''}` : '';
  const si = s ? ` si ${s.selfIntersections}${s.coplanarOverlaps ? '+' + s.coplanarOverlaps + 'cp' : ''}${s.closed ? '' : ' OPEN'}` : '';
  return `[${String(i).padStart(3)}/${n}] ${tag.padEnd(13)} ${r.id.padEnd(44)} ${String(r.ms != null ? (r.ms / 1000).toFixed(1) + 's' : '-').padStart(7)}${si}${sh}${ve}`;
}

(async () => {
  const t0 = Date.now(); const rows = []; let next = 0, done = 0; const load0 = os.loadavg()[0];
  // sample the machine load during the run: runtimes are only comparable between runs made under similar load
  const loads = []; const lt = setInterval(() => loads.push(os.loadavg()[0]), 15000); lt.unref();
  console.log(`bench ${label}: ${sel.length} cases, preset ${preset} ${JSON.stringify(options)}, ${workers} workers, timeout ${timeout}s`);
  await Promise.all(Array.from({ length: workers }, async () => {
    while (next < sel.length) { const j = sel[next++]; const r = await runJob(j); rows.push(r); console.log(line(r, ++done, sel.length)); }
  }));
  rows.sort((a, b) => (a.set === b.set ? a.id.localeCompare(b.id) : a.set === 'corpus' ? -1 : 1));
  let commit = null, dirty = null;
  try { commit = execFileSync('git', ['-C', path.dirname(engine), 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(); dirty = execFileSync('git', ['-C', path.dirname(engine), 'status', '--porcelain', '--', engine], { encoding: 'utf8' }).trim() !== ''; } catch (e) { /* not a git checkout */ }
  const meta = {
    label, date: new Date().toISOString(), preset, options, engine: path.relative(ROOT, engine) || engine, engineSha256: crypto.createHash('sha256').update(fs.readFileSync(engine)).digest('hex'),
    gitCommit: commit, engineModified: dirty, node: process.version, cpus: os.cpus().length, cpuModel: os.cpus()[0] && os.cpus()[0].model, workers, timeoutS: timeout, quick, set, only, samples,
    wallS: Math.round((Date.now() - t0) / 1000),
    loadAvgStart: +load0.toFixed(2), loadAvgMean: loads.length ? +(loads.reduce((a, b) => a + b, 0) / loads.length).toFixed(2) : null, loadAvgMax: loads.length ? +Math.max(...loads).toFixed(2) : null,
  };
  const file = path.join(RES, label + '.json');
  fs.writeFileSync(file, JSON.stringify({ meta, results: rows }, null, 1));
  const ok = rows.filter((r) => r.status === 'ok'), clean = ok.filter((r) => r.score.clean);
  console.log(`\n${rows.length} cases in ${meta.wallS} s: ${clean.length} clean, ${ok.length - clean.length} not clean, ${rows.length - ok.length} crash/timeout -> ${path.relative(process.cwd(), file)}`);
})();
