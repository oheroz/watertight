#!/usr/bin/env node
/* Download the public benchmark corpus listed in tests/bench/corpus.json and convert it to binary STL.

   node tests/bench/fetch.js [--only substring] [--quick] [--jobs 6] [--force]

   Every file is fetched from raw.githubusercontent.com at a pinned commit with curl (so the usual HTTPS_PROXY
   settings apply), checked against the sha256 recorded in corpus.json, kept in tests/bench/data/raw/ and converted to
   tests/bench/data/<id>.stl. Files already present with the right checksum are not downloaded again.
   Exit code 1 if any file could not be fetched or did not match its checksum.
*/
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');
const { convertFile } = require('./convert.js');

const args = process.argv.slice(2);
const opt = (k, d) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : d; };
const only = opt('--only', null), jobs = +opt('--jobs', 6), force = args.includes('--force'), quick = args.includes('--quick');
const DATA = path.join(__dirname, 'data'), RAW = path.join(DATA, 'raw');
fs.mkdirSync(RAW, { recursive: true });
const corpus = JSON.parse(fs.readFileSync(path.join(__dirname, 'corpus.json'), 'utf8')).files
  .filter((f) => (!only || f.id.includes(only)) && (!quick || f.quick));

const sha = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const curl = (url, out) => new Promise((res, rej) => execFile('curl', ['-sfL', '--retry', '4', '--retry-delay', '2', '-o', out, url], { timeout: 300000 }, (e) => e ? rej(e) : res()));

async function one(f) {
  const raw = path.join(RAW, f.id + '.' + f.format), stl = path.join(DATA, f.id + '.stl');
  if (force || !fs.existsSync(raw) || sha(raw) !== f.sha256) {
    const tmp = raw + '.part';
    await curl(f.url, tmp);
    const got = sha(tmp);
    if (got !== f.sha256) { fs.unlinkSync(tmp); throw new Error(`checksum mismatch (got ${got})`); }
    fs.renameSync(tmp, raw);
  }
  if (force || !fs.existsSync(stl) || fs.statSync(stl).mtimeMs < fs.statSync(raw).mtimeMs) {
    const r = convertFile(raw, stl);
    if (r.triangles !== f.triangles) throw new Error(`converted ${r.triangles} triangles, corpus.json says ${f.triangles}`);
  }
}

(async () => {
  let next = 0, ok = 0; const failed = [];
  const t0 = Date.now();
  await Promise.all(Array.from({ length: Math.max(1, jobs) }, async () => {
    while (next < corpus.length) {
      const f = corpus[next++];
      try { await one(f); ok++; process.stdout.write(`ok   ${f.id}\n`); } catch (e) { failed.push(f.id); process.stdout.write(`FAIL ${f.id}: ${e.message}\n`); }
    }
  }));
  console.log(`\n${ok}/${corpus.length} files ready in ${path.relative(process.cwd(), DATA) || DATA} (${((Date.now() - t0) / 1000).toFixed(0)} s)`);
  if (failed.length) { console.log('failed: ' + failed.join(', ')); process.exit(1); }
})();
