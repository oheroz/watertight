#!/usr/bin/env node
/* Watertight command-line repair.

   node tools/watertight.js <input.stl> [options]

   -o, --output <file>   where to write the repaired STL (default: <input>_fixed.stl next to the input)
   --force               replace the output (and report) file if it already exists
   --no-merge            keep overlapping parts as separate shells
   --merge-time <s>      give up merging after this many seconds (default 120, 0 = no limit)
   --keep-internal       keep parts that are sealed inside other parts
   --fill-hollows [pct]  solid inside: fill hollows that open only through gaps narrower than pct % of the
                         model's diagonal (default 0.5)
   --solid [voxels]      rebuild as one voxel solid (default 200 voxels on the longest side)
   --ascii               write ASCII STL instead of binary
   --report <file>       also write the text report to a file
   --json                print the result counts as JSON instead of the report
   --dry-run             analyse and repair, but write nothing
   -h, --help            show this help

   Existing files are never replaced unless --force is given, and the input file is never written to, not even
   with --force. Exit code: 0 the result is clean, 2 repaired but something is left (or nothing is left to
   write), 1 nothing was done (bad option, unreadable input, or the output file exists).
*/
'use strict';
const fs = require('fs');
const path = require('path');
const E = require('../src/engine.js');
const { checkTarget, writeSafe, sameFile } = require('./safe_write.js');

function helpText() {
  const src = fs.readFileSync(__filename, 'utf8');
  return src.slice(src.indexOf('/*') + 2, src.indexOf('*/')).replace(/^\s*Watertight command-line repair\.\s*/, '').replace(/^ {3}/gm, '').trim();
}
function usage(msg) {
  if (msg) { console.error('Error: ' + msg + '\n\nRun with --help to see every option.'); process.exit(1); }
  console.log('Watertight command-line repair\n\n' + helpText());
  process.exit(0);
}
function die(msg) { console.error('Error: ' + msg); process.exit(1); }

const args = process.argv.slice(2);
if (!args.length || args.includes('-h') || args.includes('--help')) usage();
const opts = {}; let input = null, output = null, reportFile = null, json = false, dry = false, ascii = false, force = false;
const value = (i, name) => { const v = args[i]; if (v === undefined || (v.startsWith('-') && v.length > 1)) usage(`${name} needs a file name`); return v; };
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === '-o' || a === '--output') output = value(++i, a);
  else if (a === '--force') force = true;
  else if (a === '--no-merge') opts.mergeParts = false;
  else if (a === '--merge-time') { opts.mergeTimeLimit = parseFloat(args[++i]); if (!(opts.mergeTimeLimit >= 0)) usage('--merge-time needs a number of seconds'); }
  else if (a === '--keep-internal') opts.removeInternalParts = false;
  else if (a === '--fill-hollows') { opts.fillHollows = 0.005; if (args[i + 1] && /^\d*\.?\d+$/.test(args[i + 1])) { opts.fillHollows = parseFloat(args[++i]) / 100; if (!(opts.fillHollows > 0)) usage('--fill-hollows needs a gap width above 0 %'); } }
  else if (a === '--solid') { opts.solidify = true; if (args[i + 1] && /^\d+$/.test(args[i + 1])) opts.solidifyResolution = parseInt(args[++i], 10); }
  else if (a === '--ascii') ascii = true;
  else if (a === '--report') reportFile = value(++i, a);
  else if (a === '--json') json = true;
  else if (a === '--dry-run') dry = true;
  else if (a.startsWith('-') && a.length > 1) usage('Unknown option ' + a);
  else if (!input) input = a;
  else usage(`Only one input file is supported (got ${input} and ${a})`);
}
if (!input) usage('No input file given');
if (!fs.existsSync(input)) die('File not found: ' + input);
if (fs.statSync(input).isDirectory()) die(input + ' is a folder, not an STL file');
if (!output) output = path.join(path.dirname(input), path.basename(input).replace(/\.stl$/i, '') + '_fixed.stl');

// refuse before the (possibly long) repair, and again at write time
if (!dry) {
  try {
    checkTarget(output, { force, inputs: [input], what: 'repaired STL' });
    if (reportFile) {
      if (sameFile(reportFile, output)) throw new Error(`The report and the repaired STL would both go to ${output}; choose different names.`);
      checkTarget(reportFile, { force, inputs: [input], what: 'report', flag: '--report' });
    }
  } catch (e) { die(e.message); }
}

let parsed;
try {
  const buf = fs.readFileSync(input);
  parsed = E.parseSTL(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength), path.basename(input));
} catch (e) { die(`Could not read ${input}: ${e.message}`); }
if (!parsed.count) die(`${input} contains no triangles.`);
const r = E.repair(parsed, opts);
const b = r.before, a = r.after;
const empty = !r.repaired.nf;

const lines = [];
const counts = (x) => [
  ['Naked edges', x.nakedEdges], ['Planar holes', x.planarHoles], ['Non-planar holes', x.nonPlanarHoles],
  ['Non-manifold edges', x.nonManifoldEdges], ['Inverted normals', x.invertedNormals], ['Duplicate faces', x.duplicateFaces],
  ['Degenerate faces', x.degenerateFaces], ['Disjoint shells', x.disjointShells],
  ['Self-intersecting pairs', x.selfIntersections === null ? 'not checked' : x.selfIntersections],
];
lines.push(`-> ${path.basename(input)}: ${parsed.format} STL, ${E.fmtInt(parsed.count)} triangles${parsed.invalidValues ? `, ${E.fmtInt(parsed.droppedTriangles || 0)} triangles with invalid coordinates (NaN, infinite or absurdly large) dropped` : ''}${parsed.commaDecimals ? `, ${E.fmtInt(parsed.commaDecimals)} decimal commas read as points` : ''}`);
lines.push('-> Analyzing file');
for (const [k, v] of counts(b)) lines.push(`--> ${v} ${k}`);
lines.push('-> Repairing');
for (const l of r.log) lines.push('--> ' + l.t);
lines.push('-> Verifying repaired file');
for (const [k, v] of counts(a)) lines.push(`--> ${v} ${k}`);
if (!empty) {
  const bb = a.stats.bbox;
  lines.push(`-> Size ${bb.size.map((v) => v.toFixed(2)).join(' x ')}, volume ${a.stats.volume.toFixed(2)}, ${E.fmtInt(a.stats.triangles)} triangles, ${a.shells} shell${a.shells === 1 ? '' : 's'}`);
}
lines.push(`-> Time needed for repair (ms): ${Math.round(r.ms)}`);
const clean = !empty && a.printable && !a.selfIntersections;
lines.push(empty ? '-> Nothing is left after the repair: every triangle was degenerate, invalid or part of a zero-volume sheet. No file written.'
  : clean ? '-> Ready for printing.' : a.printable ? '-> Watertight; overlapping triangles remain (try --solid).' : '-> Repaired as far as possible; inspect the file.');
const report = lines.join('\n') + '\n';
const willWrite = !dry && !empty;

if (json) {
  console.log(JSON.stringify({ input, output: willWrite ? output : null, before: pick(b), after: pick(a), ms: Math.round(r.ms), mergeSkipped: r.mergeSkipped, log: r.log.map((l) => l.t) }, null, 2));
} else process.stdout.write(report);
function pick(x) { return { naked: x.nakedEdges, holes: x.planarHoles + x.nonPlanarHoles, nonManifold: x.nonManifoldEdges, inverted: x.invertedNormals, duplicate: x.duplicateFaces, degenerate: x.degenerateFaces, shells: x.shells, selfIntersections: x.selfIntersections, watertight: x.stats.watertight, volume: x.stats.volume, triangles: x.stats.triangles }; }

if (willWrite) {
  const s = r.repaired; const name = path.basename(output).replace(/\.stl$/i, '');
  const data = ascii ? E.exportAsciiSTL(s.V, s.F, s.nf, name) : Buffer.from(E.exportBinarySTL(s.V, s.F, s.nf, name));
  try {
    writeSafe(output, data, { force, inputs: [input], what: 'repaired STL' });
    if (!json) console.log('-> Wrote ' + output);
    if (reportFile) { writeSafe(reportFile, report, { force, inputs: [input, output], what: 'report', flag: '--report' }); if (!json) console.log('-> Wrote ' + reportFile); }
  } catch (e) { die(e.message); }
}
process.exit(clean ? 0 : 2);
