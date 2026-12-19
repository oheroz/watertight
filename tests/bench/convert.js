#!/usr/bin/env node
/* Convert OBJ / OFF / PLY (ascii or binary) / STL to binary STL.

   node tests/bench/convert.js input.(obj|off|ply|stl) output.stl

   Polygons with more than 3 corners are fan-triangulated from their first corner (no attempt is made to fix
   non-convex polygons: what the file describes is what the engine gets). Coordinates are rounded to float32 as any
   STL stores them. Faces with fewer than 3 corners and point/line elements are dropped.
*/
'use strict';
const fs = require('fs');
const path = require('path');
const { readAny, writeBinarySTL } = require('./lib/meshio.js');

function convertFile(src, dst) {
  const buf = fs.readFileSync(src);
  const m = readAny(buf, src);
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.writeFileSync(dst, writeBinarySTL(m.tris, m.count, 'watertight bench: ' + path.basename(src)));
  return { triangles: m.count, format: m.format };
}

module.exports = { convertFile };

if (require.main === module) {
  const [src, dst] = process.argv.slice(2);
  if (!src || !dst) { console.error('usage: node tests/bench/convert.js input.(obj|off|ply|stl) output.stl'); process.exit(1); }
  const r = convertFile(src, dst);
  console.log(`${src} -> ${dst}: ${r.triangles} triangles (${r.format})`);
}
