#!/usr/bin/env node
/* Independent referee for repaired STL files. Shares no code with src/engine.js.

   node tests/bench/score.js output.stl [--input input.stl] [--truth-volume V] [--truth-shells N] [--samples N] [--json]

   Library: const S = require('./score.js');
     S.scoreMesh(trisOut, { input: trisIn, truthVolume, truthShells, samples }) -> metrics object (see README.md)
     S.inputProfile(trisIn) -> the same topology metrics plus a ray-cast volume estimate, for the INPUT file

   Definitions (all on the file's float32 positions, vertices welded only when bit-identical):
   - closed:          every undirected edge is used by exactly 2 faces (openEdges = edges with 1, nonManifoldEdges = >2)
   - oriented:        closed, edge-manifold, and no directed edge occurs twice (sameDirEdges = 0)
   - manifold:        edge-manifold AND vertex-manifold (the faces around every vertex form a single fan)
   - degenerateFaces: area <= (1e-7 * bbox diagonal)^2 (same rule as tools/verify_stl.py), incl. repeated corners
   - selfIntersections: pairs of faces whose interiors cross: each has corners on both sides of the other's plane by
                      more than eps and their spans along the planes' intersection line overlap by more than eps.
                      eps = max(1e-9 * diag, 4 float32 steps at the largest coordinate) like tools/verify_stl.py.
                      Unlike verify_stl.py, pairs that share one vertex are tested too (crossing beyond the shared
                      corner); pairs sharing an edge cannot cross, they are checked for folding onto each other.
   - coplanarOverlaps: pairs of faces in the same plane (within eps) whose interiors overlap by more than eps
                      (folds, internal duplicate sheets, faces lying on faces); exact duplicates are counted in
                      duplicateFaces instead.
   - shells:          vertex-connected face components (as tools/verify_stl.py)
   - volume:          signed volume (divergence theorem)
   - deviation:       N area-weighted random points (seeded) on one surface, distance to the other surface (BVH
                      closest point), divided by the INPUT bounding-box diagonal. outToIn = points on the output.
*/
'use strict';
const fs = require('fs');
const { readSTL } = require('./lib/meshio.js');

/* ------------------------------------------------------------------ utilities */
function rng(seed) { // mulberry32
  let a = seed >>> 0;
  return () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

function bboxOf(P, n3) {
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < n3; i += 3) for (let k = 0; k < 3; k++) { const v = P[i + k]; if (v < lo[k]) lo[k] = v; if (v > hi[k]) hi[k] = v; }
  const diag = n3 ? Math.hypot(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]) : 0;
  return { lo, hi, diag };
}

/* exact weld: identical coordinates (with -0 == +0) become one vertex */
function weld(tris) {
  const nc = tris.length / 3;
  const P = new Float64Array(tris.length);
  for (let i = 0; i < tris.length; i++) P[i] = tris[i] + 0; // -0 -> +0
  const U = new Uint32Array(P.buffer);
  let size = 1; while (size < nc * 2) size <<= 1; const mask = size - 1;
  const table = new Int32Array(size).fill(-1);
  const V = new Float64Array(nc * 3); let nv = 0;
  const F = new Int32Array(nc);
  for (let c = 0; c < nc; c++) {
    const u = c * 6;
    let h = 0x811c9dc5;
    for (let k = 0; k < 6; k++) { h ^= U[u + k]; h = Math.imul(h, 0x01000193); h ^= h >>> 15; }
    let s = h & mask;
    const x = P[c * 3], y = P[c * 3 + 1], z = P[c * 3 + 2];
    for (;;) {
      const v = table[s];
      if (v < 0) { table[s] = nv; V[nv * 3] = x; V[nv * 3 + 1] = y; V[nv * 3 + 2] = z; F[c] = nv++; break; }
      if (V[v * 3] === x && V[v * 3 + 1] === y && V[v * 3 + 2] === z) { F[c] = v; break; }
      s = (s + 1) & mask;
    }
  }
  return { V: V.subarray(0, nv * 3), F, nv, nf: nc / 3 };
}

/* ------------------------------------------------------------------ topology */
function topology(m) {
  const { F, nv, nf } = m;
  const und = new Float64Array(nf * 3), dir = new Float64Array(nf * 3);
  for (let f = 0; f < nf; f++) for (let e = 0; e < 3; e++) {
    const a = F[f * 3 + e], b = F[f * 3 + (e + 1) % 3];
    und[f * 3 + e] = a < b ? a * nv + b : b * nv + a;
    dir[f * 3 + e] = a * nv + b;
  }
  und.sort(); dir.sort();
  let open = 0, nm = 0, edges = 0, loopEdges = 0;
  for (let i = 0; i < und.length;) {
    let j = i + 1; while (j < und.length && und[j] === und[i]) j++;
    const c = j - i; edges++;
    // an edge from a vertex to itself (a face with a repeated corner) is counted like any other edge, as
    // tools/verify_stl.py does; loopEdges says how many there are
    const a = Math.floor(und[i] / nv), b = und[i] - a * nv;
    if (a === b) loopEdges++;
    if (c === 1) open++; else if (c > 2) nm++;
    i = j;
  }
  let sameDir = 0;
  for (let i = 0; i < dir.length;) { let j = i + 1; while (j < dir.length && dir[j] === dir[i]) j++; if (j - i > 1) sameDir++; i = j; }
  // duplicate faces: same vertex set
  const fk = []; let dup = 0;
  for (let f = 0; f < nf; f++) { const t = [F[f * 3], F[f * 3 + 1], F[f * 3 + 2]].sort((p, q) => p - q); fk.push(t[0] + ',' + t[1] + ',' + t[2]); }
  fk.sort(); for (let i = 1; i < fk.length; i++) if (fk[i] === fk[i - 1]) dup++;
  // vertex manifoldness: link of every vertex is one connected piece
  const deg = new Int32Array(nv + 1);
  for (let i = 0; i < nf * 3; i++) deg[F[i] + 1]++;
  for (let v = 0; v < nv; v++) deg[v + 1] += deg[v];
  const inc = new Int32Array(nf * 3); const fill = deg.slice(0, nv);
  for (let f = 0; f < nf; f++) for (let e = 0; e < 3; e++) inc[fill[F[f * 3 + e]]++] = f;
  let nmVerts = 0;
  const loc = [], par = [];
  const find = (x) => { while (par[x] !== x) { par[x] = par[par[x]]; x = par[x]; } return x; };
  for (let v = 0; v < nv; v++) {
    const s = deg[v], t = deg[v + 1]; if (t - s < 2) continue;
    loc.length = 0; par.length = 0;
    const id = (w) => { let i = loc.indexOf(w); if (i < 0) { i = loc.length; loc.push(w); par.push(i); } return i; };
    let ok = true;
    for (let i = s; i < t; i++) {
      const f = inc[i]; const a = F[f * 3], b = F[f * 3 + 1], c = F[f * 3 + 2];
      let u, w; if (a === v) { u = b; w = c; } else if (b === v) { u = c; w = a; } else { u = a; w = b; }
      if (u === v || w === v || u === w) { ok = false; continue; } // degenerate face: ignore for the fan test
      const iu = find(id(u)), iw = find(id(w)); if (iu !== iw) par[iu] = iw;
    }
    void ok;
    let roots = 0; for (let i = 0; i < par.length; i++) if (find(i) === i) roots++;
    if (roots > 1) nmVerts++;
  }
  // shells (vertex connected)
  const P = new Int32Array(nv); for (let i = 0; i < nv; i++) P[i] = i;
  const fd = (x) => { while (P[x] !== x) { P[x] = P[P[x]]; x = P[x]; } return x; };
  for (let f = 0; f < nf; f++) { const a = fd(F[f * 3]), b = fd(F[f * 3 + 1]), c = fd(F[f * 3 + 2]); P[b] = a; P[fd(c)] = a; }
  const used = new Uint8Array(nv); for (let i = 0; i < nf * 3; i++) used[F[i]] = 1;
  let shells = 0; for (let v = 0; v < nv; v++) if (used[v] && fd(v) === v) shells++;
  return { edges, openEdges: open, nonManifoldEdges: nm, sameDirEdges: sameDir, duplicateFaces: dup, nonManifoldVertices: nmVerts, shells, loopEdges };
}

/* ------------------------------------------------------------------ geometry helpers */
function faceArrays(m) {
  const { V, F, nf } = m;
  const A = new Float64Array(nf * 3), B = new Float64Array(nf * 3), C = new Float64Array(nf * 3), N = new Float64Array(nf * 3);
  const lo = new Float64Array(nf * 3), hi = new Float64Array(nf * 3);
  for (let f = 0; f < nf; f++) {
    const a = F[f * 3] * 3, b = F[f * 3 + 1] * 3, c = F[f * 3 + 2] * 3;
    for (let k = 0; k < 3; k++) { A[f * 3 + k] = V[a + k]; B[f * 3 + k] = V[b + k]; C[f * 3 + k] = V[c + k]; }
    const ux = V[b] - V[a], uy = V[b + 1] - V[a + 1], uz = V[b + 2] - V[a + 2], vx = V[c] - V[a], vy = V[c + 1] - V[a + 1], vz = V[c + 2] - V[a + 2];
    N[f * 3] = uy * vz - uz * vy; N[f * 3 + 1] = uz * vx - ux * vz; N[f * 3 + 2] = ux * vy - uy * vx;
    for (let k = 0; k < 3; k++) { lo[f * 3 + k] = Math.min(V[a + k], V[b + k], V[c + k]); hi[f * 3 + k] = Math.max(V[a + k], V[b + k], V[c + k]); }
  }
  return { A, B, C, N, lo, hi };
}

function signedVolume(m) {
  const { V, F, nf } = m; const bb = bboxOf(V, V.length);
  const cx = (bb.lo[0] + bb.hi[0]) / 2 || 0, cy = (bb.lo[1] + bb.hi[1]) / 2 || 0, cz = (bb.lo[2] + bb.hi[2]) / 2 || 0;
  let s = 0;
  for (let f = 0; f < nf; f++) {
    const a = F[f * 3] * 3, b = F[f * 3 + 1] * 3, c = F[f * 3 + 2] * 3;
    const ax = V[a] - cx, ay = V[a + 1] - cy, az = V[a + 2] - cz, bx = V[b] - cx, by = V[b + 1] - cy, bz = V[b + 2] - cz, qx = V[c] - cx, qy = V[c + 1] - cy, qz = V[c + 2] - cz;
    s += ax * (by * qz - bz * qy) + ay * (bz * qx - bx * qz) + az * (bx * qy - by * qx);
  }
  return s / 6;
}

function degenerateCount(m, diag) {
  const { V, F, nf } = m; const lim = (1e-7 * diag) ** 2; let n = 0;
  for (let f = 0; f < nf; f++) {
    const a = F[f * 3] * 3, b = F[f * 3 + 1] * 3, c = F[f * 3 + 2] * 3;
    if (a === b || b === c || a === c) { n++; continue; }
    const ux = V[b] - V[a], uy = V[b + 1] - V[a + 1], uz = V[b + 2] - V[a + 2], vx = V[c] - V[a], vy = V[c + 1] - V[a + 1], vz = V[c + 2] - V[a + 2];
    const area = 0.5 * Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx);
    if (area <= lim) n++;
  }
  return n;
}

/* ------------------------------------------------------------------ triangle pair tests */
const dot = (ax, ay, az, bx, by, bz) => ax * bx + ay * by + az * bz;

// signed distances (scaled to length units) of the 3 corners of t to the plane of o
function planeDist(G, t, o, out) {
  const { A, B, C, N } = G; const nx = N[o * 3], ny = N[o * 3 + 1], nz = N[o * 3 + 2]; const ln = Math.hypot(nx, ny, nz);
  if (!(ln > 0)) return false;
  const px = A[o * 3], py = A[o * 3 + 1], pz = A[o * 3 + 2];
  out[0] = dot(nx, ny, nz, A[t * 3] - px, A[t * 3 + 1] - py, A[t * 3 + 2] - pz) / ln;
  out[1] = dot(nx, ny, nz, B[t * 3] - px, B[t * 3 + 1] - py, B[t * 3 + 2] - pz) / ln;
  out[2] = dot(nx, ny, nz, C[t * 3] - px, C[t * 3 + 1] - py, C[t * 3 + 2] - pz) / ln;
  return true;
}

function corner(G, t, i, k) { return i === 0 ? G.A[t * 3 + k] : i === 1 ? G.B[t * 3 + k] : G.C[t * 3 + k]; }

// span of triangle t on direction D: the segment where t meets the plane of the other triangle (d = distances).
// Uses the plain signs of d (no tolerance), like tools/verify_stl.py: treating near-plane corners as on the plane
// would stretch the segment and report near-coplanar touching pairs as crossing.
function span(G, t, d, D) {
  let mn = Infinity, mx = -Infinity;
  for (let i = 0; i < 3; i++) {
    const j = (i + 1) % 3;
    if (d[i] === 0) {
      const s = D[0] * corner(G, t, i, 0) + D[1] * corner(G, t, i, 1) + D[2] * corner(G, t, i, 2);
      if (s < mn) mn = s; if (s > mx) mx = s;
    }
    if ((d[i] > 0 && d[j] < 0) || (d[i] < 0 && d[j] > 0)) {
      const r = d[i] / (d[i] - d[j]);
      let s = 0; for (let k = 0; k < 3; k++) { const p = corner(G, t, i, k) + (corner(G, t, j, k) - corner(G, t, i, k)) * r; s += D[k] * p; }
      if (s < mn) mn = s; if (s > mx) mx = s;
    }
  }
  return mn <= mx ? [mn, mx] : null;
}

// coplanar overlap by separating axes in the plane (interiors overlap by more than eps on every axis)
function coplanarOverlap(G, f, g, eps) {
  const n = [G.N[f * 3], G.N[f * 3 + 1], G.N[f * 3 + 2]];
  const ln = Math.hypot(n[0], n[1], n[2]); if (!(ln > 0)) return false;
  const pts = (t) => [0, 1, 2].map((i) => [corner(G, t, i, 0), corner(G, t, i, 1), corner(G, t, i, 2)]);
  const P = pts(f), Q = pts(g);
  // degenerate g: no interior
  const ng = Math.hypot(G.N[g * 3], G.N[g * 3 + 1], G.N[g * 3 + 2]); if (!(ng > 0)) return false;
  for (const T of [P, Q]) for (let i = 0; i < 3; i++) {
    const a = T[i], b = T[(i + 1) % 3];
    const e = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
    // in-plane normal of the edge
    const ax = [n[1] * e[2] - n[2] * e[1], n[2] * e[0] - n[0] * e[2], n[0] * e[1] - n[1] * e[0]];
    const la = Math.hypot(ax[0], ax[1], ax[2]); if (!(la > 0)) continue;
    let p0 = Infinity, p1 = -Infinity, q0 = Infinity, q1 = -Infinity;
    for (const p of P) { const s = (p[0] * ax[0] + p[1] * ax[1] + p[2] * ax[2]) / la; if (s < p0) p0 = s; if (s > p1) p1 = s; }
    for (const q of Q) { const s = (q[0] * ax[0] + q[1] * ax[1] + q[2] * ax[2]) / la; if (s < q0) q0 = s; if (s > q1) q1 = s; }
    if (Math.min(p1, q1) - Math.max(p0, q0) <= eps) return false;
  }
  return true;
}

const dF = [0, 0, 0], dG = [0, 0, 0];
/* returns 0 (no), 1 (crossing), 2 (coplanar overlap) */
function pairTest(G, Fi, f, g, eps) {
  const fa = Fi[f * 3], fb = Fi[f * 3 + 1], fc = Fi[f * 3 + 2], ga = Fi[g * 3], gb = Fi[g * 3 + 1], gc = Fi[g * 3 + 2];
  let shared = 0;
  if (fa === ga || fa === gb || fa === gc) shared++;
  if (fb === ga || fb === gb || fb === gc) shared++;
  if (fc === ga || fc === gb || fc === gc) shared++;
  if (shared === 3) return 0; // duplicate face, counted elsewhere
  if (!planeDist(G, f, g, dF) || !planeDist(G, g, f, dG)) return 0; // degenerate faces have no interior
  const fPos = dF[0] > eps || dF[1] > eps || dF[2] > eps, fNeg = dF[0] < -eps || dF[1] < -eps || dF[2] < -eps;
  const gPos = dG[0] > eps || dG[1] > eps || dG[2] > eps, gNeg = dG[0] < -eps || dG[1] < -eps || dG[2] < -eps;
  if (!fPos && !fNeg && !gPos && !gNeg) {
    if (shared === 2) {
      // sharing an edge in one plane: overlap iff the two opposite corners lie on the same side of that edge
      return coplanarOverlap(G, f, g, eps) ? 2 : 0;
    }
    return coplanarOverlap(G, f, g, eps) ? 2 : 0;
  }
  if (shared === 2) return 0; // two faces sharing an edge and not coplanar meet only along that edge
  if (!(fPos && fNeg && gPos && gNeg)) return 0; // at most touching
  const N = G.N;
  const D = [N[f * 3 + 1] * N[g * 3 + 2] - N[f * 3 + 2] * N[g * 3 + 1], N[f * 3 + 2] * N[g * 3] - N[f * 3] * N[g * 3 + 2], N[f * 3] * N[g * 3 + 1] - N[f * 3 + 1] * N[g * 3]];
  const lD = Math.hypot(D[0], D[1], D[2]); if (!(lD > 0)) return 0;
  D[0] /= lD; D[1] /= lD; D[2] /= lD;
  const s1 = span(G, f, dF, D), s2 = span(G, g, dG, D);
  if (!s1 || !s2) return 0;
  return Math.min(s1[1], s2[1]) - Math.max(s1[0], s2[0]) > eps ? 1 : 0;
}

/* all intersecting pairs with a hashed uniform grid; each pair is tested once, in the cell holding the lower corner
   of the overlap of the two bounding boxes */
function intersections(m, G, eps, opts) {
  const { nf } = m; const cap = (opts && opts.cap) || 5e6;
  const res = { crossing: 0, coplanar: 0, capped: false, samples: [] };
  if (nf < 2) return res;
  const { lo, hi } = G;
  const bb = bboxOf(m.V, m.V.length);
  const ext = Math.max(bb.hi[0] - bb.lo[0], bb.hi[1] - bb.lo[1], bb.hi[2] - bb.lo[2]) || 1;
  let meanExt = 0; for (let f = 0; f < nf; f++) meanExt += Math.max(hi[f * 3] - lo[f * 3], hi[f * 3 + 1] - lo[f * 3 + 1], hi[f * 3 + 2] - lo[f * 3 + 2]);
  meanExt /= nf;
  let cell = Math.max(meanExt * 1.5, ext / 1024, 1e-30);
  let refs;
  const cellsOf = (f) => {
    let c = 1; for (let k = 0; k < 3; k++) c *= Math.floor((hi[f * 3 + k] + eps - bb.lo[k]) / cell) - Math.floor((lo[f * 3 + k] - eps - bb.lo[k]) / cell) + 1; return c;
  };
  for (;;) { refs = 0; for (let f = 0; f < nf; f++) { refs += cellsOf(f); if (refs > 24 * nf + 1e6) break; } if (refs <= 24 * nf + 1e6) break; cell *= 1.6; }
  let M = 1; while (M < refs) M <<= 1; const mask = M - 1;
  const hash = (i, j, k) => ((Math.imul(i, 73856093) ^ Math.imul(j, 19349663) ^ Math.imul(k, 83492791)) >>> 0) & mask;
  const cnt = new Int32Array(M + 1);
  const ci = (v, k) => Math.floor((v - bb.lo[k]) / cell);
  for (let f = 0; f < nf; f++) {
    const i0 = ci(lo[f * 3] - eps, 0), i1 = ci(hi[f * 3] + eps, 0), j0 = ci(lo[f * 3 + 1] - eps, 1), j1 = ci(hi[f * 3 + 1] + eps, 1), k0 = ci(lo[f * 3 + 2] - eps, 2), k1 = ci(hi[f * 3 + 2] + eps, 2);
    for (let i = i0; i <= i1; i++) for (let j = j0; j <= j1; j++) for (let k = k0; k <= k1; k++) cnt[hash(i, j, k) + 1]++;
  }
  for (let h = 0; h < M; h++) cnt[h + 1] += cnt[h];
  const ent = new Int32Array(refs), ex = new Int32Array(refs), ey = new Int32Array(refs), ez = new Int32Array(refs);
  const pos = cnt.slice(0, M);
  for (let f = 0; f < nf; f++) {
    const i0 = ci(lo[f * 3] - eps, 0), i1 = ci(hi[f * 3] + eps, 0), j0 = ci(lo[f * 3 + 1] - eps, 1), j1 = ci(hi[f * 3 + 1] + eps, 1), k0 = ci(lo[f * 3 + 2] - eps, 2), k1 = ci(hi[f * 3 + 2] + eps, 2);
    for (let i = i0; i <= i1; i++) for (let j = j0; j <= j1; j++) for (let k = k0; k <= k1; k++) { const p = pos[hash(i, j, k)]++; ent[p] = f; ex[p] = i; ey[p] = j; ez[p] = k; }
  }
  const Fi = m.F;
  for (let h = 0; h < M; h++) {
    const s = cnt[h], t = cnt[h + 1]; if (t - s < 2) continue;
    for (let p = s; p < t; p++) {
      const f = ent[p];
      for (let q = p + 1; q < t; q++) {
        if (ex[q] !== ex[p] || ey[q] !== ey[p] || ez[q] !== ez[p]) continue;
        const g = ent[q];
        // boxes overlap (with eps)?
        let ok = true; const corner0 = [0, 0, 0];
        for (let k = 0; k < 3; k++) {
          const l = Math.max(lo[f * 3 + k], lo[g * 3 + k]), u = Math.min(hi[f * 3 + k], hi[g * 3 + k]);
          if (l > u + 2 * eps) { ok = false; break; }
          corner0[k] = ci(l - eps, k);
        }
        if (!ok || corner0[0] !== ex[p] || corner0[1] !== ey[p] || corner0[2] !== ez[p]) continue;
        const r = pairTest(G, Fi, f, g, eps);
        if (r) {
          if (r === 1) res.crossing++; else res.coplanar++;
          if (res.samples.length < 12) {
            const c = [0, 1, 2].map((k) => +((G.A[f * 3 + k] + G.B[f * 3 + k] + G.C[f * 3 + k]) / 3).toPrecision(6));
            res.samples.push({ type: r === 1 ? 'crossing' : 'coplanar', at: c });
          }
          if (res.crossing + res.coplanar >= cap) { res.capped = true; return res; }
        }
      }
    }
  }
  return res;
}

/* ------------------------------------------------------------------ BVH and closest point */
function buildBVH(tris) {
  const n = tris.length / 9;
  const idx = new Int32Array(n); for (let i = 0; i < n; i++) idx[i] = i;
  const cen = new Float64Array(n * 3);
  for (let i = 0; i < n; i++) for (let k = 0; k < 3; k++) cen[i * 3 + k] = (tris[i * 9 + k] + tris[i * 9 + 3 + k] + tris[i * 9 + 6 + k]) / 3;
  const maxNodes = 2 * n + 1;
  const bmin = new Float64Array(maxNodes * 3), bmax = new Float64Array(maxNodes * 3);
  const left = new Int32Array(maxNodes), start = new Int32Array(maxNodes), count = new Int32Array(maxNodes);
  let nodes = 0;
  const stack = [[0, n, nodes++]];
  while (stack.length) {
    const [s, e, nd] = stack.pop();
    let lx = Infinity, ly = Infinity, lz = Infinity, hx = -Infinity, hy = -Infinity, hz = -Infinity;
    let cl = [Infinity, Infinity, Infinity], ch = [-Infinity, -Infinity, -Infinity];
    for (let i = s; i < e; i++) {
      const t = idx[i] * 9;
      for (let c = 0; c < 9; c += 3) {
        const x = tris[t + c], y = tris[t + c + 1], z = tris[t + c + 2];
        if (x < lx) lx = x; if (x > hx) hx = x; if (y < ly) ly = y; if (y > hy) hy = y; if (z < lz) lz = z; if (z > hz) hz = z;
      }
      for (let k = 0; k < 3; k++) { const v = cen[idx[i] * 3 + k]; if (v < cl[k]) cl[k] = v; if (v > ch[k]) ch[k] = v; }
    }
    bmin[nd * 3] = lx; bmin[nd * 3 + 1] = ly; bmin[nd * 3 + 2] = lz; bmax[nd * 3] = hx; bmax[nd * 3 + 1] = hy; bmax[nd * 3 + 2] = hz;
    if (e - s <= 4) { left[nd] = -1; start[nd] = s; count[nd] = e - s; continue; }
    let ax = 0; const ex = [ch[0] - cl[0], ch[1] - cl[1], ch[2] - cl[2]]; if (ex[1] > ex[ax]) ax = 1; if (ex[2] > ex[ax]) ax = 2;
    if (!(ex[ax] > 0)) { left[nd] = -1; start[nd] = s; count[nd] = e - s; continue; }
    const mid = (s + e) >> 1;
    // quickselect on centroid[ax]
    let lo = s, hi = e - 1;
    while (lo < hi) {
      const pv = cen[idx[(lo + hi) >> 1] * 3 + ax]; let i = lo, j = hi;
      while (i <= j) { while (cen[idx[i] * 3 + ax] < pv) i++; while (cen[idx[j] * 3 + ax] > pv) j--; if (i <= j) { const t = idx[i]; idx[i] = idx[j]; idx[j] = t; i++; j--; } }
      if (mid <= j) hi = j; else if (mid >= i) lo = i; else break;
    }
    const l = nodes++, r = nodes++; left[nd] = l; count[nd] = 0;
    stack.push([s, mid, l], [mid, e, r]);
    void r;
  }
  return { tris, idx, bmin, bmax, left, start, count };
}

function closestPointTri(px, py, pz, t, T) { // squared distance (Ericson, Real-Time Collision Detection 5.1.5)
  const ax = T[t], ay = T[t + 1], az = T[t + 2], bx = T[t + 3], by = T[t + 4], bz = T[t + 5], cx = T[t + 6], cy = T[t + 7], cz = T[t + 8];
  const abx = bx - ax, aby = by - ay, abz = bz - az, acx = cx - ax, acy = cy - ay, acz = cz - az;
  const apx = px - ax, apy = py - ay, apz = pz - az;
  const d1 = abx * apx + aby * apy + abz * apz, d2 = acx * apx + acy * apy + acz * apz;
  const d2s = (x, y, z) => { const dx = px - x, dy = py - y, dz = pz - z; return dx * dx + dy * dy + dz * dz; };
  if (d1 <= 0 && d2 <= 0) return d2s(ax, ay, az);
  const bpx = px - bx, bpy = py - by, bpz = pz - bz;
  const d3 = abx * bpx + aby * bpy + abz * bpz, d4 = acx * bpx + acy * bpy + acz * bpz;
  if (d3 >= 0 && d4 <= d3) return d2s(bx, by, bz);
  const vc = d1 * d4 - d3 * d2;
  if (vc <= 0 && d1 >= 0 && d3 <= 0) { const v = d1 / (d1 - d3); return d2s(ax + v * abx, ay + v * aby, az + v * abz); }
  const cpx = px - cx, cpy = py - cy, cpz = pz - cz;
  const d5 = abx * cpx + aby * cpy + abz * cpz, d6 = acx * cpx + acy * cpy + acz * cpz;
  if (d6 >= 0 && d5 <= d6) return d2s(cx, cy, cz);
  const vb = d5 * d2 - d1 * d6;
  if (vb <= 0 && d2 >= 0 && d6 <= 0) { const w = d2 / (d2 - d6); return d2s(ax + w * acx, ay + w * acy, az + w * acz); }
  const va = d3 * d6 - d5 * d4;
  if (va <= 0 && (d4 - d3) >= 0 && (d5 - d6) >= 0) { const w = (d4 - d3) / ((d4 - d3) + (d5 - d6)); return d2s(bx + w * (cx - bx), by + w * (cy - by), bz + w * (cz - bz)); }
  const den = 1 / (va + vb + vc); const v = vb * den, w = vc * den;
  return d2s(ax + abx * v + acx * w, ay + aby * v + acy * w, az + abz * v + acz * w);
}

function boxDist2(B, nd, x, y, z) {
  let d = 0;
  for (let k = 0; k < 3; k++) { const p = k === 0 ? x : k === 1 ? y : z; const l = B.bmin[nd * 3 + k], h = B.bmax[nd * 3 + k]; if (p < l) d += (l - p) ** 2; else if (p > h) d += (p - h) ** 2; }
  return d;
}

function nearest(B, x, y, z) {
  let best = Infinity; const st = [0];
  while (st.length) {
    const nd = st.pop();
    if (boxDist2(B, nd, x, y, z) >= best) continue;
    if (B.left[nd] < 0) {
      for (let i = B.start[nd], e = i + B.count[nd]; i < e; i++) { const d = closestPointTri(x, y, z, B.idx[i] * 9, B.tris); if (d < best) best = d; }
    } else {
      const l = B.left[nd], r = l + 1; const dl = boxDist2(B, l, x, y, z), dr = boxDist2(B, r, x, y, z);
      if (dl < dr) { st.push(r, l); } else { st.push(l, r); }
    }
  }
  return Math.sqrt(best);
}

function samplePoints(tris, n, seed) {
  const nt = tris.length / 9; const cum = new Float64Array(nt); let tot = 0;
  for (let t = 0; t < nt; t++) {
    const o = t * 9; const ux = tris[o + 3] - tris[o], uy = tris[o + 4] - tris[o + 1], uz = tris[o + 5] - tris[o + 2], vx = tris[o + 6] - tris[o], vy = tris[o + 7] - tris[o + 1], vz = tris[o + 8] - tris[o + 2];
    tot += 0.5 * Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx); cum[t] = tot;
  }
  const R = rng(seed); const out = new Float64Array(n * 3);
  if (!(tot > 0)) return out.subarray(0, 0);
  for (let i = 0; i < n; i++) {
    const r = R() * tot; let a = 0, b = nt - 1; while (a < b) { const m = (a + b) >> 1; if (cum[m] < r) a = m + 1; else b = m; }
    let u = R(), v = R(); if (u + v > 1) { u = 1 - u; v = 1 - v; }
    const o = a * 9;
    for (let k = 0; k < 3; k++) out[i * 3 + k] = tris[o + k] + u * (tris[o + 3 + k] - tris[o + k]) + v * (tris[o + 6 + k] - tris[o + k]);
  }
  return out;
}

function deviation(fromTris, toTris, n, norm, seed) {
  if (!fromTris.length || !toTris.length) return null;
  const B = buildBVH(toTris); const P = samplePoints(fromTris, n, seed);
  const m = P.length / 3; if (!m) return null;
  const d = new Float64Array(m); let sum = 0;
  for (let i = 0; i < m; i++) { d[i] = nearest(B, P[i * 3], P[i * 3 + 1], P[i * 3 + 2]) / norm; sum += d[i]; }
  d.sort();
  const q = (p) => d[Math.min(m - 1, Math.floor(p * m))];
  return { mean: sum / m, p95: q(0.95), p99: q(0.99), max: d[m - 1] };
}

/* ------------------------------------------------------------------ input volume estimate (ray casting) */
/* Rays on an R x R grid along each axis. For every ray all crossings with the triangles are collected; the inside
   length is measured with the parity rule and with the non-zero winding rule (crossing sign from the face normal).
   Returns the median over the three axes for each rule. A broken input has no exact volume: this is an estimate. */
function rayVolume(tris, R) {
  R = R || 96;
  const nt = tris.length / 9; if (!nt) return { parity: 0, winding: 0 };
  const bb = bboxOf(tris, tris.length);
  const res = { parity: [], winding: [] };
  for (let ax = 0; ax < 3; ax++) {
    const u = (ax + 1) % 3, w = (ax + 2) % 3;
    const u0 = bb.lo[u], w0 = bb.lo[w], du = (bb.hi[u] - u0) / R || 1, dw = (bb.hi[w] - w0) / R || 1;
    // bin triangles by their (u,w) box over the ray grid
    const bins = new Array(R * R);
    for (let t = 0; t < nt; t++) {
      const o = t * 9;
      const ul = Math.min(tris[o + u], tris[o + 3 + u], tris[o + 6 + u]), uh = Math.max(tris[o + u], tris[o + 3 + u], tris[o + 6 + u]);
      const wl = Math.min(tris[o + w], tris[o + 3 + w], tris[o + 6 + w]), wh = Math.max(tris[o + w], tris[o + 3 + w], tris[o + 6 + w]);
      const i0 = Math.max(0, Math.floor((ul - u0) / du)), i1 = Math.min(R - 1, Math.floor((uh - u0) / du));
      const j0 = Math.max(0, Math.floor((wl - w0) / dw)), j1 = Math.min(R - 1, Math.floor((wh - w0) / dw));
      for (let i = i0; i <= i1; i++) for (let j = j0; j <= j1; j++) { const b = i * R + j; (bins[b] || (bins[b] = [])).push(t); }
    }
    let vp = 0, vw = 0;
    const hits = []; const J = rng(977 + ax);
    for (let i = 0; i < R; i++) for (let j = 0; j < R; j++) {
      const lst = bins[i * R + j]; if (!lst) continue;
      // one ray at a random (seeded) spot of each grid cell: unbiased, and no aliasing with axis-aligned walls
      const pu = u0 + (i + J()) * du, pw = w0 + (j + J()) * dw;
      hits.length = 0;
      for (const t of lst) {
        const o = t * 9;
        const au = tris[o + u] - pu, aw = tris[o + w] - pw, bu = tris[o + 3 + u] - pu, bw = tris[o + 3 + w] - pw, cu = tris[o + 6 + u] - pu, cw = tris[o + 6 + w] - pw;
        const e0 = au * bw - aw * bu, e1 = bu * cw - bw * cu, e2 = cu * aw - cw * au;
        if (!((e0 > 0 && e1 > 0 && e2 > 0) || (e0 < 0 && e1 < 0 && e2 < 0))) continue;
        const s = e0 + e1 + e2; // twice the signed projected area: its sign is the normal's sign along the ray
        const x = (e1 * tris[o + ax] + e2 * tris[o + 3 + ax] + e0 * tris[o + 6 + ax]) / s;
        hits.push(x, s > 0 ? 1 : -1);
      }
      if (hits.length < 4) continue;
      const order = []; for (let k = 0; k < hits.length; k += 2) order.push(k);
      order.sort((a, b) => hits[a] - hits[b]);
      let par = 0, wind = 0;
      for (let k = 0; k < order.length; k++) {
        const x = hits[order[k]];
        if (k > 0) { const len = x - hits[order[k - 1]]; if (par) vp += len; if (wind !== 0) vw += len; }
        par ^= 1; wind += hits[order[k] + 1];
      }
    }
    res.parity.push(vp * du * dw); res.winding.push(vw * du * dw);
  }
  const med = (a) => a.slice().sort((p, q) => p - q)[1];
  return { parity: med(res.parity), winding: med(res.winding), perAxis: res };
}

/* ------------------------------------------------------------------ material comparison */
/* point-in-solid by the non-zero winding rule along +z, triangles binned on an R x R grid in (x, y) */
function insideTester(tris, R) {
  const nt = tris.length / 9; const bb = bboxOf(tris, tris.length);
  R = R || Math.max(16, Math.min(512, Math.round(Math.sqrt(nt))));
  const x0 = bb.lo[0], y0 = bb.lo[1], dx = (bb.hi[0] - x0) / R || 1, dy = (bb.hi[1] - y0) / R || 1;
  const bins = new Array(R * R);
  for (let t = 0; t < nt; t++) {
    const o = t * 9;
    const i0 = Math.max(0, Math.floor((Math.min(tris[o], tris[o + 3], tris[o + 6]) - x0) / dx)), i1 = Math.min(R - 1, Math.floor((Math.max(tris[o], tris[o + 3], tris[o + 6]) - x0) / dx));
    const j0 = Math.max(0, Math.floor((Math.min(tris[o + 1], tris[o + 4], tris[o + 7]) - y0) / dy)), j1 = Math.min(R - 1, Math.floor((Math.max(tris[o + 1], tris[o + 4], tris[o + 7]) - y0) / dy));
    for (let i = i0; i <= i1; i++) for (let j = j0; j <= j1; j++) { const b = i * R + j; (bins[b] || (bins[b] = [])).push(t); }
  }
  return (px, py, pz) => {
    if (px < bb.lo[0] || py < bb.lo[1] || pz < bb.lo[2] || px > bb.hi[0] || py > bb.hi[1] || pz > bb.hi[2]) return false;
    const i = Math.min(R - 1, Math.floor((px - x0) / dx)), j = Math.min(R - 1, Math.floor((py - y0) / dy));
    const lst = bins[i * R + j]; if (!lst) return false;
    let w = 0;
    for (const t of lst) {
      const o = t * 9;
      const ax = tris[o] - px, ay = tris[o + 1] - py, bx = tris[o + 3] - px, by = tris[o + 4] - py, cx = tris[o + 6] - px, cy = tris[o + 7] - py;
      const e0 = ax * by - ay * bx, e1 = bx * cy - by * cx, e2 = cx * ay - cy * ax;
      if (!((e0 > 0 && e1 > 0 && e2 > 0) || (e0 < 0 && e1 < 0 && e2 < 0))) continue;
      const s = e0 + e1 + e2; const z = (e1 * tris[o + 2] + e2 * tris[o + 5] + e0 * tris[o + 8]) / s;
      if (z > pz) w += s > 0 ? 1 : -1;
    }
    return w !== 0;
  };
}

/* fraction of the input solid's volume missing from the output (lost) and output volume outside the input (added),
   both relative to the input volume; stratified random samples over the union of both bounding boxes */
function materialDiff(inTris, outTris, n, seed) {
  if (!inTris.length) return null;
  const A = insideTester(inTris), B = outTris.length ? insideTester(outTris) : () => false;
  const b1 = bboxOf(inTris, inTris.length), b2 = outTris.length ? bboxOf(outTris, outTris.length) : b1;
  const lo = [0, 1, 2].map((k) => Math.min(b1.lo[k], b2.lo[k])), hi = [0, 1, 2].map((k) => Math.max(b1.hi[k], b2.hi[k]));
  const G = Math.max(8, Math.round(Math.cbrt(n || 125000))); const d = [0, 1, 2].map((k) => (hi[k] - lo[k]) / G);
  const J = rng(seed || 4242); let a = 0, lost = 0, added = 0;
  for (let i = 0; i < G; i++) for (let j = 0; j < G; j++) for (let k = 0; k < G; k++) {
    const x = lo[0] + (i + J()) * d[0], y = lo[1] + (j + J()) * d[1], z = lo[2] + (k + J()) * d[2];
    const ia = A(x, y, z), ib = B(x, y, z);
    if (ia) { a++; if (!ib) lost++; } else if (ib) added++;
  }
  return a ? { lost: lost / a, added: added / a, samplesInside: a } : null;
}

/* ------------------------------------------------------------------ public */
const VERSION = 4; // bump when a metric's definition changes (invalidates cached input profiles)
function topoMetrics(tris) {
  const m = weld(tris);
  const bb = bboxOf(m.V, m.V.length);
  const T = topology(m);
  const vol = signedVolume(m);
  const deg = degenerateCount(m, bb.diag);
  const closed = m.nf > 0 && T.openEdges === 0 && T.nonManifoldEdges === 0;
  return { m, bb, out: {
    triangles: m.nf, vertices: m.nv, closed, openEdges: T.openEdges, nonManifoldEdges: T.nonManifoldEdges,
    nonManifoldVertices: T.nonManifoldVertices, sameDirEdges: T.sameDirEdges,
    oriented: closed && T.sameDirEdges === 0, manifold: T.nonManifoldEdges === 0 && T.nonManifoldVertices === 0,
    duplicateFaces: T.duplicateFaces, degenerateFaces: deg, shells: T.shells, volume: vol,
    bbox: { min: bb.lo, max: bb.hi, diag: bb.diag },
  } };
}

function epsFor(bb) {
  const big = Math.max(...bb.lo.map(Math.abs), ...bb.hi.map(Math.abs)) || 1;
  const ulp = 2 ** (Math.floor(Math.log2(big)) - 23);
  return Math.max(1e-9 * (bb.diag || 1), 4 * ulp);
}

function scoreMesh(tris, o) {
  o = o || {};
  const t0 = Date.now();
  const { m, bb, out } = topoMetrics(tris);
  if (m.nf) {
    const G = faceArrays(m);
    const X = intersections(m, G, epsFor(bb), { cap: o.cap });
    out.selfIntersections = X.crossing; out.coplanarOverlaps = X.coplanar; out.intersectionsCapped = X.capped; out.intersectionSamples = X.samples;
  } else { out.selfIntersections = 0; out.coplanarOverlaps = 0; out.intersectionsCapped = false; out.intersectionSamples = []; }
  out.clean = out.closed && out.oriented && out.manifold && out.volume > 0 && out.degenerateFaces === 0 && out.selfIntersections === 0 && out.coplanarOverlaps === 0;
  out.cleanVerify = out.closed && out.oriented && out.volume > 0 && out.degenerateFaces === 0 && out.selfIntersections === 0; // tools/verify_stl.py's notion
  if (o.truthVolume != null && o.truthVolume > 0) out.volumeError = (out.volume - o.truthVolume) / o.truthVolume;
  if (o.inputVolume != null && o.inputVolume > 0) out.volumeVsInput = (out.volume - o.inputVolume) / o.inputVolume;
  if (o.truthShells != null) out.shellsOverTruth = out.shells - o.truthShells;
  if (o.input && o.input.length) {
    const ib = bboxOf(o.input, o.input.length); const norm = ib.diag || 1; const n = o.samples || 20000;
    out.deviation = { outToIn: deviation(tris, o.input, n, norm, 12345), inToOut: deviation(o.input, tris, n, norm, 54321) };
  }
  if (o.inputSolid && o.inputSolid.length) {
    const md = materialDiff(o.inputSolid, tris, 125000, 4242);
    if (md) { out.materialLost = md.lost; out.materialAdded = md.added; }
  }
  out.scoreMs = Date.now() - t0;
  return out;
}

/* For a clean multi-shell input: does every shell face the right way for its nesting depth (outermost shells
   outward, shells inside a solid inward = cavities, shells inside a cavity outward again)? */
function nestingValid(tris) {
  const m = weld(tris); const { F, nv, nf } = m;
  const P = new Int32Array(nv); for (let i = 0; i < nv; i++) P[i] = i;
  const fd = (x) => { while (P[x] !== x) { P[x] = P[P[x]]; x = P[x]; } return x; };
  for (let f = 0; f < nf; f++) { const a = fd(F[f * 3]), b = fd(F[f * 3 + 1]), c = fd(F[f * 3 + 2]); P[b] = a; P[fd(c)] = a; }
  const groups = new Map();
  for (let f = 0; f < nf; f++) { const r = fd(F[f * 3]); if (!groups.has(r)) groups.set(r, []); groups.get(r).push(f); }
  if (groups.size < 2) return true;
  if (groups.size > 300) return null; // not checked
  const shells = [...groups.values()].map((fl) => {
    const t = new Float64Array(fl.length * 9);
    fl.forEach((f, i) => { for (let c = 0; c < 3; c++) for (let k = 0; k < 3; k++) t[i * 9 + c * 3 + k] = m.V[F[f * 3 + c] * 3 + k]; });
    let vol = 0; for (let i = 0; i < fl.length; i++) { const o = i * 9; vol += t[o] * (t[o + 4] * t[o + 8] - t[o + 5] * t[o + 7]) + t[o + 1] * (t[o + 5] * t[o + 6] - t[o + 3] * t[o + 8]) + t[o + 2] * (t[o + 3] * t[o + 7] - t[o + 4] * t[o + 6]); }
    // probe: centroid of the largest face of the shell
    let best = 0, bi = 0; for (let i = 0; i < fl.length; i++) { const o = i * 9; const ux = t[o + 3] - t[o], uy = t[o + 4] - t[o + 1], uz = t[o + 5] - t[o + 2], vx = t[o + 6] - t[o], vy = t[o + 7] - t[o + 1], vz = t[o + 8] - t[o + 2]; const a = Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx); if (a > best) { best = a; bi = i; } }
    const o = bi * 9; const probe = [(t[o] + t[o + 3] + t[o + 6]) / 3, (t[o + 1] + t[o + 4] + t[o + 7]) / 3, (t[o + 2] + t[o + 5] + t[o + 8]) / 3];
    return { t, vol, probe, inside: null };
  });
  for (const s of shells) s.inside = insideTester(s.t);
  for (const s of shells) {
    let depth = 0; for (const q of shells) if (q !== s && q.inside(s.probe[0], s.probe[1], s.probe[2])) depth++;
    if ((s.vol > 0) !== (depth % 2 === 0)) return false;
  }
  return true;
}

function inputProfile(tris, o) {
  o = o || {};
  const s = scoreMesh(tris, { cap: o.cap });
  if (s.clean) { s.nestingValid = nestingValid(tris); if (s.nestingValid === false) s.clean = false; }
  const rv = rayVolume(tris, o.rays);
  s.rayVolumeParity = rv.parity; s.rayVolumeWinding = rv.winding;
  // best guess of the intended volume: exact when the input is a clean solid; winding rule when the faces agree on
  // their orientation (overlapping parts then add up as a union); parity rule otherwise
  s.estimatedVolume = s.clean ? s.volume : (s.sameDirEdges === 0 && s.volume > 0 ? rv.winding : rv.parity);
  s.estimatedVolumeMethod = s.clean ? 'exact' : (s.sameDirEdges === 0 && s.volume > 0 ? 'winding' : 'parity');
  return s;
}

module.exports = { VERSION, materialDiff, insideTester, scoreMesh, inputProfile, weld, topology, rayVolume, deviation, buildBVH, nearest, readSTL, rng, epsFor, bboxOf, pairTest, faceArrays };

if (require.main === module) {
  const a = process.argv.slice(2);
  const opt = (k) => { const i = a.indexOf(k); return i >= 0 ? a[i + 1] : null; };
  const file = a.find((x, i) => !x.startsWith('--') && (i === 0 || !['--input', '--truth-volume', '--truth-shells', '--samples'].includes(a[i - 1])));
  if (!file) { console.error(fs.readFileSync(__filename, 'utf8').split('\n').slice(1, 4).join('\n')); process.exit(1); }
  const tris = readSTL(fs.readFileSync(file)).tris;
  const inp = opt('--input') ? readSTL(fs.readFileSync(opt('--input'))).tris : null;
  let inputVolume = null;
  if (inp) inputVolume = inputProfile(inp).estimatedVolume;
  const r = scoreMesh(tris, { input: inp, truthVolume: opt('--truth-volume') != null ? +opt('--truth-volume') : null, truthShells: opt('--truth-shells') != null ? +opt('--truth-shells') : null, samples: opt('--samples') ? +opt('--samples') : undefined, inputVolume });
  if (a.includes('--json')) console.log(JSON.stringify(r, null, 1));
  else {
    console.log(file);
    for (const [k, v] of Object.entries(r)) if (k !== 'intersectionSamples') console.log(`  ${k}: ${typeof v === 'object' ? JSON.stringify(v) : v}`);
  }
  process.exit(r.clean ? 0 : 1);
}
