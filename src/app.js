/* ============================================================================
   Watertight — app logic: file intake, worker orchestration, console report,
   3D viewer wiring, downloads (local file or artifact sandbox).
   ============================================================================ */
(function () {
'use strict';
const $ = (s) => document.querySelector(s);
const E = STLRepair;
const fmt = E.fmtInt;

/* ------------------------------------------------------------------ help text */
const HELP = {
  naked: 'Edges used by only one triangle. The surface has an opening there: a hole, a crack, or an unwelded seam. Slicers cannot tell inside from outside.',
  planar: 'Holes whose boundary lies in one plane, e.g. a missing flat face. Filled with a minimum-weight triangulation; islands inside the hole are kept open.',
  nonplanar: 'Holes whose boundary bends in 3D, e.g. a missing patch on a curved surface. Filled with a triangulation that keeps the surface as smooth as possible.',
  nonmanifold: 'Edges shared by three or more triangles: fins, internal walls, or two shells touching along an edge. They are separated, or the extra fin is removed.',
  inverted: 'Triangles whose winding (front side) disagrees with their neighbours or points into the solid. They are flipped so every shell faces outward and cavities face inward.',
  duplicate: 'Triangles that use exactly the same three vertices. One copy is kept; an opposite-facing pair cancels out.',
  degenerate: 'Triangles with zero area: two identical corners, or three corners on a line. They are collapsed or removed and the gap is stitched.',
  shells: 'Separate closed surfaces beyond the first one. Overlapping or touching parts are merged into one solid; parts hidden inside others and zero-volume shells are removed. Parts that stand apart stay separate.',
  selfx: 'Pairs of triangles that pass through each other deeper than float precision, e.g. overlapping parts. Watertight merges overlapping parts exactly (cut where they cross, hidden geometry removed). If some remain, "Rebuild as solid" resamples the model into one clean solid.',
};

/* ------------------------------------------------------------------ state */
const jobs = []; let current = null; let nextId = 1;
let worker = null, workerReady = false, running = null; const queue = [];
let viewer = null; let viewMode = 'repaired';

/* ------------------------------------------------------------------ options */
function readOptions() {
  const tolSel = $('#optTol').value;
  const tolerance = tolSel === 'off' ? 0 : parseFloat(tolSel);
  return {
    tolerance,
    fillHoles: $('#optFill').checked,
    maxHoleEdges: Math.max(0, parseInt($('#optMaxHole').value, 10) || 0),
    removeZeroVolumeShells: $('#optZero').checked,
    removeSmallShells: $('#optSmall').checked,
    smallShellFraction: Math.max(0, parseFloat($('#optSmallPct').value) || 0) / 100,
    cavities: $('#optCavities').checked,
    mergeParts: $('#optMerge').checked,
    mergeTimeLimit: parseInt($('#optMergeTime').value, 10) || 0,
    removeInternalParts: $('#optInternal').checked,
    fillHollows: $('#optHollow').checked ? (parseFloat($('#optHollowPct').value) || 0.5) / 100 : 0,
    solidify: $('#optSolid').checked,
    solidifyResolution: parseInt($('#optSolidRes').value, 10) || 200,
    ascii: $('#optFormat').value === 'ascii',
  };
}
// the settings that change the repair (the output format only matters when saving, so it needs no re-run)
function repairKey(o) { const c = Object.assign({}, o); delete c.ascii; return JSON.stringify(c); }
function settingsStale(job) { return !!(job && job.options && (job.status === 'done' || job.status === 'error') && repairKey(readOptions()) !== repairKey(job.options)); }

/* ------------------------------------------------------------------ input problems in plain words
   Runs in the worker too (passed in as source), so it must not use anything from this file. */
function explainInput(buffer, name, message) {
  var bytes = new Uint8Array(buffer), n = bytes.byteLength, ext = (String(name).match(/\.([a-z0-9]+)$/i) || ['', ''])[1].toLowerCase();
  var other = { obj: 'OBJ', '3mf': '3MF', step: 'STEP', stp: 'STEP', iges: 'IGES', igs: 'IGES', ply: 'PLY', fbx: 'FBX', gltf: 'glTF', glb: 'glTF', blend: 'Blender', amf: 'AMF', dae: 'Collada', f3d: 'Fusion 360', skp: 'SketchUp', x_t: 'Parasolid', '3ds': '3DS', usdz: 'USDZ' };
  if (n === 0) return 'The file is empty (0 bytes). Export or download it again.';
  var magic = ''; for (var b = 0; b < Math.min(n, 8); b++) magic += String.fromCharCode(bytes[b]);
  var kind = /^\x89PNG/.test(magic) ? 'a PNG image' : /^\xff\xd8\xff/.test(magic) ? 'a JPEG image' : /^GIF8/.test(magic) ? 'a GIF image' : /^%PDF/.test(magic) ? 'a PDF document' : /^Rar!|^7z\xbc\xaf/.test(magic) ? 'a compressed archive' : '';
  if (kind) return 'This is ' + kind + ', not an STL file. Drop the .stl file of the model instead.';
  if (n >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 3 && bytes[3] === 4) return ext === '3mf' ? 'This file is in 3MF format. Watertight reads STL files only: export the model as STL (most slicers and 3D programs have File > Export > STL).' : 'This is a zip archive. Unzip it first and drop the .stl files that are inside.';
  if (other[ext]) return 'This file is in ' + other[ext] + ' format. Watertight reads STL files only: export or convert the model to STL first (most 3D programs have File > Export > STL).';
  if (n >= 2 && ((bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff))) return 'This text file is saved as UTF-16. Save it as plain text (ASCII or UTF-8) and try again.';
  if (n >= 84) {
    var count = new DataView(buffer).getUint32(80, true), need = 84 + count * 50;
    var head = ''; for (var i = 0; i < Math.min(n, 512); i++) head += String.fromCharCode(bytes[i]);
    // a binary STL cut short: the header promises more triangles than there are, and the first one looks like a real
    // triangle (finite coordinates, a unit or zero normal), so this is not some other kind of file
    var plausible = n >= 134, dv = new DataView(buffer);
    for (var q = 0; plausible && q < 12; q++) { var x = dv.getFloat32(84 + q * 4, true); if (!(Math.abs(x) < 1e9)) plausible = false; }
    if (plausible) { var nl = Math.hypot(dv.getFloat32(84, true), dv.getFloat32(88, true), dv.getFloat32(92, true)); plausible = nl < 1e-6 || Math.abs(nl - 1) < 0.1; }
    if (plausible && count > 0 && need > n && !/^\s*solid[\s\S]*facet/i.test(head)) return 'The file seems to be cut off: its header promises ' + count.toLocaleString('en-US') + ' triangles (' + need.toLocaleString('en-US') + ' bytes), but it has only ' + n.toLocaleString('en-US') + ' bytes. Download or export it again.';
  }
  if (/no triangles/i.test(message)) {
    var txt = ''; for (var j = 0; j < Math.min(n, 65536); j++) txt += String.fromCharCode(bytes[j]);
    if (/\bVERTEX\b/.test(txt) && !/\bvertex\b/.test(txt)) return 'No triangles could be read: this ASCII STL writes its keywords in capitals (FACET, VERTEX), which Watertight cannot read yet. Export it as binary STL, or change the keywords to lower case.';
    return 'No triangles found in this file: it is a valid STL file with nothing in it.';
  }
  if (/allocation failed|out of memory|invalid (typed )?array length/i.test(message)) return 'The browser ran out of memory on this file. Close other tabs and try again, or use the command-line tool (node tools/watertight.js), which can use more memory.';
  return message;
}

/* ------------------------------------------------------------------ worker */
async function engineSource() {
  const el = document.getElementById('engine-src');
  if (el && el.textContent.trim().length > 100) return el.textContent;
  if (el && el.src) return await (await fetch(el.src)).text();
  throw new Error('engine source unavailable');
}
// parse and repair one file; throws an Error with a message for the user. Runs in the worker too (passed in as source).
function repairBuffer(E, buffer, name, options, progress, explain) {
  var parsed;
  try {
    parsed = E.parseSTL(buffer, name);
    if (!parsed.count) throw new Error('no triangles');
  } catch (err) { throw new Error(explain(buffer, name, String(err && err.message || err))); }
  try { return E.repair(parsed, options, progress); }
  catch (err) { var e2 = new Error(explain(buffer, name, String(err && err.message || err))); e2.stack = err && err.stack; throw e2; }
}
// (the two helpers are joined in as plain strings: inside a template literal their regex escapes would be eaten)
const WORKER_BOOT = '\nvar explainInput = ' + explainInput.toString() + ';\nvar repairBuffer = ' + repairBuffer.toString() + ';\n' + `
self.onmessage = function (e) {
  var m = e.data;
  try {
    var r = repairBuffer(STLRepair, m.buffer, m.name, m.options, function (stage, frac) { self.postMessage({ id: m.id, type: 'progress', stage: stage, frac: frac }); }, explainInput);
    var t = [r.original.V.buffer, r.original.F.buffer, r.original.flags.buffer, r.repaired.V.buffer, r.repaired.F.buffer, r.repaired.flags.buffer];
    self.postMessage({ id: m.id, type: 'result', result: r }, t);
  } catch (err) { self.postMessage({ id: m.id, type: 'error', message: String(err && err.message || err), stack: err && err.stack }); }
};`;
async function makeWorker() {
  try {
    const src = await engineSource();
    const blob = new Blob([src, '\n', WORKER_BOOT], { type: 'text/javascript' });
    const url = URL.createObjectURL(blob);
    const w = new Worker(url);
    await new Promise((res, rej) => { const t = setTimeout(() => rej(new Error('worker timeout')), 4000); w.onerror = (e) => { clearTimeout(t); rej(e); }; w.onmessage = () => { clearTimeout(t); res(); }; w.postMessage({ id: 0, buffer: new ArrayBuffer(0), name: 'ping', options: {} }); });
    w.onerror = null; w.onmessage = null;
    return w;
  } catch (e) { console.warn('Web Worker unavailable, running on the main thread', e); return null; }
}

function runNext() {
  if (running || !queue.length || !workerReady) return;
  const job = queue.shift(); running = job; job.status = 'running'; job.progress = 0; job.stage = 'Reading file'; job.started = Date.now();
  const token = job.token = {};
  const live = () => running === job && job.token === token;
  renderJobs(); if (job === current) renderCurrent();
  job.file.arrayBuffer().then((buffer) => {
    if (!live()) return;
    job.stage = 'Starting'; job.options = readOptions();
    const opts = Object.assign({}, job.options);
    if (worker) {
      worker.onmessage = (e) => {
        const m = e.data; if (m.id !== job.id || !live()) return;
        if (m.type === 'progress') { job.progress = m.frac; job.stage = m.stage; if (job === current) renderProgress(job); renderJobs(); }
        else if (m.type === 'result') finish(job, m.result);
        else if (m.type === 'error') fail(job, m.message);
      };
      // the worker died (usually out of memory): it cannot be used again, start a fresh one for the next file
      worker.onerror = (e) => { if (e && e.preventDefault) e.preventDefault(); if (!live()) return; restartWorker(); fail(job, 'The repair stopped unexpectedly' + (e && e.message ? ` (${e.message})` : '') + '. The browser may have run out of memory: close other tabs and try again, or use the command-line tool (node tools/watertight.js).'); };
      worker.postMessage({ id: job.id, buffer, name: job.name, options: opts }, [buffer]);
    } else {
      setTimeout(() => {
        if (!live()) return;
        try { finish(job, repairBuffer(E, buffer, job.name, opts, (stage, frac) => { job.progress = frac; job.stage = stage; }, explainInput)); }
        catch (err) { fail(job, err.message); }
      }, 30);
    }
  }).catch((err) => { if (live()) fail(job, 'Could not read the file: ' + (err && err.message || err)); });
}
function finish(job, result) {
  job.status = 'done'; job.result = result; job.progress = 1; job.stage = 'Done'; job.error = null;
  job.lines = buildConsole(job); running = null; renderJobs(); if (job === current) renderCurrent(); updateBatch(); runNext();
}
function fail(job, message) {
  job.status = 'error'; job.result = null; job.error = message || 'Unknown error'; if (running === job) running = null;
  renderJobs(); if (job === current) renderCurrent(); updateBatch(); runNext();
}
function restartWorker() {
  if (worker) { worker.onmessage = null; worker.onerror = null; worker.terminate(); }
  worker = null; workerReady = false;
  makeWorker().then((w) => { worker = w; workerReady = true; runNext(); });
}
// stop the running repair: the worker is thrown away (a repair cannot be interrupted from outside) and a new one started
function cancelRunning() {
  const job = running; if (!job || !worker) return;
  job.token = null; running = null; restartWorker();
  job.cancelled = true; fail(job, 'Cancelled. Change the settings if needed (for example a shorter merge time limit) and click Re-run.');
}
function rerun(job) {
  if (!job || job.status === 'running') return;
  const i = queue.indexOf(job); if (i >= 0) queue.splice(i, 1);
  job.status = 'queued'; job.result = null; job.error = null; job.cancelled = false; job.progress = 0; job.stage = 'Queued';
  queue.unshift(job); renderJobs(); if (job === current) renderCurrent(); updateBatch(); runNext();
}
setInterval(() => { if (running && running === current) renderProgress(running); }, 1000);

/* ------------------------------------------------------------------ intake */
const LARGE_FILE = 100 * 1048576;
function addFiles(files, extra) {
  const list = Array.from(files).filter((f) => f);
  let first = null;
  for (const f of list) {
    const job = Object.assign({ id: nextId++, name: f.name, size: f.size, file: f, status: 'queued', progress: 0, stage: 'Queued', sample: false }, extra || {});
    if (f.size > LARGE_FILE) job.note = `Large file (${(f.size / 1048576).toFixed(0)} MB): the repair can take several minutes and needs a few GB of memory. If the tab runs out of memory, close other tabs or use the command-line tool.`;
    jobs.push(job);
    if (f.size === 0) { job.status = 'error'; job.error = explainInput(new ArrayBuffer(0), f.name, ''); }
    else queue.push(job);
    if (!first && !job.sample) first = job;
    if (!current || current.sample && !job.sample) current = job;
  }
  // show the first file just added, so dropping a new file never leaves an old report on screen
  if (first) current = first;
  renderJobs(); renderCurrent(); updateBatch(); runNext();
}
function loadSample() {
  const d = E.synth.demoPart();
  const m = E.weldExact(d.tris, d.count);
  const buf = E.exportBinarySTL(m.V, m.F, m.nf, 'sample');
  const file = new File([buf], 'sample-bracket.stl', { type: 'model/stl' });
  addFiles([file], { sample: true });
}

/* ------------------------------------------------------------------ console */
function countLine(n, label, key, cls) {
  const bad = n > 0;
  return { t: `--> ${n} ${label}`, n, label, key, cls: bad ? (cls || 'bad') : 'ok' };
}
function buildConsole(job) {
  const r = job.result, b = r.before, a = r.after, L = [];
  const sizeStr = job.size > 1048576 ? (job.size / 1048576).toFixed(1) + ' MB' : (job.size / 1024).toFixed(0) + ' KB';
  L.push({ t: `-> Loading ${job.name}${job.sample ? ' (generated sample)' : ''}`, cls: 'head' });
  L.push({ t: `--> ${r.format} STL, ${fmt(r.counts.rawTriangles)} triangles, ${sizeStr}` });
  if (r.invalidValues) L.push({ t: `--> ${fmt(r.droppedTriangles || 0)} triangle${r.droppedTriangles === 1 ? '' : 's'} with invalid coordinates (not a number, infinite or absurdly large) dropped; the file is damaged, the holes they leave are filled`, cls: 'warn' });
  if (r.commaDecimals) L.push({ t: `--> Read ${fmt(r.commaDecimals)} number${r.commaDecimals === 1 ? '' : 's'} written with a decimal comma (1,5 = 1.5)` });
  if (job.note) L.push({ t: '--> ' + job.note, cls: 'warn' });
  L.push({ t: '-> Analyzing file', cls: 'head' });
  const push = (an, after) => {
    L.push(countLine(an.nakedEdges, 'Naked edges', 'naked'));
    L.push(countLine(an.planarHoles, 'Planar holes', 'planar'));
    L.push(countLine(an.nonPlanarHoles, 'Non-planar holes', 'nonplanar'));
    L.push(countLine(an.nonManifoldEdges, 'Non-manifold edges', 'nonmanifold'));
    L.push(countLine(an.invertedNormals, 'Inverted normals', 'inverted'));
    L.push(countLine(an.duplicateFaces, 'Duplicate faces', 'duplicate'));
    L.push(countLine(an.degenerateFaces, 'Degenerate faces', 'degenerate', after ? 'warn' : 'bad'));
    L.push(countLine(an.disjointShells, 'Disjoint shells', 'shells', 'warn'));
    if (an.selfIntersections === null || an.selfIntersections === undefined) L.push({ t: '--> Self-intersections not checked (mesh too large)', cls: '' });
    else L.push(countLine(an.selfIntersections, 'Self-intersecting pairs', 'selfx', 'warn'));
    if (an.orientationConflicts) L.push(countLine(an.orientationConflicts, 'Non-orientable folds', 'inverted'));
  };
  push(b, false);
  L.push({ t: '-> Repairing: 100.00%', cls: 'head', progress: true });
  for (const l of r.log) L.push({ t: '--> ' + l.t, cls: l.c === 'warn' ? 'warn' : '' });
  if (r.log.length <= 1 && b.printable) L.push({ t: '--> Nothing to repair. Normals recomputed from winding on export.' });
  L.push({ t: '-> Verifying repaired file', cls: 'head' });
  push(a, true);
  L.push({ t: `-> Time needed for repair (ms): ${Math.round(r.ms)}`, cls: 'head' });
  const dv = r.counts.vertsAfter - r.counts.vertsBefore, dt = r.counts.trisAfter - r.counts.trisBefore;
  const sg = (d) => d > 0 ? `+${fmt(d)}` : d < 0 ? `−${fmt(-d)}` : '±0';
  L.push({ t: `--> Vertex count changed from ${fmt(r.counts.vertsBefore)} to ${fmt(r.counts.vertsAfter)} (${sg(dv)})`, delta: dv });
  L.push({ t: `--> Triangle count changed from ${fmt(r.counts.trisBefore)} to ${fmt(r.counts.trisAfter)} (${sg(dt)})`, delta: dt });
  for (const t of tips(job)) if (!t.button) L.push(t);
  if (!r.repaired.nf) L.push({ t: '-> Nothing is left to print: every triangle was degenerate (zero area), invalid, or part of a flat zero-volume sheet. Check that the file was exported correctly.', cls: 'head warn' });
  else if (a.printable && !a.selfIntersections) L.push({ t: '-> Ready for download.', cls: 'head' });
  else if (a.printable) L.push({ t: job.options && job.options.mergeParts === false && !job.options.fillHollows
    ? '-> Ready for download. Some triangles still cross because Merge overlapping parts is off; most slicers handle this. Tick it under Repair settings and click Re-run to merge the parts, or use "Rebuild as solid".'
    : '-> Ready for download. Some triangles still cross (the part could not be merged exactly); most slicers handle this, "Rebuild as solid" removes it for good.', cls: 'head' });
  else L.push({ t: '-> Repaired as far as possible. Inspect the highlighted areas, or use "Rebuild as solid" for a guaranteed clean result.', cls: 'head warn' });
  return L;
}
/* Hints for what to do next, from what the repair reports (no extra computation). A model made of many parts, or with
   shells sealed inside others, is usually hollow inside: filling hollows makes it print solid. */
function tips(job) {
  const r = job.result, o = job.options || {}, out = [];
  if (!r.repaired.nf || r.solid || r.mergeSkipped) return out;
  if (!o.fillHollows) {
    const parts = r.merge ? r.merge.parts : 0, cav = r.totals.cavities || 0, sealed = (r.totals.internalParts || 0) + (r.merge && r.merge.internal || 0);
    let why = '';
    if (cav) why = `This model has ${cav === 1 ? 'an empty space' : fmt(cav) + ' empty spaces'} sealed inside it.`;
    else if (parts >= 3) why = `This model came in as ${fmt(parts)} overlapping parts. Models like this (from games, for example) are often hollow inside.`;
    else if (sealed) why = `${fmt(sealed)} part${sealed === 1 ? ' was' : 's were'} sealed inside other parts, so the model may be hollow inside.`;
    if (why) {
      out.push({ t: `-> Tip: ${why} To make it solid inside for printing, open Repair settings, tick Fill interior hollows, and click Re-run. To look inside, set section above the 3D view to X, Y or Z.`, cls: 'tip', ui: true });
      out.push({ button: 'fillHollows', t: 'Fill interior hollows and re-run', ui: true });
    }
  } else if (!r.log.some((l) => /hollow/i.test(l.t))) {
    const pct = Math.round(o.fillHollows * 10000) / 100;
    out.push({ t: `-> No interior hollows were found at a gap width of ${pct} %. If the section view still shows a hollow, choose a larger Gap width under Repair settings and click Re-run.`, cls: 'tip', ui: true });
    const wider = widerGap(pct);
    if (wider) out.push({ button: 'widerGap:' + wider.value, t: `Try a gap width of ${wider.textContent.trim()} and re-run`, ui: true });
  }
  return out;
}
function widerGap(pct) { return Array.from($('#optHollowPct').options).find((op) => parseFloat(op.value) > pct + 1e-9) || null; }
function esc(s) { return s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }
function renderConsole(lines) {
  const el = $('#console');
  el.innerHTML = lines.map((l) => {
    if (l.key) {
      const num = `<b class="${l.cls}">${fmt(l.n)}</b>`;
      return `<div class="ln">--&gt; ${num} ${esc(l.label)} <span class="q" tabindex="0" data-tip="${esc(HELP[l.key])}">(?)</span></div>`;
    }
    if (l.delta !== undefined) {
      const m = l.t.match(/^(.*\()([^)]*)(\))$/);
      const cls = l.delta > 0 ? 'ok' : l.delta < 0 ? 'bad' : '';
      return `<div class="ln">${esc(m[1])}<b class="${cls}">${esc(m[2])}</b>${esc(m[3])}</div>`;
    }
    return `<div class="ln ${l.cls || ''}">${esc(l.t)}</div>`;
  }).join('');
  el.scrollTop = 0;
}
function clock(ms) { const s = Math.max(0, Math.floor(ms / 1000)); return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0'); }
function renderProgress(job) {
  const el = $('#console');
  const pct = Math.round((job.progress || 0) * 100);
  let h = `<div class="ln head">-&gt; Loading ${esc(job.name)}</div>`;
  if (job.note) h += `<div class="ln warn">--&gt; ${esc(job.note)}</div>`;
  if (job.status === 'queued') { el.innerHTML = h + '<div class="ln">-&gt; Waiting in the queue…</div>'; return; }
  h += `<div class="ln head">-&gt; ${esc(job.stage || 'Working')}…</div><div class="ln">-&gt; Repairing: <b class="ok">${pct.toFixed(0)}%</b> · ${clock(Date.now() - (job.started || Date.now()))} elapsed</div><div class="bar"><i style="width:${pct}%"></i></div>`;
  const o = job.options || {};
  if (/merg|hollow/i.test(job.stage || '') && (o.mergeParts !== false || o.fillHollows)) {
    const lim = o.mergeTimeLimit;
    h += `<div class="ln dim">Merging overlapping parts can take a while on big models; the percentage stays put until it is done. ${lim > 0 ? `It gives up after ${lim >= 60 ? clock(lim * 1000).replace(/:00$/, '') + ' min' : lim + ' s'} (Merge time limit under Repair settings) and keeps the parts separate.` : 'There is no merge time limit set.'}</div>`;
  }
  el.innerHTML = h;
}

/* ------------------------------------------------------------------ rendering */
function renderJobs() {
  const ul = $('#jobs'); ul.innerHTML = '';
  for (const j of jobs) {
    const li = document.createElement('li'); li.className = 'job' + (j === current ? ' sel' : '');
    let chip = '', cls = '';
    if (j.status === 'queued') { chip = 'queued'; cls = 'muted'; }
    else if (j.status === 'running') { chip = Math.round((j.progress || 0) * 100) + '%'; cls = 'run'; }
    else if (j.status === 'error') { chip = j.cancelled ? 'cancelled' : 'failed'; cls = j.cancelled ? 'muted' : 'bad'; }
    else if (!j.result.repaired.nf) { chip = 'empty'; cls = 'warn'; }
    else { const a = j.result.after; chip = a.printable ? (j.result.solid ? 'solid' : 'watertight') : 'check'; cls = a.printable ? 'ok' : 'warn'; }
    const tri = j.result ? fmt(j.result.counts.trisAfter) + ' tris' : (j.size > 1048576 ? (j.size / 1048576).toFixed(1) + ' MB' : Math.round(j.size / 1024) + ' KB');
    li.innerHTML = `<span class="jn" title="${esc(j.name)}">${esc(j.name)}</span><span class="jm">${tri}</span><span class="chip ${cls}">${chip}</span>`;
    li.tabIndex = 0; li.setAttribute('role', 'button'); li.setAttribute('aria-label', `${j.name}: ${chip}`);
    if (j === current) li.setAttribute('aria-current', 'true');
    const pick = () => { if (current === j) return; current = j; renderJobs(); renderCurrent(); const el = $('#jobs').children[jobs.indexOf(j)]; if (el) el.focus(); };
    li.addEventListener('click', pick);
    li.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pick(); } });
    ul.appendChild(li);
  }
  $('#batch').hidden = jobs.length < 2;
}
function updateBatch() { $('#dlAll').disabled = !jobs.some((j) => j.status === 'done'); }

function renderCurrent() {
  const j = current;
  const stage = $('#stage');
  if (!j) { stage.classList.add('empty'); return; }
  stage.classList.remove('empty');
  $('#jobName').textContent = j.name;
  $('#jobName').title = j.name;
  const pill = $('#verdict'); const meta = $('#jobMeta');
  const empty = j.status === 'done' && !j.result.repaired.nf;
  $('#dl').disabled = j.status !== 'done' || empty; $('#dlReport').disabled = j.status !== 'done';
  $('#cancelBtn').hidden = !(j.status === 'running' && worker);
  $('#rerun').disabled = j.status === 'running' || (j.status === 'error' && !j.size);
  updateStale();
  if (j.status !== 'done') renderHint(null);
  if (j.status === 'error') { pill.textContent = j.cancelled ? 'cancelled' : 'could not repair'; pill.className = 'pill ' + (j.cancelled ? '' : 'bad'); meta.textContent = ''; $('#solidBtn').hidden = true; $('#legend').innerHTML = ''; $('#console').innerHTML = `<div class="ln head">-&gt; ${esc(j.name)}</div><div class="ln ${j.cancelled ? 'warn' : 'bad'}">--&gt; ${esc(j.error)}</div>`; renderStats(null); if (viewer) viewer.setMesh(null); return; }
  if (j.status !== 'done') { pill.textContent = j.status === 'running' ? 'repairing' : 'queued'; pill.className = 'pill run'; meta.textContent = j.sample ? 'generated sample with every defect type' : ''; $('#solidBtn').hidden = true; $('#legend').innerHTML = ''; renderProgress(j); renderStats(null); if (viewer) viewer.setMesh(null); return; }
  const a = j.result.after, b = j.result.before;
  if (empty) { pill.textContent = 'nothing left'; pill.className = 'pill warn'; }
  else if (j.result.solid && a.printable) { pill.textContent = 'rebuilt solid'; pill.className = 'pill ok'; }
  else if (a.printable && a.degenerateFaces === 0) { pill.textContent = 'watertight'; pill.className = 'pill ok'; }
  else if (a.printable) { pill.textContent = 'watertight · hairline slivers'; pill.className = 'pill ok'; }
  else { pill.textContent = 'needs attention'; pill.className = 'pill warn'; }
  const changed = !(b.printable && j.result.log.length <= 1);
  $('#solidBtn').hidden = empty || !!(j.result.solid) || (a.printable && !a.selfIntersections);
  meta.textContent = (j.sample ? 'Generated sample with every defect type · ' : '') + (changed ? `${Math.round(j.result.ms)} ms · ${j.result.iterations} pass${j.result.iterations === 1 ? '' : 'es'}` : 'already clean, normals recomputed');
  renderConsole(j.lines);
  renderHint(j);
  renderStats(j.result);
  renderViewer();
}

// the tip again next to the download button, with a button that does it: the end of a long report is easy to miss
function renderHint(job) {
  const box = $('#hint'), list = job && job.status === 'done' ? tips(job) : [];
  const text = list.find((t) => !t.button), btn = list.find((t) => t.button);
  box.hidden = !text;
  if (!text) { box.innerHTML = ''; return; }
  box.innerHTML = `<p>${esc(text.t.replace(/^-> (Tip: )?/, ''))}</p>` + (btn ? `<button type="button" class="btn sm primary" data-tip-action="${esc(btn.button)}">${esc(btn.t)}</button>` : '');
}
function updateStale() {
  const stale = settingsStale(current), b = $('#rerun');
  b.classList.toggle('primary', stale);
  b.textContent = stale ? 'Re-run to apply changed settings' : 'Re-run with current settings';
  $('#staleNote').hidden = !stale;
}
function renderStats(r) {
  const el = $('#stats');
  if (!r || !r.repaired.nf) { el.innerHTML = ''; return; }
  const s = r.after.stats, b = r.before.stats; const bb = s.bbox;
  const mm = (v) => v >= 1000 ? (v / 1000).toFixed(2) + ' m' : v.toFixed(2) + ' mm';
  const vol = (v) => v >= 1000 ? (v / 1000).toFixed(2) + ' cm³' : v.toFixed(2) + ' mm³';
  const area = (v) => v >= 100 ? (v / 100).toFixed(2) + ' cm²' : v.toFixed(2) + ' mm²';
  const tiles = [
    ['Size', `${mm(bb.size[0])} × ${mm(bb.size[1])} × ${mm(bb.size[2])}`, 'units as stored (mm assumed)'],
    ['Volume', s.watertight ? vol(s.volume) : '—', s.watertight ? `${r.after.stats.closedShells} closed shell${r.after.stats.closedShells === 1 ? '' : 's'}` : 'open surface'],
    ['Surface', area(s.area), ''],
    ['Triangles', fmt(s.triangles), `${fmt(s.vertices)} vertices`],
    ['Shells', fmt(r.after.shells), r.after.shells > 1 ? `${fmt(r.after.disjointShells)} extra` : 'single body'],
    ['Genus', s.genus === null ? '—' : fmt(Math.max(0, Math.round(s.genus))), s.genus === null ? 'needs a closed manifold' : 'through-holes per shell'],
  ];
  el.innerHTML = tiles.map(([k, v, sub]) => `<div class="stat"><span class="k">${esc(k)}</span><span class="v">${esc(v)}</span><span class="s">${esc(sub)}</span></div>`).join('');
}

function renderViewer() {
  if (!viewer || !current || current.status !== 'done') return;
  const r = current.result;
  const useRepaired = viewMode === 'repaired';
  const snap = useRepaired ? r.repaired : r.original; const an = useRepaired ? r.after : r.before;
  if (!snap.nf) { viewer.setMesh(null); $('#legend').innerHTML = ''; return; }
  const fill = [], flipped = [];
  if (useRepaired) for (let f = 0; f < snap.nf; f++) { if (snap.flags[f] & E.FLAG_FILL) fill.push(f); }
  viewer.setMesh(snap, {
    selfxFaces: an.selfIntersectingFaces,
    fillFaces: fill,
    invertedFaces: useRepaired ? [] : an.invertedFaceList,
    degenerateFaces: an.degenerateFaceList,
    duplicateFaces: useRepaired ? [] : an.duplicateFaceList,
    nakedEdges: an.nakedEdgeList,
    nonManifoldEdges: an.nonManifoldEdgeList,
  });
  viewer.fit();
  $('#legend').innerHTML = legendFor(an, useRepaired, fill.length);
}
function legendFor(an, repaired, fills) {
  const items = [];
  if (an.nakedEdges) items.push(['naked', `${fmt(an.nakedEdges)} naked edges`]);
  if (an.nonManifoldEdges) items.push(['nm', `${fmt(an.nonManifoldEdges)} non-manifold edges`]);
  if (!repaired && an.invertedNormals) items.push(['inv', `${fmt(an.invertedNormals)} inverted faces`]);
  if (an.degenerateFaces || (!repaired && an.duplicateFaces)) items.push(['deg', `${fmt(an.degenerateFaces + (repaired ? 0 : an.duplicateFaces))} degenerate / duplicate`]);
  if (an.selfIntersections) items.push(['selfx', `${fmt(an.selfIntersections)} self-intersecting pairs`]);
  if (repaired && fills) items.push(['fill', `${fmt(fills)} filled triangles`]);
  items.push(['back', 'inside of the surface']);
  return items.map(([c, t]) => `<span><i class="sw ${c}"></i>${esc(t)}</span>`).join('');
}

/* ------------------------------------------------------------------ downloads */
let downloadsCap = null, capChecked = false;
async function sandboxDownloads() {
  if (capChecked) return downloadsCap; capChecked = true;
  try { if (window.claude && typeof window.claude.use === 'function') downloadsCap = await window.claude.use('downloads'); } catch (e) { downloadsCap = null; }
  return downloadsCap;
}
function baseName(n) { return n.replace(/\.stl$/i, ''); }
function repairedBytes(job) {
  const s = job.result.repaired; const ascii = $('#optFormat').value === 'ascii';   // the format chosen now: changing it needs no re-run
  if (ascii) return new TextEncoder().encode(E.exportAsciiSTL(s.V, s.F, s.nf, baseName(job.name)));
  return new Uint8Array(E.exportBinarySTL(s.V, s.F, s.nf, baseName(job.name)));
}
function reportText(job) { return job.lines.filter((l) => !l.ui).map((l) => l.t).join('\n') + '\n'; }
async function saveBytes(filename, bytes, mime) {
  const cap = await sandboxDownloads();
  if (cap) {
    // the artifact sandbox only allows certain file types; STL travels inside a zip
    let name = filename, data = bytes;
    if (!/\.(zip|txt)$/i.test(filename)) { name = filename.replace(/\.[^.]+$/, '') + '.zip'; data = E.makeZip([{ name: filename, data: bytes }]); }
    try { await cap.save({ filename: name, data: new Blob([data]) }); toast(`Saved ${name}`); }
    catch (err) { if (err && err.code === 'declined') return; toast('Could not save: ' + (err && err.message || err), true); }
    return;
  }
  const blob = new Blob([bytes], { type: mime || 'application/octet-stream' });
  const url = URL.createObjectURL(blob); const a = document.createElement('a'); a.href = url; a.download = filename; document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}
let toastTimer = null;
function toast(msg, bad) { const t = $('#toast'); t.textContent = msg; t.className = 'toast show' + (bad ? ' bad' : ''); clearTimeout(toastTimer); toastTimer = setTimeout(() => { t.className = 'toast'; }, 3200); }

/* ------------------------------------------------------------------ wiring */
function init() {
  // fonts: swap to fallback silently if blocked (nothing to do)
  const canvas = $('#gl');
  viewer = MeshViewer.create(canvas);
  if (!viewer) { $('#viewerWrap').classList.add('nogl'); $('#glMsg').textContent = 'WebGL is not available in this browser, the preview is disabled. Repairs still work.'; }
  const applyTheme = () => {
    if (!viewer) return;
    const dark = document.documentElement.getAttribute('data-theme') === 'dark' || (document.documentElement.getAttribute('data-theme') !== 'light' && window.matchMedia('(prefers-color-scheme: dark)').matches);
    viewer.setColors({ body: dark ? '#b9c3cf' : '#cfd6de', wire: dark ? '#6b7684' : '#3d4653' });
  };
  applyTheme();
  window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', applyTheme);
  new MutationObserver(applyTheme).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });

  $('#file').addEventListener('change', (e) => { addFiles(e.target.files); e.target.value = ''; });
  const drop = $('#drop');
  const over = (e) => { e.preventDefault(); drop.classList.add('over'); };
  const leave = () => drop.classList.remove('over');
  for (const el of [drop, document.body]) { el.addEventListener('dragover', over); el.addEventListener('dragleave', leave); el.addEventListener('drop', (e) => { e.preventDefault(); leave(); if (e.dataTransfer && e.dataTransfer.files.length) addFiles(e.dataTransfer.files); }); }
  $('#sampleBtn').addEventListener('click', (e) => { e.preventDefault(); loadSample(); });
  $('#dl').addEventListener('click', () => { if (current && current.status === 'done') saveBytes(baseName(current.name) + '_fixed.stl', repairedBytes(current), 'model/stl'); });
  $('#dlReport').addEventListener('click', () => { if (current && current.status === 'done') saveBytes(baseName(current.name) + '_report.txt', new TextEncoder().encode(reportText(current)), 'text/plain'); });
  $('#dlAll').addEventListener('click', () => {
    const done = jobs.filter((j) => j.status === 'done'); if (!done.length) return;
    const entries = [];
    for (const j of done) { entries.push({ name: baseName(j.name) + '_fixed.stl', data: repairedBytes(j) }); entries.push({ name: baseName(j.name) + '_report.txt', data: new TextEncoder().encode(reportText(j)) }); }
    saveBytes('repaired-stl.zip', E.makeZip(entries), 'application/zip');
  });
  $('#clearBtn').addEventListener('click', () => { const keep = jobs.filter((j) => j.status === 'running'); jobs.length = 0; jobs.push(...keep); queue.length = 0; current = keep[0] || null; renderJobs(); renderCurrent(); updateBatch(); if (!current) { if (viewer) viewer.setMesh(null); $('#stage').classList.add('empty'); } });
  for (const b of document.querySelectorAll('[data-view]')) b.addEventListener('click', () => { viewMode = b.dataset.view; for (const x of document.querySelectorAll('[data-view]')) x.classList.toggle('on', x === b); renderViewer(); });
  for (const c of document.querySelectorAll('[data-show]')) c.addEventListener('change', () => { if (viewer) viewer.setShow(c.dataset.show, c.checked); });
  $('#fitBtn').addEventListener('click', () => viewer && viewer.fit());
  const applySection = () => { const ax = parseInt($('#secAxis').value, 10); $('#secPos').disabled = ax < 0; if (viewer) viewer.setSection(ax, $('#secPos').value / 1000); };
  $('#secAxis').addEventListener('change', applySection);
  $('#secPos').addEventListener('input', applySection);
  $('#solidBtn').addEventListener('click', () => { if (!current || current.status === 'running') return; $('#optSolid').checked = true; rerun(current); });
  $('#rerun').addEventListener('click', () => rerun(current));
  $('#cancelBtn').addEventListener('click', cancelRunning);
  // buttons in the report's tips: change the setting where the user can see it, then re-run
  $('#hint').addEventListener('click', (e) => {
    const b = e.target.closest('[data-tip-action]'); if (!b || !current || current.status === 'running') return;
    const [act, val] = b.dataset.tipAction.split(':');
    if (act === 'fillHollows') $('#optHollow').checked = true;
    else if (act === 'widerGap') { $('#optHollow').checked = true; $('#optHollowPct').value = val; }
    else return;
    $('details.opts').open = true;
    toast(act === 'fillHollows' ? 'Fill interior hollows is now on under Repair settings' : `Gap width is now ${$('#optHollowPct').selectedOptions[0].textContent.trim()}`);
    rerun(current);
  });
  const opts = $('details.opts');
  opts.addEventListener('change', updateStale); opts.addEventListener('input', updateStale);

  sandboxDownloads().then((cap) => { if (cap) { const n = document.querySelector('.actions .note'); n.textContent = 'Hosted version: files are saved as .zip (the page sandbox only allows a few file types). Normals are recomputed on export.'; } });
  makeWorker().then((w) => { worker = w; workerReady = true; $('#engineNote').textContent = w ? 'Runs in a background thread · nothing leaves your computer' : 'Runs in this tab · nothing leaves your computer'; runNext(); });

  const params = new URLSearchParams(location.search);
  const loadUrl = params.get('load');
  if (loadUrl) {
    fetch(loadUrl).then((r) => { if (!r.ok) throw new Error(`${r.status} ${r.statusText}`.trim()); return r.arrayBuffer(); }).then((buf) => { const name = loadUrl.split('/').pop() || 'model.stl'; addFiles([new File([buf], name)]); }).catch((e) => toast('Could not load ' + loadUrl + ': ' + e.message, true));
  } else loadSample();
}
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();
})();
