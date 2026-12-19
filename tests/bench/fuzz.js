#!/usr/bin/env node
/* Deterministic generator of broken, game-model-like meshes with ground truth.

   node tests/bench/fuzz.js [--count 100] [--seed 1] [--out tests/bench/fuzz] [--only id]
   node tests/bench/fuzz.js --selftest

   Every case is a union of closed solid primitives (boxes, cylinders, UV spheres, tori, sealed hollow boxes, open
   cups; arbitrarily rotated) that is then damaged: faces deleted (holes, missing caps, missing box faces), faces
   flipped, duplicated, T-junctions, corner jitter below/near/above the weld tolerance, zero-area slivers and
   needles, internal sheets, exact copies of parts. The damage never changes the solid the model stands for.

   Ground truth (manifest.json, one entry per case):
   - truth.volume:      volume of the union of the TESSELLATED primitives (each primitive is a union of convex
                        polytopes, so membership is exact); stratified Monte Carlo, truth.volumeSigma = 1 sigma.
   - truth.fillVolume:  the same with the cavities of sealed hollow boxes filled (what --fill-hollows should give).
   - truth.shells:      expected shell count after a default repair = separate solids + sealed cavities.
   - truth.fillShells:  expected shell count with filling (cavities and everything inside them become solid).
   Configurations whose union encloses a void that was not designed (found by a flood fill on a 64^3 grid) are
   rejected and regenerated, so the only cavities are the designed ones.
*/
'use strict';
const fs = require('fs');
const path = require('path');
const { writeBinarySTL } = require('./lib/meshio.js');

/* ------------------------------------------------------------------ rng and vectors */
function rng(seed) {
  let a = seed >>> 0;
  const next = () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  next.range = (lo, hi) => lo + (hi - lo) * next();
  next.int = (lo, hi) => lo + Math.floor(next() * (hi - lo + 1));
  next.pick = (arr) => arr[Math.floor(next() * arr.length)];
  next.chance = (p) => next() < p;
  return next;
}
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const add = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const mul = (a, s) => [a[0] * s, a[1] * s, a[2] * s];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const norm = (a) => { const l = Math.hypot(a[0], a[1], a[2]); return [a[0] / l, a[1] / l, a[2] / l]; };
const lerp = (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];

function randomRotation(R) { // uniform quaternion
  const u1 = R(), u2 = R(), u3 = R();
  const q = [Math.sqrt(1 - u1) * Math.sin(2 * Math.PI * u2), Math.sqrt(1 - u1) * Math.cos(2 * Math.PI * u2), Math.sqrt(u1) * Math.sin(2 * Math.PI * u3), Math.sqrt(u1) * Math.cos(2 * Math.PI * u3)];
  const [x, y, z, w] = q;
  return [[1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w)], [2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w)], [2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y)]];
}
const IDENT = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
const rot = (M, p) => [M[0][0] * p[0] + M[0][1] * p[1] + M[0][2] * p[2], M[1][0] * p[0] + M[1][1] * p[1] + M[1][2] * p[2], M[2][0] * p[0] + M[2][1] * p[1] + M[2][2] * p[2]];
const rotT = (M, p) => [M[0][0] * p[0] + M[1][0] * p[1] + M[2][0] * p[2], M[0][1] * p[0] + M[1][1] * p[1] + M[2][1] * p[2], M[0][2] * p[0] + M[1][2] * p[1] + M[2][2] * p[2]];

/* ------------------------------------------------------------------ primitives (local frame) */
/* A primitive: { kind, faces: [{v:[a,b,c] local points, group}], pieces: [[n0,n1,n2,d]...][] (union of convex
   polytopes n.p <= d), holes: same (subtracted, for hollow parts), anchor: local point inside the material,
   convex: whether pieces has a single polytope, cavity: true for faces of a sealed cavity } */
function orientTri(a, b, c, outDir) { return dot(cross(sub(b, a), sub(c, a)), outDir) >= 0 ? [a, b, c] : [a, c, b]; }
function quad(F, a, b, c, d, outDir, group) { for (const t of [orientTri(a, b, c, outDir), orientTri(a, c, d, outDir)]) F.push({ v: t, group }); }
function boxPlanes(hx, hy, hz) { return [[1, 0, 0, hx], [-1, 0, 0, hx], [0, 1, 0, hy], [0, -1, 0, hy], [0, 0, 1, hz], [0, 0, -1, hz]]; }

function boxFaces(hx, hy, hz, k, gp, inward) {
  const F = []; const h = [hx, hy, hz]; const g = (i) => -1 + 2 * i / k;
  for (let ax = 0; ax < 3; ax++) for (const s of [-1, 1]) {
    const u = (ax + 1) % 3, w = (ax + 2) % 3; const out = [0, 0, 0]; out[ax] = inward ? -s : s;
    for (let i = 0; i < k; i++) for (let j = 0; j < k; j++) {
      const P = (a, b) => { const p = [0, 0, 0]; p[ax] = s * h[ax]; p[u] = g(a) * h[u]; p[w] = g(b) * h[w]; return p; };
      quad(F, P(i, j), P(i + 1, j), P(i + 1, j + 1), P(i, j + 1), out, gp + 'face' + ax + (s > 0 ? '+' : '-'));
    }
  }
  return F;
}
function box(hx, hy, hz, k) {
  return { kind: 'box', faces: boxFaces(hx, hy, hz, k || 1, ''), pieces: [boxPlanes(hx, hy, hz)], holes: [], anchor: [0, 0, 0], convex: true, size: [hx, hy, hz], verts: corners(hx, hy, hz) };
}
function corners(hx, hy, hz) { const o = []; for (const a of [-1, 1]) for (const b of [-1, 1]) for (const c of [-1, 1]) o.push([a * hx, b * hy, c * hz]); return o; }

function cylinder(r, hh, n) {
  const F = []; const ring = (z) => { const o = []; for (let i = 0; i < n; i++) { const a = 2 * Math.PI * i / n; o.push([r * Math.cos(a), r * Math.sin(a), z]); } return o; };
  const lo = ring(-hh), hi = ring(hh); const planes = [[0, 0, 1, hh], [0, 0, -1, hh]];
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n; const am = 2 * Math.PI * (i + 0.5) / n; const out = [Math.cos(am), Math.sin(am), 0];
    quad(F, lo[i], lo[j], hi[j], hi[i], out, 'side');
    F.push({ v: orientTri([0, 0, hh], hi[i], hi[j], [0, 0, 1]), group: 'capTop' });
    F.push({ v: orientTri([0, 0, -hh], lo[j], lo[i], [0, 0, -1]), group: 'capBot' });
    planes.push([out[0], out[1], 0, r * Math.cos(Math.PI / n)]);
  }
  return { kind: 'cylinder', faces: F, pieces: [planes], holes: [], anchor: [0, 0, 0], convex: true, size: [r, r, hh], verts: [...lo, ...hi] };
}

function sphere(r, nu, nv) {
  const F = []; const P = (i, j) => { const th = Math.PI * j / nv, ph = 2 * Math.PI * (i % nu) / nu; return [r * Math.sin(th) * Math.cos(ph), r * Math.sin(th) * Math.sin(ph), r * Math.cos(th)]; };
  const N = [0, 0, r], S = [0, 0, -r];
  const planes = [];
  const plane = (a, b, c) => { const n = norm(cross(sub(b, a), sub(c, a))); planes.push([n[0], n[1], n[2], dot(n, a)]); };
  for (let i = 0; i < nu; i++) {
    for (let j = 0; j < nv; j++) {
      const a = j === 0 ? N : P(i, j), b = j === 0 ? N : P(i + 1, j), c = j === nv - 1 ? S : P(i + 1, j + 1), d = j === nv - 1 ? S : P(i, j + 1);
      const mid = mul(add(add(P(i, j + 0.5), P(i + 1, j + 0.5)), [0, 0, 0]), 0.5);
      if (j === 0) { const t = orientTri(N, d, c, mid); F.push({ v: t, group: 'cap' }); plane(...t); }
      else if (j === nv - 1) { const t = orientTri(a, b, S, mid); F.push({ v: t, group: 'cap' }); plane(...t); }
      else { quad(F, a, b, c, d, mid, 'band'); const t = orientTri(a, b, c, mid); plane(...t); }
    }
  }
  const verts = [N, S]; for (let i = 0; i < nu; i++) for (let j = 1; j < nv; j++) verts.push(P(i, j));
  return { kind: 'sphere', faces: F, pieces: [planes], holes: [], anchor: [0, 0, 0], convex: true, size: [r, r, r], verts };
}

function torus(R0, r, nu, nv) {
  const F = []; const P = (i, j) => { const u = 2 * Math.PI * (i % nu) / nu, v = 2 * Math.PI * (j % nv) / nv; return [(R0 + r * Math.cos(v)) * Math.cos(u), (R0 + r * Math.cos(v)) * Math.sin(u), r * Math.sin(v)]; };
  const pieces = [];
  for (let i = 0; i < nu; i++) {
    const u0 = 2 * Math.PI * i / nu, u1 = 2 * Math.PI * (i + 1) / nu, um = (u0 + u1) / 2;
    const core = [R0 * Math.cos(um), R0 * Math.sin(um), 0];
    const planes = [[Math.sin(u0), -Math.cos(u0), 0, 0], [-Math.sin(u1), Math.cos(u1), 0, 0]];
    for (let j = 0; j < nv; j++) {
      const a = P(i, j), b = P(i + 1, j), c = P(i + 1, j + 1), d = P(i, j + 1);
      const out = sub(mul(add(add(a, b), add(c, d)), 0.25), core);
      quad(F, a, b, c, d, out, 'surface');
      let n = norm(cross(sub(b, a), sub(d, a))); if (dot(n, out) < 0) n = mul(n, -1);
      planes.push([n[0], n[1], n[2], dot(n, a)]);
    }
    pieces.push(planes);
  }
  const verts = []; for (let i = 0; i < nu; i++) for (let j = 0; j < nv; j++) verts.push(P(i, j));
  return { kind: 'torus', faces: F, pieces, holes: [], anchor: [R0, 0, 0], convex: false, size: [R0 + r, R0 + r, r], verts };
}

function hollowBox(hx, hy, hz, w, k) {
  const outer = boxFaces(hx, hy, hz, k, 'outer');
  const inner = boxFaces(hx - w, hy - w, hz - w, k, 'inner', true).map((f) => Object.assign(f, { cavity: true }));
  return { kind: 'hollowBox', faces: outer.concat(inner), pieces: [boxPlanes(hx, hy, hz)], holes: [boxPlanes(hx - w, hy - w, hz - w)], anchor: [hx - w / 2, 0, 0], convex: false, size: [hx, hy, hz], wall: w, sealed: true, verts: corners(hx, hy, hz) };
}

function cup(hx, hy, hz, w) {
  const F = [];
  const O = [[-hx, -hy], [hx, -hy], [hx, hy], [-hx, hy]], I = [[-hx + w, -hy + w], [hx - w, -hy + w], [hx - w, hy - w], [-hx + w, hy - w]];
  const at = (q, z) => [q[0], q[1], z];
  const zb = -hz, zt = hz, zf = -hz + w;
  quad(F, at(O[0], zb), at(O[1], zb), at(O[2], zb), at(O[3], zb), [0, 0, -1], 'bottom');
  quad(F, at(I[0], zf), at(I[1], zf), at(I[2], zf), at(I[3], zf), [0, 0, 1], 'floor');
  for (let i = 0; i < 4; i++) {
    const j = (i + 1) % 4; const mo = [(O[i][0] + O[j][0]) / 2, (O[i][1] + O[j][1]) / 2, 0];
    const outN = norm([mo[0] === 0 ? 0 : Math.sign(mo[0]), mo[1] === 0 ? 0 : Math.sign(mo[1]), 0]);
    quad(F, at(O[i], zb), at(O[j], zb), at(O[j], zt), at(O[i], zt), outN, 'wall' + i);
    quad(F, at(O[i], zt), at(O[j], zt), at(I[j], zt), at(I[i], zt), [0, 0, 1], 'rim');
    quad(F, at(I[i], zf), at(I[j], zf), at(I[j], zt), at(I[i], zt), mul(outN, -1), 'inwall' + i);
  }
  return { kind: 'cup', faces: F, pieces: [boxPlanes(hx, hy, hz)], holes: [[[1, 0, 0, hx - w], [-1, 0, 0, hx - w], [0, 1, 0, hy - w], [0, -1, 0, hy - w], [0, 0, -1, hz - w]]], anchor: [0, 0, -hz + w / 2], convex: false, size: [hx, hy, hz], verts: corners(hx, hy, hz) };
}

/* ------------------------------------------------------------------ placed primitives and membership */
function place(prim, M, t) {
  prim.M = M; prim.t = t;
  prim.world = prim.faces.map((f) => ({ v: f.v.map((p) => add(rot(M, p), t)), group: f.group, cavity: !!f.cavity }));
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  for (const f of prim.world) for (const p of f.v) for (let k = 0; k < 3; k++) { lo[k] = Math.min(lo[k], p[k]); hi[k] = Math.max(hi[k], p[k]); }
  prim.lo = lo; prim.hi = hi;
  return prim;
}
const inPoly = (planes, p, margin) => { for (const q of planes) if (q[0] * p[0] + q[1] * p[1] + q[2] * p[2] > q[3] - (margin || 0)) return false; return true; };
function containsLocal(prim, p, filled, margin) {
  let inside = false; for (const pc of prim.pieces) if (inPoly(pc, p, margin)) { inside = true; break; }
  if (!inside) return false;
  if (!filled || !prim.sealed) for (const h of prim.holes) if (inPoly(h, p, -(margin || 0))) return false;
  return true;
}
function contains(prim, p, filled, margin) {
  if (p[0] < prim.lo[0] || p[1] < prim.lo[1] || p[2] < prim.lo[2] || p[0] > prim.hi[0] || p[1] > prim.hi[1] || p[2] > prim.hi[2]) return false;
  return containsLocal(prim, rotT(prim.M, sub(p, prim.t)), filled, margin);
}
const inUnion = (prims, p, filled) => { for (const q of prims) if (contains(q, p, filled)) return true; return false; };

function meshVolume(world) { let s = 0; for (const f of world) { const [a, b, c] = f.v; s += dot(a, cross(b, c)); } return s / 6; }

/* stratified Monte Carlo over the bounding box: G^3 cells, one jittered sample each, `passes` independent passes */
function mcVolume(prims, R, G, passes) {
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  for (const q of prims) for (let k = 0; k < 3; k++) { lo[k] = Math.min(lo[k], q.lo[k]); hi[k] = Math.max(hi[k], q.hi[k]); }
  const d = [0, 1, 2].map((k) => (hi[k] - lo[k]) / G); const cellV = d[0] * d[1] * d[2];
  const vs = [], fs_ = [];
  for (let p = 0; p < passes; p++) {
    let n = 0, nf = 0;
    for (let i = 0; i < G; i++) for (let j = 0; j < G; j++) for (let k = 0; k < G; k++) {
      const x = [lo[0] + (i + R()) * d[0], lo[1] + (j + R()) * d[1], lo[2] + (k + R()) * d[2]];
      let a = false, b = false;
      for (const q of prims) {
        if (x[0] < q.lo[0] || x[1] < q.lo[1] || x[2] < q.lo[2] || x[0] > q.hi[0] || x[1] > q.hi[1] || x[2] > q.hi[2]) continue;
        const l = rotT(q.M, sub(x, q.t));
        if (!a && containsLocal(q, l, false)) a = true;
        if (!b && containsLocal(q, l, true)) b = true;
        if (a && b) break;
      }
      if (a) n++; if (b) nf++;
    }
    vs.push(n * cellV); fs_.push(nf * cellV);
  }
  const stat = (a) => { const m = a.reduce((s, x) => s + x, 0) / a.length; const v = a.reduce((s, x) => s + (x - m) ** 2, 0) / (a.length - 1); return [m, Math.sqrt(v / a.length)]; };
  const [v, vs_] = stat(vs), [f, fsg] = stat(fs_);
  return { volume: v, sigma: vs_, fillVolume: f, fillSigma: fsg, lo, hi };
}

/* empty cells of a G^3 grid (filled membership) not reachable from outside: undesigned enclosed voids */
function enclosedVoidCells(prims, G) {
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  for (const q of prims) for (let k = 0; k < 3; k++) { lo[k] = Math.min(lo[k], q.lo[k]); hi[k] = Math.max(hi[k], q.hi[k]); }
  const n = G + 2; const d = [0, 1, 2].map((k) => (hi[k] - lo[k]) / G);
  const solid = new Uint8Array(n * n * n);
  for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) for (let k = 0; k < n; k++) {
    const x = [lo[0] + (i - 0.5) * d[0], lo[1] + (j - 0.5) * d[1], lo[2] + (k - 0.5) * d[2]];
    if (inUnion(prims, x, true)) solid[(i * n + j) * n + k] = 1;
  }
  const seen = new Uint8Array(n * n * n); const st = [0]; seen[0] = 1;
  while (st.length) {
    const c = st.pop(); const i = Math.floor(c / (n * n)), j = Math.floor(c / n) % n, k = c % n;
    for (const [a, b, e] of [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]) {
      const I = i + a, J = j + b, K = k + e; if (I < 0 || J < 0 || K < 0 || I >= n || J >= n || K >= n) continue;
      const q = (I * n + J) * n + K; if (seen[q] || solid[q]) continue; seen[q] = 1; st.push(q);
    }
  }
  let enclosed = 0; for (let q = 0; q < n * n * n; q++) if (!solid[q] && !seen[q]) enclosed++;
  return enclosed;
}

/* ------------------------------------------------------------------ case construction */
function randomPrimitive(R, size, opts) {
  opts = opts || {};
  const kinds = opts.kinds || ['box', 'box', 'cylinder', 'sphere', 'torus'];
  const kind = R.pick(kinds);
  const s = size;
  if (kind === 'box') return box(s * R.range(0.2, 0.6), s * R.range(0.2, 0.6), s * R.range(0.2, 0.6), R.int(1, 4));
  if (kind === 'cylinder') return cylinder(s * R.range(0.12, 0.35), s * R.range(0.2, 0.6), R.int(10, 40));
  if (kind === 'sphere') return sphere(s * R.range(0.2, 0.45), R.int(12, 28), R.int(6, 14));
  const R0 = s * R.range(0.25, 0.45); return torus(R0, R0 * R.range(0.2, 0.45), R.int(16, 32), R.int(8, 14));
}

function pointInside(R, prim, tries) {
  for (let t = 0; t < (tries || 2000); t++) {
    const p = [R.range(prim.lo[0], prim.hi[0]), R.range(prim.lo[1], prim.hi[1]), R.range(prim.lo[2], prim.hi[2])];
    const l = rotT(prim.M, sub(p, prim.t));
    if (containsLocal(prim, l, false, 1e-3 * Math.max(...prim.size))) return p;
  }
  return add(rot(prim.M, prim.anchor), prim.t);
}

function attach(R, cluster, prim, M) { // put prim's anchor at a point inside an existing member: guaranteed overlap
  const host = R.pick(cluster.filter((q) => !q.noAttach));
  const p = pointInside(R, host);
  M = M || randomRotation(R);
  return place(prim, M, sub(p, rot(M, prim.anchor)));
}

function dyadic(x, step) { return Math.max(step, Math.round(x / step) * step); }

function buildCase(idx, baseSeed) {
  const families = ['overlap', 'touching', 'coplanar', 'nested', 'hollow', 'cup', 'thin', 'open-pieces', 'mixed'];
  const difficulty = 1 + Math.floor(idx / 20);
  const family = families[idx % families.length];
  for (let attempt = 0; attempt < 20; attempt++) {
    const seed = (baseSeed * 1000003 + idx * 7919 + attempt * 104729) >>> 0;
    const R = rng(seed);
    const S = R.pick([1, 10, 50, 200]) * R.range(0.8, 1.25);
    // translations are rounded to multiples of Q (a power of two), so axis-aligned parts built from multiples of Q
    // have exactly coincident faces, in double and in float32
    const Q = 2 ** Math.floor(Math.log2(S / 64));
    const qv = (v) => v.map((x) => Math.round(x / Q) * Q);
    const nPer = [2, 3, 4, 5, 7][difficulty - 1];
    const nClusters = difficulty <= 2 ? 1 : difficulty === 3 ? R.int(1, 2) : 2;
    const clusters = []; const notes = [];
    let cavities = 0; const cartridgeClusters = [];
    let xCursor = 0;
    for (let c = 0; c < nClusters; c++) {
      const members = []; let cart = [];
      const fam = family === 'mixed' ? R.pick(families.slice(0, 8)) : family;
      if (c === 0) notes.push('family:' + fam);
      if (fam === 'hollow') {
        const hb = hollowBox(S * R.range(0.4, 0.6), S * R.range(0.3, 0.5), S * R.range(0.25, 0.4), S * R.range(0.03, 0.07), R.int(1, 3));
        place(hb, R.chance(0.5) ? IDENT : randomRotation(R), [0, 0, 0]); hb.noAttach = true; members.push(hb); cavities++;
        const nc = R.int(2, 2 + 2 * difficulty);
        const inner = hb.size.map((h) => h - hb.wall);
        for (let i = 0; i < nc; i++) {
          // a cartridge: small cylinder well inside the cavity, not touching the walls or the other cartridges
          for (let t = 0; t < 50; t++) {
            const r = Math.min(...inner) * R.range(0.08, 0.18), hh = Math.min(...inner) * R.range(0.15, 0.4);
            const cy = cylinder(r, hh, R.int(8, 20)); const M = randomRotation(R);
            const lp = inner.map((h) => R.range(-h, h) * 0.75);
            place(cy, M, add(rot(hb.M, lp), hb.t));
            const ok = cy.verts.every((v) => { const w = add(rot(M, v), cy.t); const l = rotT(hb.M, sub(w, hb.t)); return inner.every((h, k) => Math.abs(l[k]) < h - 0.04 * Math.min(...inner)); });
            const sep = cart.every((o) => cy.lo.some((v, k) => v > o.hi[k] + 0.02 * S) || cy.hi.some((v, k) => v < o.lo[k] - 0.02 * S));
            if (ok && sep) { cy.inCavity = true; cart.push(cy); break; }
          }
        }
      } else if (fam === 'cup') {
        const cu = cup(S * R.range(0.3, 0.5), S * R.range(0.3, 0.5), S * R.range(0.25, 0.45), S * R.range(0.04, 0.08));
        place(cu, R.chance(0.5) ? IDENT : randomRotation(R), [0, 0, 0]); cu.noAttach = true; members.push(cu);
        // a foot under the cup: box overlapping the bottom slab
        const ft = box(cu.size[0] * R.range(0.2, 0.5), cu.size[1] * R.range(0.2, 0.5), cu.size[2] * 0.3, R.int(1, 2));
        place(ft, cu.M, add(rot(cu.M, [0, 0, -cu.size[2] - ft.size[2] * 0.5]), cu.t)); members.push(ft);
      } else if (fam === 'touching' || fam === 'coplanar') {
        const axisAligned = R.chance(0.5); const step = Q;
        const dims = () => [dyadic(S * R.range(0.15, 0.4), step), dyadic(S * R.range(0.15, 0.4), step), dyadic(S * R.range(0.15, 0.4), step)];
        const d0 = dims(); const M = axisAligned ? IDENT : randomRotation(R);
        const b0 = place(box(d0[0], d0[1], d0[2], R.int(1, 3)), M, [0, 0, 0]); members.push(b0);
        for (let i = 1; i < nPer; i++) {
          const host = R.pick(members.filter((q) => q.kind === 'box'));
          const d = dims(); const ax = R.int(0, 2), sg = R.pick([-1, 1]);
          const off = [0, 0, 0];
          // local offset relative to host: flush on face (touching) or sharing a face plane while overlapping (coplanar)
          for (let k = 0; k < 3; k++) off[k] = dyadic(R.range(-0.5, 0.5) * host.size[k], step) * (R.chance(0.5) ? 1 : -1);
          if (fam === 'touching') off[ax] = sg * (host.size[ax] + d[ax]);
          else off[ax] = sg * (host.size[ax] - d[ax]); // same outer plane on that side, overlapping volume
          // make sure the faces overlap in area (touching) / the volumes overlap (coplanar)
          for (let k = 0; k < 3; k++) if (k !== ax) off[k] = Math.sign(off[k]) * Math.min(Math.abs(off[k]), host.size[k] + d[k] - 2 * step);
          if (fam === 'coplanar') for (let k = 0; k < 3; k++) if (k !== ax) off[k] = Math.sign(off[k]) * Math.min(Math.abs(off[k]), Math.max(0, host.size[k] - step));
          const hostLocalT = rotT(M, host.t);
          members.push(place(box(d[0], d[1], d[2], R.int(1, 3)), M, rot(M, add(hostLocalT, off))));
        }
        notes.push(axisAligned ? 'axis-aligned' : 'rotated');
      } else if (fam === 'nested') {
        const host = place(randomPrimitive(R, S, { kinds: ['box', 'sphere', 'cylinder'] }), randomRotation(R), [0, 0, 0]); members.push(host);
        const nn = Math.max(1, nPer - 1);
        for (let i = 0; i < nn; i++) {
          if (i % 2 === 0) { // fully inside the host
            for (let t = 0; t < 100; t++) {
              const p = randomPrimitive(R, Math.min(...host.size) * R.range(0.3, 0.8), { kinds: ['box', 'sphere', 'cylinder'] });
              const M = randomRotation(R); const c = pointInside(R, host);
              place(p, M, sub(c, rot(M, p.anchor)));
              if (p.verts.every((v) => containsLocal(host, rotT(host.M, sub(add(rot(M, v), p.t), host.t)), false, 1e-4 * S))) { p.enclosed = true; members.push(p); break; }
            }
          } else members.push(attach(R, members, randomPrimitive(R, S * 0.6)));
        }
      } else if (fam === 'thin') {
        members.push(place(randomPrimitive(R, S, { kinds: ['box', 'cylinder', 'sphere'] }), randomRotation(R), [0, 0, 0]));
        for (let i = 1; i < nPer; i++) {
          const t = S * R.range(0.004, 0.02);
          const p = R.chance(0.6) ? box(S * R.range(0.2, 0.5), S * R.range(0.15, 0.4), t, 1) : cylinder(t * R.range(1, 2), S * R.range(0.2, 0.5), R.int(6, 12));
          members.push(attach(R, members, p));
        }
      } else { // overlap, open-pieces
        members.push(place(randomPrimitive(R, S), randomRotation(R), [0, 0, 0]));
        for (let i = 1; i < nPer; i++) members.push(attach(R, members, randomPrimitive(R, S * R.range(0.5, 1))));
      }
      // translate the cluster next to the previous one with a clear gap
      const all = members.concat(cart);
      const lo = [0, 1, 2].map((k) => Math.min(...all.map((q) => q.lo[k]))), hi = [0, 1, 2].map((k) => Math.max(...all.map((q) => q.hi[k])));
      const shift = qv([xCursor - lo[0], -(lo[1] + hi[1]) / 2, -(lo[2] + hi[2]) / 2]);
      for (const q of all) place(q, q.M, add(q.t, shift));
      xCursor += hi[0] - lo[0] + S * 0.3;
      clusters.push(members); if (cart.length) cartridgeClusters.push(...cart.map((x) => [x]));
    }
    const prims = clusters.flat().concat(cartridgeClusters.flat());
    // global offset (some models sit far from the origin)
    const far = qv(R.chance(0.15) ? [S * R.range(20, 100), S * R.range(-50, 50), S * R.range(-50, 50)] : [R.range(-S, S), R.range(-S, S), R.range(-S, S)]);
    for (const q of prims) place(q, q.M, add(q.t, far));
    if (far[0] > S * 10) notes.push('far-from-origin');
    // undesigned enclosed voids?
    const voids = enclosedVoidCells(prims, 64);
    if (voids > 0) continue;
    return { idx, seed, difficulty, family, prims, clusters, cartridgeClusters, cavities, notes, R, S };
  }
  throw new Error('could not build case ' + idx);
}

/* ------------------------------------------------------------------ damage */
function key(p) { return Math.fround(p[0]) + ',' + Math.fround(p[1]) + ',' + Math.fround(p[2]); }

function damage(cs) {
  const { R, difficulty, prims } = cs;
  const soup = []; // {v:[p,p,p], prim, group, cavity}
  prims.forEach((q, i) => { for (const f of q.world) soup.push({ v: f.v.slice(), prim: i, group: f.group, cavity: f.cavity, kind: q.kind }); });
  const ops = [];
  const lo = [0, 1, 2].map((k) => Math.min(...prims.map((q) => q.lo[k]))), hi = [0, 1, 2].map((k) => Math.max(...prims.map((q) => q.hi[k])));
  const diag = Math.hypot(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]);
  const curved = (f) => f.kind === 'sphere' || f.kind === 'torus' || f.group === 'side';
  const del = new Set();
  const live = () => soup.filter((f, i) => !del.has(i));
  // every deleted patch must stay a separate hole: a patch may not touch (share a corner with) another patch,
  // otherwise two planar holes can join into one loop whose filling is ambiguous
  const usedCorner = new Map(); let patchNo = 0;
  const deletePatch = (faces) => {
    const keys = new Set(); for (const j of faces) for (const p of soup[j].v) keys.add(key(p));
    for (const k of keys) if (usedCorner.has(k)) return false;
    patchNo++; for (const k of keys) usedCorner.set(k, patchNo); for (const j of faces) del.add(j);
    return true;
  };

  const pool = ['holes', 'flip', 'duplicate', 'tjunction', 'jitter', 'slivers', 'internal', 'copy', 'flipPart'];
  const fam = cs.family;
  const chosen = new Set();
  if (fam === 'open-pieces') { chosen.add('openFaces'); chosen.add('openCaps'); }
  const nOps = Math.min(pool.length, difficulty + (difficulty >= 4 ? 2 : 0));
  while (chosen.size < nOps + (fam === 'open-pieces' ? 2 : 0)) chosen.add(R.pick(pool));
  if (fam === 'coplanar') chosen.add('copy');
  const amt = difficulty; // intensity

  // whole-part operations first (they add faces that later damage may hit)
  if (chosen.has('copy')) {
    const cand = prims.map((q, i) => i).filter((i) => !prims[i].noAttach && prims[i].kind !== 'hollowBox');
    if (cand.length) { const i = R.pick(cand); for (const f of prims[i].world) soup.push({ v: f.v.slice(), prim: i, group: f.group, kind: prims[i].kind }); ops.push('copy part ' + i + ' (' + prims[i].kind + ')'); }
  }
  if (chosen.has('openCaps')) {
    const cyl = prims.map((q, i) => i).filter((i) => prims[i].kind === 'cylinder');
    for (const i of cyl) {
      const g = R.pick(['capTop', 'capBot', 'both']); const done = [];
      for (const cap of ['capTop', 'capBot']) if (g === cap || g === 'both') { const fs_ = []; soup.forEach((f, j) => { if (f.prim === i && f.group === cap) fs_.push(j); }); if (deletePatch(fs_)) done.push(cap); }
      if (done.length) ops.push(`open cylinder ${i} (${done.join('+')})`);
    }
  }
  if (chosen.has('openFaces')) {
    const bx = prims.map((q, i) => i).filter((i) => prims[i].kind === 'box');
    for (const i of bx) { if (!R.chance(0.7)) continue; const g = R.pick(['face0-', 'face0+', 'face1-', 'face1+', 'face2-', 'face2+']); const fs_ = []; soup.forEach((f, j) => { if (f.prim === i && f.group === g) fs_.push(j); }); if (deletePatch(fs_)) ops.push(`box ${i} missing ${g}`); }
  }
  if (chosen.has('holes')) {
    // isolated deleted faces and small patches inside one planar face group (curved surfaces: at most 2 faces)
    const adj = new Map(); soup.forEach((f, i) => { for (const p of f.v) { const k = key(p); if (!adj.has(k)) adj.set(k, []); adj.get(k).push(i); } });
    const nh = R.int(1, 2 * amt);
    let made = 0;
    for (let h = 0; h < nh * 4 && made < nh; h++) {
      const s = R.int(0, soup.length - 1); const f0 = soup[s]; if (del.has(s) || f0.cavity && R.chance(0.5)) continue;
      const lim = curved(f0) ? R.int(1, 2) : R.int(1, 2 + 2 * amt);
      const patch = [s]; const seen = new Set(patch);
      for (let q = 0; q < patch.length && patch.length < lim; q++) for (const p of soup[patch[q]].v) for (const g of adj.get(key(p)) || []) {
        if (patch.length >= lim) break;
        if (!seen.has(g) && soup[g].prim === f0.prim && soup[g].group === f0.group && !del.has(g)) { seen.add(g); patch.push(g); }
      }
      if (!deletePatch(patch)) continue;
      made++; ops.push(`hole: ${patch.length} faces of part ${f0.prim} ${f0.group}`);
    }
  }
  // apply deletions now so later operations act on what is left
  let cur = live();
  if (chosen.has('flipPart')) {
    // only parts whose surface is partly exposed (some corner outside every other part) and that are not inside a
    // sealed cavity: an inverted part hidden inside others could stand for a cavity, which would change the truth
    const exposed = (i) => prims[i].verts.some((v) => { const w = add(rot(prims[i].M, v), prims[i].t); return prims.every((q, j) => j === i || !contains(q, w, true, -1e-3 * cs.S)); });
    const cand = prims.map((q, i) => i).filter((i) => !prims[i].enclosed && !prims[i].inCavity && prims[i].kind !== 'hollowBox' && prims[i].kind !== 'cup' && exposed(i));
    if (cand.length) { const i = R.pick(cand); for (const f of cur) if (f.prim === i) f.v = [f.v[0], f.v[2], f.v[1]]; ops.push('whole part ' + i + ' inverted'); }
  }
  if (chosen.has('flip')) {
    const n = Math.max(1, Math.round(cur.length * 0.01 * amt * R.range(0.5, 1.5)));
    for (let i = 0; i < n; i++) { const f = R.pick(cur); f.v = [f.v[0], f.v[2], f.v[1]]; }
    ops.push(`${n} faces flipped`);
  }
  if (chosen.has('tjunction')) {
    const n = Math.max(1, Math.round(cur.length * 0.01 * amt * R.range(0.5, 2)));
    const extra = [];
    for (let i = 0; i < n; i++) {
      const f = R.pick(cur); const e = R.int(0, 2); const a = f.v[e], b = f.v[(e + 1) % 3], c = f.v[(e + 2) % 3];
      const m = lerp(a, b, R.pick([0.5, 0.25, 0.75, R.range(0.1, 0.9)]));
      f.v = [a, m, c]; extra.push({ v: [m, b, c], prim: f.prim, group: f.group, kind: f.kind });
    }
    cur = cur.concat(extra); ops.push(`${n} T-junctions`);
  }
  if (chosen.has('duplicate')) {
    const n = Math.max(1, Math.round(cur.length * 0.005 * amt * R.range(0.5, 2)));
    const extra = []; for (let i = 0; i < n; i++) { const f = R.pick(cur); extra.push({ v: R.chance(0.3) ? [f.v[0], f.v[2], f.v[1]] : f.v.slice(), prim: f.prim, group: f.group, kind: f.kind }); }
    cur = cur.concat(extra); ops.push(`${n} duplicate faces`);
  }
  if (chosen.has('slivers')) {
    const n = R.int(2, 6 * amt); const extra = [];
    for (let i = 0; i < n; i++) {
      const f = R.pick(cur); const e = R.int(0, 2); const a = f.v[e], b = f.v[(e + 1) % 3];
      const t = R.range(0.2, 0.8);
      if (R.chance(0.5)) extra.push({ v: [a, b, lerp(a, b, t)], prim: f.prim, group: 'sliver' }); // zero area on an edge
      else { const c = f.v[(e + 2) % 3]; extra.push({ v: [a, add(a, mul(sub(c, a), 1e-7)), b], prim: f.prim, group: 'needle' }); }
    }
    cur = cur.concat(extra); ops.push(`${n} slivers/needles`);
  }
  if (chosen.has('internal')) {
    const conv = prims.filter((q) => q.convex);
    const extra = []; let n = 0;
    for (let i = 0; i < amt * 2 && conv.length; i++) {
      const q = R.pick(conv); const m = 0.05 * Math.min(...q.size);
      const pts = []; for (let t = 0; t < 200 && pts.length < 3; t++) { const p = [R.range(q.lo[0], q.hi[0]), R.range(q.lo[1], q.hi[1]), R.range(q.lo[2], q.hi[2])]; if (containsLocal(q, rotT(q.M, sub(p, q.t)), false, m)) pts.push(p); }
      if (pts.length === 3) { extra.push({ v: pts, prim: -1, group: 'internal' }); n++; if (R.chance(0.5)) { extra.push({ v: [pts[0], pts[2], pts[1]], prim: -1, group: 'internal' }); } }
    }
    cur = cur.concat(extra); ops.push(`${n} internal sheets`);
  }
  if (chosen.has('jitter')) {
    // per corner (so shared corners come apart): relative to the weld tolerance of 1e-5 x diagonal
    const level = R.pick(difficulty <= 2 ? [0.3, 0.5] : [0.3, 0.9, 2, 5]);
    const mag = level * 1e-5 * diag; let n = 0;
    for (const f of cur) if (R.chance(0.3)) { f.v = f.v.map((p) => R.chance(0.5) ? add(p, mul(norm([R() - 0.5, R() - 0.5, R() - 0.5]), mag * R())) : p); n++; }
    ops.push(`jitter ${level} x weld tolerance on ${n} faces`);
  }
  // shuffle face order (files from games come in any order)
  for (let i = cur.length - 1; i > 0; i--) { const j = Math.floor(R() * (i + 1)); const t = cur[i]; cur[i] = cur[j]; cur[j] = t; }
  return { faces: cur, ops, diag };
}

/* ------------------------------------------------------------------ main */
function generate(idx, baseSeed) {
  const cs = buildCase(idx, baseSeed);
  const mc = mcVolume(cs.prims, rng(cs.seed ^ 0x9e3779b9), 80, 6);
  const dm = damage(cs);
  const tris = new Float64Array(dm.faces.length * 9);
  dm.faces.forEach((f, i) => { for (let c = 0; c < 3; c++) for (let k = 0; k < 3; k++) tris[i * 9 + c * 3 + k] = f.v[c][k]; });
  const nonCart = cs.clusters.length, cart = cs.cartridgeClusters.length;
  const id = `fz${String(idx + 1).padStart(3, '0')}-d${cs.difficulty}-${cs.family}`;
  return {
    id, tris, entry: {
      id, file: id + '.stl', index: idx, seed: cs.seed, difficulty: cs.difficulty, family: cs.family, notes: cs.notes,
      parts: cs.prims.map((q) => q.kind), ops: dm.ops, triangles: dm.faces.length,
      truth: {
        volume: mc.volume, volumeSigma: mc.sigma, fillVolume: mc.fillVolume, fillVolumeSigma: mc.fillSigma,
        shells: nonCart + cart + cs.cavities, fillShells: nonCart,
        partsMeshVolume: cs.prims.reduce((s, q) => s + meshVolume(q.world), 0),
      },
      bbox: { min: mc.lo, max: mc.hi, diag: dm.diag },
    },
  };
}

function selftest() {
  // 1. every primitive mesh is closed and its mesh volume matches the Monte Carlo volume of its convex pieces
  const S = require('./score.js');
  const R = rng(7); let bad = 0;
  const mk = [() => box(1, 0.7, 0.4, 3), () => cylinder(0.5, 0.8, 17), () => sphere(0.8, 20, 10), () => torus(0.8, 0.3, 24, 12), () => hollowBox(1, 0.8, 0.6, 0.1, 2), () => cup(0.9, 0.7, 0.5, 0.1)];
  for (const f of mk) {
    const p = place(f(), randomRotation(R), [R.range(-5, 5), R.range(-5, 5), R.range(-5, 5)]);
    const tris = new Float64Array(p.world.length * 9); p.world.forEach((t, i) => t.v.forEach((v, c) => { for (let k = 0; k < 3; k++) tris[i * 9 + c * 3 + k] = v[k]; }));
    const sc = S.scoreMesh(tris);
    const mv = meshVolume(p.world); const mc = mcVolume([p], rng(3), 80, 6);
    const rel = Math.abs(mc.volume - mv) / mv;
    const ok = sc.closed && sc.oriented && sc.selfIntersections === 0 && rel < Math.max(5 * mc.sigma / mv, 2e-3) && sc.volume > 0 && Math.abs(sc.volume - mv) / mv < 1e-5;
    if (!ok) bad++;
    console.log(`${ok ? 'ok  ' : 'FAIL'} ${p.kind.padEnd(10)} closed=${sc.closed} oriented=${sc.oriented} si=${sc.selfIntersections} mesh=${mv.toPrecision(7)} mc=${mc.volume.toPrecision(7)} +-${mc.sigma.toPrecision(2)} (rel ${(rel * 100).toFixed(4)} %)`);
  }
  // 2. two disjoint primitives: MC union = sum of mesh volumes
  const a = place(sphere(1, 24, 12), randomRotation(R), [0, 0, 0]), b = place(torus(1, 0.3, 20, 10), randomRotation(R), [4, 0, 0]);
  const mc = mcVolume([a, b], rng(5), 80, 6); const sum = meshVolume(a.world) + meshVolume(b.world);
  const rel = Math.abs(mc.volume - sum) / sum; const ok2 = rel < Math.max(5 * mc.sigma / sum, 2e-3); if (!ok2) bad++;
  console.log(`${ok2 ? 'ok  ' : 'FAIL'} disjoint union mc=${mc.volume.toPrecision(7)} sum=${sum.toPrecision(7)} rel ${(rel * 100).toFixed(4)} %`);
  // 3. two identical overlapping boxes offset by half: exact union volume
  const b1 = place(box(1, 1, 1, 1), IDENT, [0, 0, 0]), b2 = place(box(1, 1, 1, 1), IDENT, [1, 1, 1]);
  const mc3 = mcVolume([b1, b2], rng(9), 80, 6); const ex = 8 + 8 - 1; const rel3 = Math.abs(mc3.volume - ex) / ex; const ok3 = rel3 < 1e-3; if (!ok3) bad++;
  console.log(`${ok3 ? 'ok  ' : 'FAIL'} overlapping boxes mc=${mc3.volume.toPrecision(7)} exact=${ex} rel ${(rel3 * 100).toFixed(4)} %`);
  // 4. generated cases: the undamaged parts, measured by an independent method (non-zero winding rule along rays,
  //    score.js), agree with the Monte Carlo truth
  let worst = 0;
  for (let i = 0; i < 100; i += 7) {
    const cs = buildCase(i, 1); const mcv = mcVolume(cs.prims, rng(cs.seed ^ 0x9e3779b9), 80, 6);
    const faces = cs.prims.flatMap((q) => q.world);
    const tris = new Float64Array(faces.length * 9); faces.forEach((t, j) => t.v.forEach((v, c) => { for (let k = 0; k < 3; k++) tris[j * 9 + c * 3 + k] = v[k]; }));
    const rv = S.rayVolume(tris, 200).winding; const rel = Math.abs(rv - mcv.volume) / mcv.volume; worst = Math.max(worst, rel);
    const ok = rel < 0.003; if (!ok) bad++;
    console.log(`${ok ? 'ok  ' : 'FAIL'} case ${i + 1} (${cs.family}) truth ${mcv.volume.toPrecision(7)} rays ${rv.toPrecision(7)} rel ${(rel * 100).toFixed(3)} %`);
  }
  console.log(`worst ray/MC disagreement ${(worst * 100).toFixed(3)} % (ray grid discretisation, 200x200 rays)`);
  process.exit(bad ? 1 : 0);
}

if (require.main === module) {
  const a = process.argv.slice(2);
  const opt = (k, d) => { const i = a.indexOf(k); return i >= 0 ? a[i + 1] : d; };
  if (a.includes('--selftest')) selftest();
  else {
    const count = +opt('--count', 100), seed = +opt('--seed', 1), out = path.resolve(opt('--out', path.join(__dirname, 'fuzz'))), only = opt('--only', null);
    fs.mkdirSync(out, { recursive: true });
    const manifest = []; const t0 = Date.now();
    for (let i = 0; i < count; i++) {
      const g = generate(i, seed);
      if (only && g.id !== only) continue;
      fs.writeFileSync(path.join(out, g.entry.file), writeBinarySTL(g.tris, undefined, 'watertight bench fuzz ' + g.id));
      manifest.push(g.entry);
      const t = g.entry.truth;
      console.log(`${g.id.padEnd(28)} ${String(g.entry.triangles).padStart(6)} tris  vol ${t.volume.toPrecision(6)} +-${(t.volumeSigma / t.volume * 100).toFixed(3)}%  fill ${t.fillVolume.toPrecision(6)}  shells ${t.shells}/${t.fillShells}  ${g.entry.ops.length} ops`);
    }
    fs.writeFileSync(path.join(out, 'manifest.json'), JSON.stringify({ generator: 'tests/bench/fuzz.js', seed, count, cases: manifest }, null, 1));
    console.log(`${manifest.length} cases -> ${out} (${((Date.now() - t0) / 1000).toFixed(0)} s)`);
  }
}

module.exports = { generate, rng };
