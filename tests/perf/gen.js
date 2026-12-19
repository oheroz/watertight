#!/usr/bin/env node
/* Perf corpus generator for Watertight.
   node gen.js <outdir> [names...]
   Writes binary STL files. Deterministic (seeded RNG).
   Real scans: pass OBJ files (e.g. from github.com/alecjacobson/common-3d-test-models)
   as extra arguments; each is converted to <outdir>/<name>.stl.
   Compare engines with mergeTimeLimit: 0 so results do not depend on timing. */
'use strict';
const fs = require('fs');
const path = require('path');

function rng(seed) { let a = seed >>> 0; return () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }

class Soup {
  constructor() { this.a = new Float32Array(9 * 1024); this.n = 0; }
  tri(p, q, r) {
    if ((this.n + 1) * 9 > this.a.length) { const b = new Float32Array(this.a.length * 2); b.set(this.a); this.a = b; }
    const o = this.n * 9; this.a[o] = p[0]; this.a[o + 1] = p[1]; this.a[o + 2] = p[2]; this.a[o + 3] = q[0]; this.a[o + 4] = q[1]; this.a[o + 5] = q[2]; this.a[o + 6] = r[0]; this.a[o + 7] = r[1]; this.a[o + 8] = r[2]; this.n++;
  }
  quad(a, b, c, d) { this.tri(a, b, c); this.tri(a, c, d); }
  data() { return this.a.subarray(0, this.n * 9); }
}

function grid(s, nu, nv, fn, closeU, closeV) {
  // fn(u,v) -> point, u in [0,nu], v in [0,nv]
  const P = []; for (let i = 0; i <= nu; i++) { const row = []; for (let j = 0; j <= nv; j++) row.push(fn(closeU && i === nu ? 0 : i, closeV && j === nv ? 0 : j)); P.push(row); }
  for (let i = 0; i < nu; i++) for (let j = 0; j < nv; j++) s.quad(P[i][j], P[i + 1][j], P[i + 1][j + 1], P[i][j + 1]);
}
function sphere(s, c, r, seg, rings) {
  // UV sphere with pole fans
  const pt = (i, j) => { const th = Math.PI * i / rings, ph = 2 * Math.PI * (j % seg) / seg; return [c[0] + r * Math.sin(th) * Math.cos(ph), c[1] + r * Math.sin(th) * Math.sin(ph), c[2] + r * Math.cos(th)]; };
  const N = [c[0], c[1], c[2] + r], S = [c[0], c[1], c[2] - r];
  for (let j = 0; j < seg; j++) {
    s.tri(N, pt(1, j), pt(1, j + 1));
    for (let i = 1; i < rings - 1; i++) s.quad(pt(i, j), pt(i + 1, j), pt(i + 1, j + 1), pt(i, j + 1));
    s.tri(S, pt(rings - 1, j + 1), pt(rings - 1, j));
  }
}
function torus(s, c, R, r, nu, nv) {
  grid(s, nu, nv, (i, j) => { const u = 2 * Math.PI * i / nu, v = 2 * Math.PI * j / nv; return [c[0] + (R + r * Math.cos(v)) * Math.cos(u), c[1] + (R + r * Math.cos(v)) * Math.sin(u), c[2] + r * Math.sin(v)]; }, true, true);
}
function box(s, x0, y0, z0, x1, y1, z1, rot) {
  const T = rot || ((p) => p);
  const p = (x, y, z) => T([x, y, z]);
  const a = p(x0, y0, z0), b = p(x1, y0, z0), c = p(x1, y1, z0), d = p(x0, y1, z0), e = p(x0, y0, z1), f = p(x1, y0, z1), g = p(x1, y1, z1), h = p(x0, y1, z1);
  s.quad(a, d, c, b); s.quad(e, f, g, h); s.quad(a, b, f, e); s.quad(b, c, g, f); s.quad(c, d, h, g); s.quad(d, a, e, h);
}
function cylinder(s, c, r, h, n, rot) {
  const T = rot || ((p) => p);
  const ring = (z) => { const o = []; for (let i = 0; i < n; i++) { const a = i / n * Math.PI * 2; o.push(T([c[0] + r * Math.cos(a), c[1] + r * Math.sin(a), c[2] + z])); } return o; };
  const lo = ring(0), hi = ring(h), cb = T([c[0], c[1], c[2]]), ct = T([c[0], c[1], c[2] + h]);
  for (let i = 0; i < n; i++) { const j = (i + 1) % n; s.quad(lo[i], lo[j], hi[j], hi[i]); s.tri(cb, lo[j], lo[i]); s.tri(ct, hi[i], hi[j]); }
}
function rotor(R) {
  const ax = R() * Math.PI * 2, ay = R() * Math.PI * 2, az = R() * Math.PI * 2;
  const ca = Math.cos(ax), sa = Math.sin(ax), cb = Math.cos(ay), sb = Math.sin(ay), cc = Math.cos(az), sc = Math.sin(az);
  return (o) => (p) => {
    let x = p[0] - o[0], y = p[1] - o[1], z = p[2] - o[2];
    let t = ca * y - sa * z; z = sa * y + ca * z; y = t;
    t = cb * x + sb * z; z = -sb * x + cb * z; x = t;
    t = cc * x - sc * y; y = sc * x + cc * y; x = t;
    return [x + o[0], y + o[1], z + o[2]];
  };
}

/* defects on a soup: holes (remove patches), duplicates, flipped faces, degenerate slivers */
function defects(tris, R, o) {
  let n = tris.length / 9;
  const keep = new Uint8Array(n).fill(1);
  // bbox
  let mn = [Infinity, Infinity, Infinity], mx = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < tris.length; i += 3) for (let k = 0; k < 3; k++) { mn[k] = Math.min(mn[k], tris[i + k]); mx[k] = Math.max(mx[k], tris[i + k]); }
  const diag = Math.hypot(mx[0] - mn[0], mx[1] - mn[1], mx[2] - mn[2]);
  for (let h = 0; h < (o.holes || 0); h++) {
    const f = Math.floor(R() * n); const cx = (tris[f * 9] + tris[f * 9 + 3] + tris[f * 9 + 6]) / 3, cy = (tris[f * 9 + 1] + tris[f * 9 + 4] + tris[f * 9 + 7]) / 3, cz = (tris[f * 9 + 2] + tris[f * 9 + 5] + tris[f * 9 + 8]) / 3;
    const rad = diag * (o.holeSize || 0.004) * (0.5 + R());
    for (let g = 0; g < n; g++) { const dx = (tris[g * 9] - cx), dy = (tris[g * 9 + 1] - cy), dz = (tris[g * 9 + 2] - cz); if (dx * dx + dy * dy + dz * dz < rad * rad) keep[g] = 0; }
  }
  const out = [];
  for (let f = 0; f < n; f++) if (keep[f]) out.push(f);
  const flipN = o.flip || 0, dupN = o.dup || 0;
  const res = new Float32Array((out.length + dupN + (o.slivers || 0)) * 9);
  let w = 0;
  const flipSet = new Set(); for (let i = 0; i < flipN; i++) flipSet.add(out[Math.floor(R() * out.length)]);
  for (const f of out) {
    const s = f * 9;
    if (flipSet.has(f)) { res.set(tris.subarray(s, s + 3), w); res.set(tris.subarray(s + 6, s + 9), w + 3); res.set(tris.subarray(s + 3, s + 6), w + 6); }
    else res.set(tris.subarray(s, s + 9), w);
    w += 9;
  }
  for (let i = 0; i < dupN; i++) { const f = out[Math.floor(R() * out.length)]; res.set(tris.subarray(f * 9, f * 9 + 9), w); w += 9; }
  for (let i = 0; i < (o.slivers || 0); i++) { // collinear sliver on an existing edge
    const f = out[Math.floor(R() * out.length)], s = f * 9;
    const a = tris.subarray(s, s + 3), b = tris.subarray(s + 3, s + 6);
    res.set(a, w); res.set(b, w + 3); res.set([(a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (a[2] + b[2]) / 2], w + 6); w += 9;
  }
  // shuffle face order a bit? keep deterministic order (as exported meshes do)
  return res.subarray(0, w);
}

function writeSTL(file, tris) {
  const n = tris.length / 9; const buf = Buffer.alloc(84 + n * 50);
  buf.write('perf corpus', 0); buf.writeUInt32LE(n, 80);
  let o = 84;
  for (let f = 0; f < n; f++) { o += 12; for (let k = 0; k < 9; k++) { buf.writeFloatLE(tris[f * 9 + k], o); o += 4; } o += 2; }
  fs.writeFileSync(file, buf);
  return n;
}

function objToTris(file) {
  const txt = fs.readFileSync(file, 'utf8'); const V = []; const out = [];
  for (const line of txt.split('\n')) {
    if (line.startsWith('v ')) { const p = line.trim().split(/\s+/); V.push([+p[1], +p[2], +p[3]]); }
    else if (line.startsWith('f ')) {
      const p = line.trim().split(/\s+/).slice(1).map((t) => { const i = parseInt(t.split('/')[0], 10); return i < 0 ? V.length + i : i - 1; });
      for (let k = 1; k + 1 < p.length; k++) out.push(...V[p[0]], ...V[p[k]], ...V[p[k + 1]]);
    }
  }
  return Float32Array.from(out);
}

const gens = {
  sphere_200k() { const s = new Soup(); sphere(s, [0, 0, 0], 50, 320, 316); return defects(s.data(), rng(1), { holes: 30, flip: 3000, dup: 2000, slivers: 200 }); },
  torus_1M() { const s = new Soup(); torus(s, [0, 0, 0], 60, 20, 1000, 500); return defects(s.data(), rng(2), { holes: 60, holeSize: 0.002, flip: 10000, dup: 5000, slivers: 500 }); },
  sphere_2M() { const s = new Soup(); sphere(s, [10, 20, 30], 80, 1000, 1000); return defects(s.data(), rng(3), { holes: 100, holeSize: 0.0015, flip: 20000, dup: 10000, slivers: 1000 }); },
  merge_parts(nParts, res, seed) {
    const R = rng(seed), s = new Soup();
    for (let i = 0; i < nParts; i++) {
      const c = [R() * 60, R() * 30, R() * 20], rot = rotor(R)(c), kind = i % 3, sz = 5 + R() * 10;
      if (kind === 0) box(s, c[0] - sz, c[1] - sz / 2, c[2] - sz / 3, c[0] + sz, c[1] + sz / 2, c[2] + sz / 3, rot);
      else if (kind === 1) cylinder(s, c, sz / 2, sz * 1.5, res, rot);
      else { const t = new Soup(); sphere(t, c, sz / 2, res, Math.max(4, res >> 1)); const d = t.data(); for (let f = 0; f < t.n; f++) s.tri(rot([d[f * 9], d[f * 9 + 1], d[f * 9 + 2]]), rot([d[f * 9 + 3], d[f * 9 + 4], d[f * 9 + 5]]), rot([d[f * 9 + 6], d[f * 9 + 7], d[f * 9 + 8]])); }
    }
    return s.data();
  },
  merge_20() { return gens.merge_parts(20, 48, 11); },
  merge_60() { return gens.merge_parts(60, 32, 12); },
  merge_200() { return gens.merge_parts(200, 24, 13); },
  merge_big() { return gens.merge_parts(12, 160, 14); },
  housing() {
    // a hollow housing made of overlapping wall slabs, a narrow slot in the front wall, loose parts inside
    const s = new Soup(), R = rng(21);
    const X = 80, Y = 50, Z = 40, t = 3;
    box(s, 0, 0, 0, X, Y, t); box(s, 0, 0, Z - t, X, Y, Z);                  // bottom, top
    box(s, 0, 0, 0, t, Y, Z); box(s, X - t, 0, 0, X, Y, Z);                  // left, right
    box(s, 0, Y - t, 0, X, Y, Z);                                            // back
    box(s, 0, 0, 0, X / 2 - 0.2, t, Z); box(s, X / 2 + 0.2, 0, 0, X, t, Z);  // front, with a 0.4 slot
    for (let i = 0; i < 12; i++) { const c = [10 + R() * 60, 10 + R() * 30, 8 + R() * 20]; if (i % 2) cylinder(s, c, 2 + R() * 2, 6, 40, rotor(R)(c)); else { const tt = new Soup(); sphere(tt, c, 2 + R() * 3, 40, 20); const d = tt.data(); for (let k = 0; k < d.length; k += 9) s.tri([d[k], d[k + 1], d[k + 2]], [d[k + 3], d[k + 4], d[k + 5]], [d[k + 6], d[k + 7], d[k + 8]]); } }
    // a finely tessellated outer feature (so the merge has real triangle counts)
    const tt = new Soup(); torus(tt, [X / 2, Y / 2, Z], 15, 3, 300, 60); const d = tt.data(); for (let k = 0; k < d.length; k += 9) s.tri([d[k], d[k + 1], d[k + 2]], [d[k + 3], d[k + 4], d[k + 5]], [d[k + 6], d[k + 7], d[k + 8]]);
    return s.data();
  },
};

if (require.main === module) {
  const out = process.argv[2]; if (!out) { console.error('usage: gen.js <outdir> [names|obj files...]'); process.exit(1); }
  fs.mkdirSync(out, { recursive: true });
  const names = process.argv.slice(3).length ? process.argv.slice(3) : Object.keys(gens).filter((k) => k !== 'merge_parts');
  for (const nm of names) {
    if (nm.endsWith('.obj')) { const n = writeSTL(path.join(out, path.basename(nm, '.obj') + '.stl'), objToTris(nm)); console.log(nm, n); continue; }
    const t = gens[nm](); const n = writeSTL(path.join(out, nm + '.stl'), t); console.log(nm, n);
  }
}
module.exports = { gens, writeSTL, objToTris };
