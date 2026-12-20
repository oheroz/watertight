/* ============================================================================
   STL Repair Engine
   Pure JavaScript, no DOM. Runs on the main thread, in a Web Worker, or Node.

   Pipeline:  parse -> weld -> analyze -> repair passes -> verify -> export
   Repair passes (iterated until clean or stable):
     1. gap closing (tolerance weld of boundary vertices only)
     2. degenerate faces (needle collapse, cap split)
     3. duplicate faces (cancel opposite pairs, keep one otherwise)
     4. non-manifold edges (angular pairing, fin removal, vertex splitting)
     5. winding consistency (BFS across shared edges)
     6. T-junction stitching
     7. hole filling (min-weight DP / ear clipping with islands / advancing front)
     8. global orientation with nested-shell (cavity) handling
     9. shell cleanup (zero-volume and optionally small floating shells)
   ============================================================================ */
var STLRepair = (function () {
'use strict';

const FLAG_FLIPPED = 1, FLAG_FILL = 2, FLAG_SPLIT = 4;

/* ------------------------------------------------------------------ utils */
function nextPow2(n) { let p = 1; while (p < n) p *= 2; return p; }
function mix3(a, b, c) {
  let h = Math.imul(a ^ 0x9E3779B9, 0x85EBCA6B);
  h = Math.imul(h ^ b ^ (h >>> 13), 0xC2B2AE35);
  h = Math.imul(h ^ c ^ (h >>> 16), 0x27D4EB2F);
  h ^= h >>> 15;
  return h >>> 0;
}
function asciiSlice(bytes, s, e) {
  let out = '';
  for (let i = s; i < e; i++) out += String.fromCharCode(bytes[i]);
  return out;
}
function fmtInt(n) { return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ','); }

/* ------------------------------------------------------------------ parse */
function parseSTL(buffer, name) {
  const bytes = new Uint8Array(buffer);
  const n = bytes.byteLength;
  if (n < 15) throw new Error('File is too small to be an STL file.');
  let dv = null, binCount = 0;
  if (n >= 84) {
    dv = new DataView(buffer);
    binCount = dv.getUint32(80, true);
    if (84 + binCount * 50 === n) return parseBinary(buffer, binCount);
  }
  if ((bytes[0] === 0xFF && bytes[1] === 0xFE) || (bytes[0] === 0xFE && bytes[1] === 0xFF)) {   // UTF-16 text with a byte order mark
    const text = new TextDecoder(bytes[0] === 0xFF ? 'utf-16le' : 'utf-16be').decode(bytes.subarray(2));
    if (/vertex/i.test(text)) return parseAscii(new TextEncoder().encode(text).buffer);
  }
  const head = asciiSlice(bytes, 0, Math.min(n, 4096)).toLowerCase();
  if (/^\s*solid/.test(head) && (head.includes('facet') || head.includes('vertex') || head.includes('endsolid'))) return parseAscii(buffer);
  if (dv && binCount > 0 && 84 + binCount * 50 <= n) return parseBinary(buffer, binCount);
  const more = asciiSlice(bytes, 0, Math.min(n, 65536)).toLowerCase();
  if (more.includes('vertex')) return parseAscii(buffer);
  throw new Error('This does not look like an STL file (no binary triangle table and no ASCII facets found).');
}

// Coordinates beyond this are damage, not geometry (1e12 mm is a million km), and their products would overflow the predicates.
const MAX_COORD = 1e12;
// Removes in place every triangle with a NaN coordinate (invalid values are stored as NaN); returns the number kept.
function dropInvalidTriangles(tris, count) {
  let w = 0;
  for (let i = 0; i < count; i++) {
    let bad = false;
    for (let k = 0; k < 9; k++) if (tris[i * 9 + k] !== tris[i * 9 + k]) { bad = true; break; }
    if (bad) continue;
    if (w !== i) tris.copyWithin(w * 9, i * 9, i * 9 + 9);
    w++;
  }
  return w;
}

function parseBinary(buffer, count) {
  const dv = new DataView(buffer);
  const tris = new Float32Array(count * 9), normals = new Float32Array(count * 3);
  let o = 84, invalid = 0;
  for (let i = 0; i < count; i++) {
    const t3 = i * 3, t9 = i * 9;
    normals[t3] = dv.getFloat32(o, true); normals[t3 + 1] = dv.getFloat32(o + 4, true); normals[t3 + 2] = dv.getFloat32(o + 8, true);
    for (let k = 0; k < 9; k++) {
      const v = dv.getFloat32(o + 12 + k * 4, true);
      if (v === v && Math.abs(v) <= MAX_COORD) tris[t9 + k] = v; else { tris[t9 + k] = NaN; invalid++; }
    }
    o += 50;
  }
  const kept = invalid ? dropInvalidTriangles(tris, count) : count;
  for (let i = 0; i < normals.length; i++) if (!(normals[i] === normals[i]) || Math.abs(normals[i]) === Infinity) normals[i] = 0;
  const header = asciiSlice(new Uint8Array(buffer), 0, 80).replace(/\0+$/, '').trim();
  if (kept < count) return { tris: tris.subarray(0, kept * 9), normals: null, count: kept, format: 'binary', header, invalidValues: invalid, droppedTriangles: count - kept };
  return { tris, normals, count, format: 'binary', header, invalidValues: invalid, droppedTriangles: 0 };
}

function parseAscii(buffer) {
  // Keywords are matched case-insensitively; the replacement keeps every offset (only ASCII letters change).
  const raw = new TextDecoder('utf-8').decode(buffer), text = raw.replace(/[A-Z]+/g, w => w.toLowerCase());
  let commaDecimals = 0;
  let cap = 4096, tris = new Float32Array(cap * 9), nv = 0;   // nv = vertex count
  let ncap = 4096, normals = new Float32Array(ncap * 3), nn = 0, invalid = 0;
  const len = text.length;
  let p = 0;
  // scan tokens 'vertex' and 'normal'
  while (p < len) {
    const iv = text.indexOf('vertex', p);
    const inrm = text.indexOf('normal', p);
    if (iv < 0 && inrm < 0) break;
    let isV, at;
    if (iv < 0) { isV = false; at = inrm + 6; } else if (inrm < 0) { isV = true; at = iv + 6; }
    else if (iv < inrm) { isV = true; at = iv + 6; } else { isV = false; at = inrm + 6; }
    let vals = [0, 0, 0], ok = true;
    for (let k = 0; k < 3; k++) {
      while (at < len) { const c = text.charCodeAt(at); if (c === 32 || c === 9 || c === 13 || c === 10) at++; else break; }
      const st = at;
      while (at < len) { const c = text.charCodeAt(at); if (c === 32 || c === 9 || c === 13 || c === 10) break; at++; }
      let tok = text.substring(st, at);
      // A decimal comma ("1,5") is read as a decimal point; parseFloat would silently stop at the comma.
      if (tok.indexOf(',') > 0 && /^[-+]?\d*,\d+(e[-+]?\d+)?$/.test(tok)) { tok = tok.replace(',', '.'); commaDecimals++; }
      const num = tok ? Number(tok) : NaN;
      if (num !== num || !(Math.abs(num) <= MAX_COORD)) { ok = false; vals[k] = NaN; } else vals[k] = num;
    }
    if (isV) {
      if (!ok) invalid++;
      if ((nv + 1) * 3 > tris.length) { const t = new Float32Array(tris.length * 2); t.set(tris); tris = t; }
      tris[nv * 3] = vals[0]; tris[nv * 3 + 1] = vals[1]; tris[nv * 3 + 2] = vals[2]; nv++;
    } else {
      if ((nn + 1) * 3 > normals.length) { const t = new Float32Array(normals.length * 2); t.set(normals); normals = t; }
      if (!ok) vals[0] = vals[1] = vals[2] = 0;
      normals[nn * 3] = vals[0]; normals[nn * 3 + 1] = vals[1]; normals[nn * 3 + 2] = vals[2]; nn++;
    }
    p = at;
  }
  const all = Math.floor(nv / 3);
  const count = invalid ? dropInvalidTriangles(tris, all) : all;
  const m = raw.match(/^\s*solid\s*([^\r\n]*)/i);
  return {
    tris: tris.subarray(0, count * 9), normals: nn === all && count === all ? normals.subarray(0, count * 3) : null,
    count, format: 'ascii', header: m ? m[1].trim() : '', invalidValues: invalid, droppedTriangles: all - count,
    danglingVertices: nv - all * 3, commaDecimals,
  };
}

/* ------------------------------------------------------------------- mesh */
class Mesh {
  constructor(vcap, fcap) {
    this.V = new Float64Array(Math.max(3, vcap * 3)); this.nv = 0;
    this.F = new Uint32Array(Math.max(3, fcap * 3)); this.nf = 0;
    this.src = new Int32Array(Math.max(1, fcap));
    this.flags = new Uint8Array(Math.max(1, fcap));
    this.dead = new Uint8Array(Math.max(1, fcap)); this.ndead = 0;
  }
  addVertex(x, y, z) {
    if ((this.nv + 1) * 3 > this.V.length) { const n = new Float64Array(this.V.length * 2); n.set(this.V); this.V = n; }
    const i = this.nv++; this.V[i * 3] = x; this.V[i * 3 + 1] = y; this.V[i * 3 + 2] = z; return i;
  }
  addFace(a, b, c, src, flags) {
    if (this.nf + 1 > this.src.length) {
      const cap = this.src.length * 2;
      const F = new Uint32Array(cap * 3); F.set(this.F); this.F = F;
      const s = new Int32Array(cap); s.set(this.src); this.src = s;
      const fl = new Uint8Array(cap); fl.set(this.flags); this.flags = fl;
      const d = new Uint8Array(cap); d.set(this.dead); this.dead = d;
    }
    const f = this.nf++;
    this.F[f * 3] = a; this.F[f * 3 + 1] = b; this.F[f * 3 + 2] = c;
    this.src[f] = src; this.flags[f] = flags | 0; this.dead[f] = 0;
    return f;
  }
  killFace(f) { if (!this.dead[f]) { this.dead[f] = 1; this.ndead++; } }
  alive() { return this.nf - this.ndead; }
  compact() {
    if (!this.ndead) return;
    const F = this.F, src = this.src, flags = this.flags, dead = this.dead;
    let w = 0;
    for (let f = 0; f < this.nf; f++) {
      if (dead[f]) continue;
      if (w !== f) { F[w * 3] = F[f * 3]; F[w * 3 + 1] = F[f * 3 + 1]; F[w * 3 + 2] = F[f * 3 + 2]; src[w] = src[f]; flags[w] = flags[f]; }
      dead[w] = 0; w++;
    }
    this.nf = w; this.ndead = 0;
  }
  removeUnusedVertices() {
    this.compact();
    const used = new Uint8Array(this.nv), F = this.F;
    for (let i = 0; i < this.nf * 3; i++) used[F[i]] = 1;
    const remap = new Int32Array(this.nv); let w = 0; const V = this.V;
    for (let v = 0; v < this.nv; v++) {
      if (!used[v]) { remap[v] = -1; continue; }
      remap[v] = w; if (w !== v) { V[w * 3] = V[v * 3]; V[w * 3 + 1] = V[v * 3 + 1]; V[w * 3 + 2] = V[v * 3 + 2]; } w++;
    }
    for (let i = 0; i < this.nf * 3; i++) F[i] = remap[F[i]];
    const removed = this.nv - w; this.nv = w; return removed;
  }
  snapshot() {
    this.compact();
    return { V: this.V.slice(0, this.nv * 3), F: this.F.slice(0, this.nf * 3), flags: this.flags.slice(0, this.nf), src: this.src.slice(0, this.nf), nv: this.nv, nf: this.nf };
  }
}

/* exact welding of raw triangle soup into an indexed mesh */
function weldExact(tris, count) {
  const nref = count * 3;
  for (let i = 0; i < tris.length; i++) if (tris[i] === 0) tris[i] = 0; // normalize -0
  const size = nextPow2(Math.max(16, nref * 2)), mask = size - 1;
  const table = new Int32Array(size).fill(-1);
  const bits = new Uint32Array(tris.buffer, tris.byteOffset, tris.length);
  const mesh = new Mesh(Math.max(4, Math.ceil(nref / 2)), Math.max(4, count));
  const V = [];
  let Vf = new Float64Array(Math.max(3, nref)); let nv = 0;  // grow on demand
  const F = new Uint32Array(nref);
  for (let r = 0; r < nref; r++) {
    const x = tris[r * 3], y = tris[r * 3 + 1], z = tris[r * 3 + 2];
    let h = mix3(bits[r * 3], bits[r * 3 + 1], bits[r * 3 + 2]) & mask;
    let found = -1;
    while (true) {
      const t = table[h];
      if (t < 0) break;
      if (Vf[t * 3] === x && Vf[t * 3 + 1] === y && Vf[t * 3 + 2] === z) { found = t; break; }
      h = (h + 1) & mask;
    }
    if (found < 0) {
      if ((nv + 1) * 3 > Vf.length) { const n = new Float64Array(Vf.length * 2); n.set(Vf); Vf = n; }
      found = nv++; Vf[found * 3] = x; Vf[found * 3 + 1] = y; Vf[found * 3 + 2] = z; table[h] = found;
    }
    F[r] = found;
  }
  mesh.V = Vf.length === nv * 3 ? Vf : Vf.slice(0, Math.max(3, nv * 3)); mesh.nv = nv;
  mesh.F = F; mesh.nf = count;
  mesh.src = new Int32Array(Math.max(1, count)); for (let f = 0; f < count; f++) mesh.src[f] = f;
  mesh.flags = new Uint8Array(Math.max(1, count)); mesh.dead = new Uint8Array(Math.max(1, count)); mesh.ndead = 0;
  return mesh;
}

/* tolerance welding of a subset of vertices; returns number of merged vertices */
function weldTolerance(mesh, verts, tol) {
  const nvs = verts.length; if (nvs < 2 || !(tol > 0)) return 0;
  const V = mesh.V;
  const size = nextPow2(Math.max(16, nvs * 2)), mask = size - 1;
  const table = new Int32Array(size).fill(-1);     // cell -> first entry
  const eNext = new Int32Array(nvs).fill(-1), eCx = new Int32Array(nvs), eCy = new Int32Array(nvs), eCz = new Int32Array(nvs);
  const inv = 1 / tol;
  for (let i = 0; i < nvs; i++) {
    const v = verts[i];
    const cx = Math.floor(V[v * 3] * inv), cy = Math.floor(V[v * 3 + 1] * inv), cz = Math.floor(V[v * 3 + 2] * inv);
    eCx[i] = cx; eCy[i] = cy; eCz[i] = cz;
    let h = mix3(cx | 0, cy | 0, cz | 0) & mask;
    // find bucket for exact cell; buckets chain entries of the same cell
    while (true) {
      const t = table[h];
      if (t < 0) { table[h] = i; break; }
      if (eCx[t] === cx && eCy[t] === cy && eCz[t] === cz) { eNext[i] = eNext[t]; eNext[t] = i; break; }
      h = (h + 1) & mask;
    }
  }
  const parent = new Int32Array(mesh.nv); for (let i = 0; i < mesh.nv; i++) parent[i] = i;
  const find = (a) => { while (parent[a] !== a) { parent[a] = parent[parent[a]]; a = parent[a]; } return a; };
  const tol2 = tol * tol; let merged = 0;
  for (let i = 0; i < nvs; i++) {
    const v = verts[i]; const x = V[v * 3], y = V[v * 3 + 1], z = V[v * 3 + 2];
    for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) for (let dz = -1; dz <= 1; dz++) {
      const cx = eCx[i] + dx, cy = eCy[i] + dy, cz = eCz[i] + dz;
      let h = mix3(cx | 0, cy | 0, cz | 0) & mask;
      let head = -1;
      while (true) { const t = table[h]; if (t < 0) break; if (eCx[t] === cx && eCy[t] === cy && eCz[t] === cz) { head = t; break; } h = (h + 1) & mask; }
      for (let t = head; t >= 0; t = eNext[t]) {
        if (t <= i) continue;
        const w = verts[t];
        const ddx = V[w * 3] - x, ddy = V[w * 3 + 1] - y, ddz = V[w * 3 + 2] - z;
        if (ddx * ddx + ddy * ddy + ddz * ddz <= tol2) {
          const ra = find(v), rb = find(w);
          if (ra !== rb) { parent[rb] = ra; merged++; }
        }
      }
    }
  }
  if (merged) {
    const F = mesh.F;
    for (let i = 0; i < mesh.nf * 3; i++) F[i] = find(F[i]);
  }
  return merged;
}

/* --------------------------------------------------------------- topology */
function buildTopology(mesh) {
  const nf = mesh.nf, F = mesh.F, dead = mesh.dead, ns = nf * 3;
  const size = nextPow2(Math.max(16, ns * 2)), mask = size - 1;
  const table = new Int32Array(size).fill(-1);
  const eLo = new Uint32Array(ns), eHi = new Uint32Array(ns), eFirst = new Int32Array(ns), eCnt = new Uint32Array(ns);
  const sNext = new Int32Array(ns).fill(-1), sEdge = new Int32Array(ns).fill(-1);
  let ne = 0;
  for (let f = 0; f < nf; f++) {
    if (dead[f]) continue;
    const b0 = f * 3, v0 = F[b0], v1 = F[b0 + 1], v2 = F[b0 + 2];
    if (v0 === v1 || v1 === v2 || v2 === v0) continue;   // degenerate by index: no topology
    for (let k = 0; k < 3; k++) {
      const a = F[b0 + k], b = F[b0 + (k === 2 ? 0 : k + 1)];
      const lo = a < b ? a : b, hi = a < b ? b : a;
      let h = mix3(lo, hi, 7) & mask, e = -1;
      while (true) { const t = table[h]; if (t < 0) break; if (eLo[t] === lo && eHi[t] === hi) { e = t; break; } h = (h + 1) & mask; }
      if (e < 0) { e = ne++; table[h] = e; eLo[e] = lo; eHi[e] = hi; eFirst[e] = -1; eCnt[e] = 0; }
      const s = b0 + k; sNext[s] = eFirst[e]; eFirst[e] = s; eCnt[e]++; sEdge[s] = e;
    }
  }
  const opp = new Int32Array(ns).fill(-1);
  const nakedEdges = [], nmEdges = [];
  for (let e = 0; e < ne; e++) {
    const c = eCnt[e];
    if (c === 2) { const s1 = eFirst[e], s2 = sNext[s1]; opp[s1] = s2; opp[s2] = s1; }
    else if (c === 1) nakedEdges.push(e);
    else nmEdges.push(e);
  }
  const findEdge = (a, b) => {
    const lo = a < b ? a : b, hi = a < b ? b : a;
    let h = mix3(lo, hi, 7) & mask;
    while (true) { const t = table[h]; if (t < 0) return -1; if (eLo[t] === lo && eHi[t] === hi) return t; h = (h + 1) & mask; }
  };
  return { ne, eLo, eHi, eFirst, eCnt, sNext, sEdge, opp, nakedEdges, nmEdges, findEdge };
}

function faceComponents(mesh, opp) {
  const nf = mesh.nf, dead = mesh.dead;
  const parent = new Int32Array(nf); for (let i = 0; i < nf; i++) parent[i] = i;
  const find = (a) => { while (parent[a] !== a) { parent[a] = parent[parent[a]]; a = parent[a]; } return a; };
  for (let s = 0; s < nf * 3; s++) {
    const o = opp[s]; if (o < 0 || o < s) continue;
    const f = (s / 3) | 0, g = (o / 3) | 0;
    if (dead[f] || dead[g]) continue;
    const ra = find(f), rb = find(g); if (ra !== rb) parent[rb] = ra;
  }
  const comp = new Int32Array(nf).fill(-1), rootId = new Int32Array(nf).fill(-1);
  let count = 0; const sizes = []; const F = mesh.F;
  for (let f = 0; f < nf; f++) {
    if (dead[f]) continue;
    if (F[f * 3] === F[f * 3 + 1] || F[f * 3 + 1] === F[f * 3 + 2] || F[f * 3] === F[f * 3 + 2]) continue;
    const r = find(f);
    if (rootId[r] < 0) { rootId[r] = count++; sizes.push(0); }
    comp[f] = rootId[r]; sizes[comp[f]]++;
  }
  return { comp, count, sizes };
}

/* ----------------------------------------------------------------- geometry */
function faceNormalInto(V, F, f, out) {
  const a = F[f * 3] * 3, b = F[f * 3 + 1] * 3, c = F[f * 3 + 2] * 3;
  const ux = V[b] - V[a], uy = V[b + 1] - V[a + 1], uz = V[b + 2] - V[a + 2];
  const vx = V[c] - V[a], vy = V[c + 1] - V[a + 1], vz = V[c + 2] - V[a + 2];
  out[0] = uy * vz - uz * vy; out[1] = uz * vx - ux * vz; out[2] = ux * vy - uy * vx;
  const l = Math.sqrt(out[0] * out[0] + out[1] * out[1] + out[2] * out[2]);
  if (l > 0) { out[0] /= l; out[1] /= l; out[2] /= l; }
  return l * 0.5; // area
}
function det3(V, a, b, c) {
  a *= 3; b *= 3; c *= 3;
  const ax = V[a], ay = V[a + 1], az = V[a + 2], bx = V[b], by = V[b + 1], bz = V[b + 2], cx = V[c], cy = V[c + 1], cz = V[c + 2];
  return ax * (by * cz - bz * cy) - ay * (bx * cz - bz * cx) + az * (bx * cy - by * cx);
}
function bbox(V, nv) {
  const mn = [Infinity, Infinity, Infinity], mx = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < nv; i++) for (let k = 0; k < 3; k++) { const v = V[i * 3 + k]; if (v < mn[k]) mn[k] = v; if (v > mx[k]) mx[k] = v; }
  if (nv === 0) return { min: [0, 0, 0], max: [0, 0, 0], size: [0, 0, 0], diag: 0, center: [0, 0, 0] };
  const size = [mx[0] - mn[0], mx[1] - mn[1], mx[2] - mn[2]];
  return { min: mn, max: mx, size, diag: Math.hypot(size[0], size[1], size[2]), center: [(mn[0] + mx[0]) / 2, (mn[1] + mx[1]) / 2, (mn[2] + mx[2]) / 2] };
}

/* ------------------------------------------------------------ orientation */
/* BFS across paired edges: flip[f]=1 if f must be reversed to agree with its neighbours */
function orientationFlips(mesh, opp) {
  const nf = mesh.nf, F = mesh.F, dead = mesh.dead;
  const flip = new Uint8Array(nf), visited = new Uint8Array(nf);
  const stack = new Int32Array(nf); let conflicts = 0; const conflictSlots = [];
  for (let f0 = 0; f0 < nf; f0++) {
    if (dead[f0] || visited[f0]) continue;
    visited[f0] = 1; let sp = 0; stack[sp++] = f0;
    while (sp > 0) {
      const g = stack[--sp]; const fg = flip[g];
      for (let k = 0; k < 3; k++) {
        const s = g * 3 + k, o = opp[s]; if (o < 0) continue;
        const h = (o / 3) | 0; if (dead[h]) continue;
        const a = F[s], b = F[g * 3 + (k === 2 ? 0 : k + 1)];
        const ok = o % 3, c = F[o], d = F[h * 3 + (ok === 2 ? 0 : ok + 1)];
        const sameDir = (c === a && d === b) ? 1 : 0;
        const want = fg ^ sameDir;
        if (visited[h]) { if (flip[h] !== want) { conflicts++; conflictSlots.push(s); } continue; }
        visited[h] = 1; flip[h] = want; stack[sp++] = h;
      }
    }
  }
  return { flip, conflicts, conflictSlots };
}

/* nesting depth of closed components via +x ray casting on a (y,z) grid.
   A shell counts as inside another only if every one of its test points (6 extremes + 4 spread
   vertices) is inside; points whose ray starts on the other shell's surface are ignored. */
function nestingDepths(mesh, comp, ncomp, closed) {
  const depth = new Int32Array(ncomp);
  let nClosed = 0; for (let c = 0; c < ncomp; c++) if (closed[c]) nClosed++;
  if (nClosed < 2) return depth;
  const nf = mesh.nf, F = mesh.F, V = mesh.V, dead = mesh.dead;
  const NP = 10;
  const ext = new Float64Array(ncomp * 6), tp = new Float64Array(ncomp * NP * 3), tpSet = new Uint8Array(ncomp * NP), extV = new Int32Array(ncomp * 6).fill(-1);
  for (let c = 0; c < ncomp; c++) for (let k = 0; k < 3; k++) { ext[c * 6 + k] = Infinity; ext[c * 6 + 3 + k] = -Infinity; }
  const fcount = new Int32Array(ncomp), fseen = new Int32Array(ncomp);
  let ymin = Infinity, ymax = -Infinity, zmin = Infinity, zmax = -Infinity, nCF = 0;
  for (let f = 0; f < nf; f++) { if (dead[f]) continue; const c = comp[f]; if (c < 0 || !closed[c]) continue; fcount[c]++; nCF++; }
  for (let f = 0; f < nf; f++) {
    if (dead[f]) continue; const c = comp[f]; if (c < 0 || !closed[c]) continue;
    const seen = fseen[c]++;
    for (let q = 0; q < 4; q++) if (seen === Math.floor(q * fcount[c] / 4)) { const v = F[f * 3] * 3; const o = (c * NP + 6 + q) * 3; tp[o] = V[v]; tp[o + 1] = V[v + 1]; tp[o + 2] = V[v + 2]; tpSet[c * NP + 6 + q] = 1; }
    for (let k = 0; k < 3; k++) {
      const v = F[f * 3 + k] * 3, x = V[v], y = V[v + 1], z = V[v + 2];
      const vi = F[f * 3 + k];
      for (let ax = 0; ax < 3; ax++) {
        const val = V[v + ax];
        if (val < ext[c * 6 + ax] || (val === ext[c * 6 + ax] && vi < extV[c * 6 + ax])) { ext[c * 6 + ax] = val; extV[c * 6 + ax] = vi; const o = (c * NP + ax) * 3; tp[o] = x; tp[o + 1] = y; tp[o + 2] = z; tpSet[c * NP + ax] = 1; }
        if (val > ext[c * 6 + 3 + ax] || (val === ext[c * 6 + 3 + ax] && vi < extV[c * 6 + 3 + ax])) { ext[c * 6 + 3 + ax] = val; extV[c * 6 + 3 + ax] = vi; const o = (c * NP + 3 + ax) * 3; tp[o] = x; tp[o + 1] = y; tp[o + 2] = z; tpSet[c * NP + 3 + ax] = 1; }
      }
      if (y < ymin) ymin = y; if (y > ymax) ymax = y; if (z < zmin) zmin = z; if (z > zmax) zmax = z;
    }
  }
  const res = Math.max(1, Math.min(400, Math.round(Math.sqrt(nCF / 4))));
  const sy = (ymax - ymin) || 1, sz = (zmax - zmin) || 1;
  const cell = (y, z) => {
    let i = Math.floor((y - ymin) / sy * res), j = Math.floor((z - zmin) / sz * res);
    if (i < 0) i = 0; if (i >= res) i = res - 1; if (j < 0) j = 0; if (j >= res) j = res - 1; return i * res + j;
  };
  const ncell = res * res;
  const cellCount = new Int32Array(ncell + 1);
  const fmin = new Int32Array(nf * 2), fmax = new Int32Array(nf * 2);
  for (let f = 0; f < nf; f++) {
    if (dead[f] || comp[f] < 0 || !closed[comp[f]]) continue;
    let y0 = Infinity, y1 = -Infinity, z0 = Infinity, z1 = -Infinity;
    for (let k = 0; k < 3; k++) { const v = F[f * 3 + k] * 3; const y = V[v + 1], z = V[v + 2]; if (y < y0) y0 = y; if (y > y1) y1 = y; if (z < z0) z0 = z; if (z > z1) z1 = z; }
    const c0 = cell(y0, z0), c1 = cell(y1, z1);
    const i0 = (c0 / res) | 0, j0 = c0 % res, i1 = (c1 / res) | 0, j1 = c1 % res;
    fmin[f * 2] = i0; fmin[f * 2 + 1] = j0; fmax[f * 2] = i1; fmax[f * 2 + 1] = j1;
    for (let i = i0; i <= i1; i++) for (let j = j0; j <= j1; j++) cellCount[i * res + j + 1]++;
  }
  for (let i = 0; i < ncell; i++) cellCount[i + 1] += cellCount[i];
  const items = new Int32Array(cellCount[ncell]); const fill = cellCount.slice(0, ncell);
  for (let f = 0; f < nf; f++) {
    if (dead[f] || comp[f] < 0 || !closed[comp[f]]) continue;
    for (let i = fmin[f * 2]; i <= fmax[f * 2]; i++) for (let j = fmin[f * 2 + 1]; j <= fmax[f * 2 + 1]; j++) items[fill[i * res + j]++] = f;
  }
  const hits = new Int32Array(ncomp), graze = new Uint8Array(ncomp), touched = [];
  const insideCnt = new Int32Array(ncomp), grazeCnt = new Int32Array(ncomp), pairTouched = [];
  const jit = 1e-7 * Math.max(sy, sz), grazeEps = 1e-6 * Math.max(sy, sz, 1e-300);
  for (let c = 0; c < ncomp; c++) {
    if (!closed[c]) continue;
    let np = 0;
    for (let q = 0; q < NP; q++) {
      if (!tpSet[c * NP + q]) continue; np++;
      const o = (c * NP + q) * 3;
      const px = tp[o], py = tp[o + 1] + jit * 1.7, pz = tp[o + 2] + jit * 0.9;
      const cid = cell(py, pz);
      for (let it = cellCount[cid]; it < cellCount[cid + 1]; it++) {
        const f = items[it]; const fc = comp[f]; if (fc === c) continue;
        const a = F[f * 3] * 3, b = F[f * 3 + 1] * 3, d = F[f * 3 + 2] * 3;
        const ay = V[a + 1], az = V[a + 2], by = V[b + 1], bz = V[b + 2], cy = V[d + 1], cz = V[d + 2];
        const d1 = (by - ay) * (pz - az) - (bz - az) * (py - ay);
        const d2 = (cy - by) * (pz - bz) - (cz - bz) * (py - by);
        const d3 = (ay - cy) * (pz - cz) - (az - cz) * (py - cy);
        if (!((d1 > 0 && d2 > 0 && d3 > 0) || (d1 < 0 && d2 < 0 && d3 < 0))) continue;
        const ax = V[a], bx = V[b], cx = V[d];
        const ux = bx - ax, uy = by - ay, uz = bz - az, vx = cx - ax, vy = cy - ay, vz = cz - az;
        const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
        if (Math.abs(nx) < 1e-300) continue;
        const x = ax - (ny * (py - ay) + nz * (pz - az)) / nx;
        if (hits[fc] === 0 && !graze[fc]) touched.push(fc);
        if (Math.abs(x - px) <= grazeEps) graze[fc] = 1; else if (x > px) hits[fc]++;
      }
      for (let i = 0; i < touched.length; i++) {
        const b = touched[i];
        if (insideCnt[b] === 0 && grazeCnt[b] === 0) pairTouched.push(b);
        if (graze[b]) grazeCnt[b]++; else if (hits[b] & 1) insideCnt[b]++;
        hits[b] = 0; graze[b] = 0;
      }
      touched.length = 0;
    }
    let dpt = 0;
    for (let i = 0; i < pairTouched.length; i++) {
      const b = pairTouched[i]; const known = np - grazeCnt[b];
      if (known > 0 && insideCnt[b] === known) dpt++;
      insideCnt[b] = 0; grazeCnt[b] = 0;
    }
    pairTouched.length = 0; depth[c] = dpt;
  }
  return depth;
}

/* decide per component whether the whole component must be flipped (after local consistency) */
function componentOrientation(mesh, opp, comp, ncomp, flip, storedNormals, quick) {
  const nf = mesh.nf, F = mesh.F, V = mesh.V, dead = mesh.dead, src = mesh.src;
  const closed = new Uint8Array(ncomp).fill(1);
  const vol = new Float64Array(ncomp), vote = new Float64Array(ncomp), area = new Float64Array(ncomp);
  const faceArea = new Float64Array(nf), flags = mesh.flags;
  const n = [0, 0, 0];
  for (let f = 0; f < nf; f++) {
    if (dead[f]) continue; const c = comp[f]; if (c < 0) continue;
    const sgn = flip[f] ? -1 : 1;
    for (let k = 0; k < 3; k++) if (opp[f * 3 + k] < 0) { closed[c] = 0; break; }
    vol[c] += sgn * det3(V, F[f * 3], F[f * 3 + 1], F[f * 3 + 2]);
    faceArea[f] = faceNormalInto(V, F, f, n);
    area[c] += faceArea[f];
    if (storedNormals && src[f] >= 0) {
      const s = src[f] * 3;
      vote[c] += sgn * (n[0] * storedNormals[s] + n[1] * storedNormals[s + 1] + n[2] * storedNormals[s + 2]);
    }
  }
  const depth = quick ? new Int32Array(ncomp) : nestingDepths(mesh, comp, ncomp, closed);
  // what the input meant: when this shell faces outward, how much of its original area keeps its original winding?
  // A shell drawn outward is a part (even when it sits inside another one); only a shell drawn inward is a cavity.
  const agree = new Float64Array(ncomp), counted = new Float64Array(ncomp);
  for (let f = 0; f < nf; f++) {
    if (dead[f]) continue; const c = comp[f]; if (c < 0 || (flags && (flags[f] & FLAG_FILL))) continue;
    const inputFlipped = flags ? (flags[f] & FLAG_FLIPPED ? 1 : 0) : 0;
    const outwardFlip = (flip[f] ? 1 : 0) ^ (vol[c] < 0 ? 1 : 0);
    counted[c] += faceArea[f];
    if ((inputFlipped ^ outwardFlip) === 0) agree[c] += faceArea[f];
  }
  const drawnOutward = new Uint8Array(ncomp);
  for (let c = 0; c < ncomp; c++) drawnOutward[c] = counted[c] > 0 ? (agree[c] >= 0.5 * counted[c] ? 1 : 0) : 1;
  const compFlip = new Uint8Array(ncomp);
  for (let c = 0; c < ncomp; c++) {
    if (closed[c]) {
      if (Math.abs(vol[c]) < 1e-300) continue;
      const want = ((depth[c] & 1) && !drawnOutward[c]) ? -1 : 1;
      if ((vol[c] < 0 ? -1 : 1) !== want) compFlip[c] = 1;
    } else {
      if (Math.abs(vote[c]) > 1e-9) compFlip[c] = vote[c] < 0 ? 1 : 0;
      else compFlip[c] = vol[c] < 0 ? 1 : 0;
    }
  }
  return { compFlip, closed, vol, depth, area, drawnOutward };
}

function applyFlips(mesh, flip, compFlip, comp) {
  const F = mesh.F, flags = mesh.flags, dead = mesh.dead; let n = 0;
  for (let f = 0; f < mesh.nf; f++) {
    if (dead[f]) continue;
    if ((flip[f] ^ (compFlip ? compFlip[comp[f]] : 0)) & 1) {
      const t = F[f * 3 + 1]; F[f * 3 + 1] = F[f * 3 + 2]; F[f * 3 + 2] = t; flags[f] ^= FLAG_FLIPPED; n++;
    }
  }
  return n;
}

/* ------------------------------------------------------------- duplicates */
function findDuplicates(mesh, cancelOpposite, topo) {
  const nf = mesh.nf, F = mesh.F, dead = mesh.dead;
  const size = nextPow2(Math.max(16, nf * 2)), mask = size - 1;
  const table = new Int32Array(size).fill(-1);
  const gParity = new Int8Array(nf), gMixed = new Uint8Array(nf), gCount = new Int32Array(nf);
  const group = new Int32Array(nf).fill(-1);
  const key = new Uint32Array(nf * 3);
  for (let f = 0; f < nf; f++) {
    if (dead[f]) continue;
    let a = F[f * 3], b = F[f * 3 + 1], c = F[f * 3 + 2];
    if (a === b || b === c || a === c) continue;
    const inv = (a > b ? 1 : 0) + (a > c ? 1 : 0) + (b > c ? 1 : 0);
    let t; if (a > b) { t = a; a = b; b = t; } if (b > c) { t = b; b = c; c = t; } if (a > b) { t = a; a = b; b = t; }
    key[f * 3] = a; key[f * 3 + 1] = b; key[f * 3 + 2] = c;
    let h = mix3(a, b, c) & mask, g = -1;
    while (true) { const t2 = table[h]; if (t2 < 0) break; if (key[t2 * 3] === a && key[t2 * 3 + 1] === b && key[t2 * 3 + 2] === c) { g = t2; break; } h = (h + 1) & mask; }
    if (g < 0) { table[h] = f; group[f] = f; gParity[f] = inv & 1; gCount[f] = 1; }
    else { group[f] = g; gCount[g]++; if ((inv & 1) !== gParity[g]) gMixed[g] = 1; }
  }
  // keeper per group. Same winding: keep the first. Opposite windings: keep the copy whose edges agree with the
  // surrounding faces (a hole fill agrees by construction); a pair with no outside neighbours at all is a
  // zero-volume flap and both copies go.
  const keeper = new Int32Array(nf).fill(-1), best = new Int32Array(nf).fill(-1); const flags = mesh.flags;
  const consistentNeighbours = (f) => {
    if (!topo) return (flags[f] & FLAG_FILL) ? 1 : 0;
    let n = 0;
    for (let k = 0; k < 3; k++) {
      const s = f * 3 + k, e = topo.sEdge[s]; if (e < 0) continue;
      const a = F[s], b = F[f * 3 + (k === 2 ? 0 : k + 1)];
      for (let t = topo.eFirst[e]; t >= 0; t = topo.sNext[t]) {
        const h = (t / 3) | 0; if (h === f || group[h] === group[f] || dead[h]) continue;
        const hk = t % 3; const c = F[t], d = F[h * 3 + (hk === 2 ? 0 : hk + 1)];
        if (c === b && d === a) { n++; break; }
      }
    }
    return n;
  };
  for (let f = 0; f < nf; f++) {
    const g = group[f]; if (g < 0 || gCount[g] < 2) continue;
    if (!gMixed[g]) { if (keeper[g] < 0) keeper[g] = f; continue; }
    if (cancelOpposite !== false) continue;
    const sc = consistentNeighbours(f);
    if (sc > best[g] || (sc === best[g] && (flags[f] & FLAG_FILL) && !(flags[keeper[g]] & FLAG_FILL))) { best[g] = sc; keeper[g] = f; }
  }
  const remove = []; let dupCount = 0, cancelled = 0;
  for (let f = 0; f < nf; f++) {
    const g = group[f]; if (g < 0 || gCount[g] < 2) continue;
    if (gMixed[g] && (cancelOpposite !== false || best[g] <= 0)) { remove.push(f); cancelled++; }
    else if (f !== keeper[g]) remove.push(f);
    if (f !== g) dupCount++;
  }
  return { count: dupCount, remove, cancelled };
}

/* ------------------------------------------------------------ degenerates */
function classifyDegenerate(mesh, tol) {
  const nf = mesh.nf, F = mesh.F, V = mesh.V, dead = mesh.dead;
  const needles = [], caps = [];   // needles: [f, va, vb]  caps: [f, baseSlot(0..2)]
  for (let f = 0; f < nf; f++) {
    if (dead[f]) continue;
    const a = F[f * 3], b = F[f * 3 + 1], c = F[f * 3 + 2];
    if (a === b || b === c || c === a) { needles.push(f, -1, -1); continue; }
    const ax = V[a * 3], ay = V[a * 3 + 1], az = V[a * 3 + 2], bx = V[b * 3], by = V[b * 3 + 1], bz = V[b * 3 + 2], cx = V[c * 3], cy = V[c * 3 + 1], cz = V[c * 3 + 2];
    const lab = Math.hypot(bx - ax, by - ay, bz - az), lbc = Math.hypot(cx - bx, cy - by, cz - bz), lca = Math.hypot(ax - cx, ay - cy, az - cz);
    let mn = lab, va = a, vb = b;
    if (lbc < mn) { mn = lbc; va = b; vb = c; }
    if (lca < mn) { mn = lca; va = c; vb = a; }
    if (mn < tol) { needles.push(f, va, vb); continue; }
    const ux = bx - ax, uy = by - ay, uz = bz - az, vx = cx - ax, vy = cy - ay, vz = cz - az;
    const area2 = Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx);
    let longest = lab, slot = 0; if (lbc > longest) { longest = lbc; slot = 1; } if (lca > longest) { longest = lca; slot = 2; }
    if (area2 / longest < tol) caps.push(f, slot);
  }
  return { needles, caps };
}

function collapseNeedles(mesh, needles) {
  const parent = new Int32Array(mesh.nv); for (let i = 0; i < mesh.nv; i++) parent[i] = i;
  const find = (a) => { while (parent[a] !== a) { parent[a] = parent[parent[a]]; a = parent[a]; } return a; };
  let merges = 0;
  for (let i = 0; i < needles.length; i += 3) {
    const va = needles[i + 1], vb = needles[i + 2]; if (va < 0) continue;
    const ra = find(va), rb = find(vb); if (ra !== rb) { parent[rb] = ra; merges++; }
  }
  const F = mesh.F; let killed = 0;
  if (merges) for (let i = 0; i < mesh.nf * 3; i++) F[i] = find(F[i]);
  for (let f = 0; f < mesh.nf; f++) {
    if (mesh.dead[f]) continue;
    const a = F[f * 3], b = F[f * 3 + 1], c = F[f * 3 + 2];
    if (a === b || b === c || c === a) { mesh.killFace(f); killed++; }
  }
  return killed;
}

/* split a face along the edge at slot k, inserting the given vertices (in order from F[s] to F[next]) */
function splitFaceEdge(mesh, f, k, inserts) {
  const F = mesh.F, b0 = f * 3;
  const a = F[b0 + k], b = F[b0 + (k === 2 ? 0 : k + 1)], d = F[b0 + (k === 0 ? 2 : k - 1)];
  const src = mesh.src[f], fl = mesh.flags[f] | FLAG_SPLIT;
  mesh.killFace(f);
  let prev = a;
  for (let i = 0; i < inserts.length; i++) { mesh.addFace(prev, inserts[i], d, src, fl); prev = inserts[i]; }
  mesh.addFace(prev, b, d, src, fl);
}

/* zero-height (collinear) faces are removed; the exposed collinear gap is closed by gap welding + T-junction stitching */
function removeCaps(mesh, caps) {
  let n = 0;
  for (let i = 0; i < caps.length; i += 2) { const f = caps[i]; if (!mesh.dead[f]) { mesh.killFace(f); n++; } }
  return n;
}

/* ----------------------------------------------------------- non-manifold */
function fixNonManifold(mesh, topo, comp, iteration) {
  const F = mesh.F, V = mesh.V, opp = topo.opp;
  const n = [0, 0, 0];
  let removed = 0, paired = 0;
  for (const e of topo.nmEdges) {
    const rays = [];
    const a = topo.eLo[e], b = topo.eHi[e];
    let dx = V[b * 3] - V[a * 3], dy = V[b * 3 + 1] - V[a * 3 + 1], dz = V[b * 3 + 2] - V[a * 3 + 2];
    const dl = Math.hypot(dx, dy, dz) || 1; dx /= dl; dy /= dl; dz /= dl;
    // frame u,v with u x v = d
    let tx = 0, ty = 0, tz = 0; const adx = Math.abs(dx), ady = Math.abs(dy), adz = Math.abs(dz);
    if (adx <= ady && adx <= adz) tx = 1; else if (ady <= adz) ty = 1; else tz = 1;
    let ux = ty * dz - tz * dy, uy = tz * dx - tx * dz, uz = tx * dy - ty * dx;
    const ul = Math.hypot(ux, uy, uz) || 1; ux /= ul; uy /= ul; uz /= ul;
    const vx = dy * uz - dz * uy, vy = dz * ux - dx * uz, vz = dx * uy - dy * ux;
    for (let s = topo.eFirst[e]; s >= 0; s = topo.sNext[s]) {
      const f = (s / 3) | 0; if (mesh.dead[f]) continue;
      const k = s % 3, c = F[f * 3 + (k === 0 ? 2 : k - 1)];
      let wx = V[c * 3] - V[a * 3], wy = V[c * 3 + 1] - V[a * 3 + 1], wz = V[c * 3 + 2] - V[a * 3 + 2];
      const wd = wx * dx + wy * dy + wz * dz; wx -= wd * dx; wy -= wd * dy; wz -= wd * dz;
      const wl = Math.hypot(wx, wy, wz) || 1; wx /= wl; wy /= wl; wz /= wl;
      const theta = Math.atan2(wx * vx + wy * vy + wz * vz, wx * ux + wy * uy + wz * uz);
      faceNormalInto(V, F, f, n);
      // rotate w by +90deg about d: d x w
      const px = dy * wz - dz * wy, py = dz * wx - dx * wz, pz = dx * wy - dy * wx;
      const matCCW = (px * n[0] + py * n[1] + pz * n[2]) < 0;
      rays.push({ s, f, theta, matCCW, comp: comp[f] });
    }
    const k = rays.length;
    if (k < 3) { if (k === 2) { opp[rays[0].s] = rays[1].s; opp[rays[1].s] = rays[0].s; } continue; }
    rays.sort((p, q) => p.theta - q.theta);
    const pairScore = (r1, r2) => (r1.comp === r2.comp ? 4 : 0) + ((r1.matCCW && !r2.matCCW) ? 2 : 0);
    let best = null, bestScore = -Infinity;
    const leftoverOptions = (k & 1) ? rays.map((_, i) => i) : [-1];
    for (const lo of leftoverOptions) {
      const rest = lo < 0 ? rays : rays.filter((_, i) => i !== lo);
      const m = rest.length;
      for (let parity = 0; parity < 2; parity++) {
        let score = 0; const pairs = [];
        for (let i = parity; i < m + parity; i += 2) {
          const r1 = rest[i % m], r2 = rest[(i + 1) % m];
          score += pairScore(r1, r2); pairs.push([r1, r2]);
        }
        if (score > bestScore) { bestScore = score; best = { pairs, leftover: lo < 0 ? null : rays[lo] }; }
      }
    }
    if (iteration >= 2 && best.pairs.length > 1) {
      // still non-manifold after a previous attempt: keep only the best pair, drop the rest
      best.pairs.sort((p, q) => pairScore(q[0], q[1]) - pairScore(p[0], p[1]));
      for (let i = 1; i < best.pairs.length; i++) { mesh.killFace(best.pairs[i][0].f); mesh.killFace(best.pairs[i][1].f); removed += 2; }
      best.pairs.length = 1;
    }
    for (const [r1, r2] of best.pairs) { opp[r1.s] = r2.s; opp[r2.s] = r1.s; paired++; }
    if (best.leftover) { mesh.killFace(best.leftover.f); removed++; }
  }
  // clear pairings that point at dead faces
  for (let s = 0; s < mesh.nf * 3; s++) { const o = opp[s]; if (o >= 0 && (mesh.dead[(o / 3) | 0] || mesh.dead[(s / 3) | 0])) opp[s] = -1; }
  const split = splitVertices(mesh, opp);
  return { removed, paired, split };
}

/* separate vertex umbrellas that are not a single disk / half-disk */
function splitVertices(mesh, opp) {
  const nf = mesh.nf, F = mesh.F, dead = mesh.dead, nv0 = mesh.nv;
  const vCount = new Int32Array(nv0 + 1);
  for (let f = 0; f < nf; f++) { if (dead[f]) continue; vCount[F[f * 3] + 1]++; vCount[F[f * 3 + 1] + 1]++; vCount[F[f * 3 + 2] + 1]++; }
  for (let v = 0; v < nv0; v++) vCount[v + 1] += vCount[v];
  const corners = new Int32Array(vCount[nv0]); const fillp = vCount.slice(0, nv0);
  for (let f = 0; f < nf; f++) { if (dead[f]) continue; for (let c = 0; c < 3; c++) corners[fillp[F[f * 3 + c]]++] = f * 3 + c; }
  const parent = new Int32Array(nf * 3);
  const find = (a) => { while (parent[a] !== a) { parent[a] = parent[parent[a]]; a = parent[a]; } return a; };
  let created = 0;
  const V = mesh.V;
  for (let v = 0; v < nv0; v++) {
    const st = vCount[v], en = vCount[v + 1]; if (en - st < 2) continue;
    for (let i = st; i < en; i++) parent[corners[i]] = corners[i];
    for (let i = st; i < en; i++) {
      const s = corners[i], f = (s / 3) | 0, c = s % 3;
      // outgoing edge slot c: (v -> next). Opposite half-edge is (next -> v); v's corner there is (o%3+1)%3
      const o1 = opp[s];
      if (o1 >= 0) { const h = (o1 / 3) | 0, oc = (o1 % 3 + 1) % 3; const ra = find(s), rb = find(h * 3 + oc); if (ra !== rb) parent[rb] = ra; }
      // incoming edge slot (c+2)%3: (prev -> v). Opposite is (v -> prev); v's corner there is o%3
      const s2 = f * 3 + (c === 0 ? 2 : c - 1), o2 = opp[s2];
      if (o2 >= 0) { const h = (o2 / 3) | 0, oc = o2 % 3; const ra = find(s), rb = find(h * 3 + oc); if (ra !== rb) parent[rb] = ra; }
    }
    // group by root; first root keeps v
    let firstRoot = -1; let rootMap = null;
    for (let i = st; i < en; i++) {
      const s = corners[i], r = find(s);
      if (firstRoot < 0) { firstRoot = r; continue; }
      if (r === firstRoot) continue;
      if (!rootMap) rootMap = new Map();
      let nvid = rootMap.get(r);
      if (nvid === undefined) { nvid = mesh.addVertex(V[v * 3], V[v * 3 + 1], V[v * 3 + 2]); rootMap.set(r, nvid); created++; }
      mesh.F[s] = nvid;
    }
  }
  return created;
}

/* ------------------------------------------------------------ T-junctions */
function fixTJunctions(mesh, topo, tol, endTol) {
  endTol = endTol || tol;
  const F = mesh.F, V = mesh.V, nf = mesh.nf;
  const isB = new Uint8Array(mesh.nv); const bslots = [];
  for (let s = 0; s < nf * 3; s++) {
    const e = topo.sEdge[s]; if (e < 0 || topo.eCnt[e] !== 1) continue; if (mesh.dead[(s / 3) | 0]) continue;
    bslots.push(s); isB[topo.eLo[e]] = 1; isB[topo.eHi[e]] = 1;
  }
  if (bslots.length < 2) return 0;
  // boundary neighbours of every boundary vertex (a T-junction vertex has boundary edges running along the coarse edge)
  const nbHead = new Int32Array(mesh.nv).fill(-1), nbNext = new Int32Array(bslots.length * 2), nbVert = new Int32Array(bslots.length * 2); let nbn = 0;
  const addNb = (v, w) => { nbVert[nbn] = w; nbNext[nbn] = nbHead[v]; nbHead[v] = nbn++; };
  for (const s of bslots) { const e = topo.sEdge[s]; addNb(topo.eLo[e], topo.eHi[e]); addNb(topo.eHi[e], topo.eLo[e]); }
  const bv = []; for (let v = 0; v < mesh.nv; v++) if (isB[v]) bv.push(v);
  bv.sort((p, q) => V[p * 3] - V[q * 3]);
  const bx = new Float64Array(bv.length); for (let i = 0; i < bv.length; i++) bx[i] = V[bv[i] * 3];
  const lowerBound = (x) => { let lo = 0, hi = bx.length; while (lo < hi) { const m = (lo + hi) >> 1; if (bx[m] < x) lo = m + 1; else hi = m; } return lo; };
  const perFace = new Map(); // f -> { slot -> [ {v,t} ] }
  const tol2 = tol * tol; let budget = 4e7;
  const why = { t: 0, dist: 0, end: 0, along: 0, fresh: 0, full: 0, cand: 0 };
  for (const s of bslots) {
    const f = (s / 3) | 0, k = s % 3;
    const a = F[s], b = F[f * 3 + (k === 2 ? 0 : k + 1)], d = F[f * 3 + (k === 0 ? 2 : k - 1)];
    const ax = V[a * 3], ay = V[a * 3 + 1], az = V[a * 3 + 2];
    const ex = V[b * 3] - ax, ey = V[b * 3 + 1] - ay, ez = V[b * 3 + 2] - az;
    const el2 = ex * ex + ey * ey + ez * ez; if (el2 <= tol2 * 4) continue;
    const xmin = Math.min(ax, V[b * 3]) - tol, xmax = Math.max(ax, V[b * 3]) + tol;
    let i = lowerBound(xmin);
    for (; i < bv.length && bx[i] <= xmax; i++) {
      if (--budget < 0) break;
      const c = bv[i]; if (c === a || c === b || c === d) continue;
      const cx = V[c * 3] - ax, cy = V[c * 3 + 1] - ay, cz = V[c * 3 + 2] - az;
      const t = (cx * ex + cy * ey + cz * ez) / el2; if (t <= 0 || t >= 1) { why.t++; continue; }
      const px = cx - t * ex, py = cy - t * ey, pz = cz - t * ez;
      if (px * px + py * py + pz * pz > tol2) { why.dist++; continue; }
      why.cand++;
      // must be away from endpoints
      const el = Math.sqrt(el2); if (t * el < endTol || (1 - t) * el < endTol) { why.end++; continue; }
      // a boundary neighbour of c must also lie on the segment (or at one of its ends): the fine boundary runs along ab
      let along = false;
      for (let q = nbHead[c]; q >= 0 && !along; q = nbNext[q]) {
        const w = nbVert[q]; if (w === a || w === b) { along = true; break; }
        const wx = V[w * 3] - ax, wy = V[w * 3 + 1] - ay, wz = V[w * 3 + 2] - az;
        const tw = (wx * ex + wy * ey + wz * ez) / el2; if (tw < -tol / el || tw > 1 + tol / el) continue;
        const qx = wx - tw * ex, qy = wy - tw * ey, qz = wz - tw * ez;
        if (qx * qx + qy * qy + qz * qz <= tol2) along = true;
      }
      if (!along) { why.along++; continue; }
      let entry = perFace.get(f); if (!entry) { entry = new Map(); perFace.set(f, entry); }
      let list = entry.get(k); if (!list) { list = []; entry.set(k, list); }
      list.push({ v: c, t });
    }
    if (budget < 0) break;
  }
  let splits = 0, skippedFaces = 0;
  if (api._dbg) api._dbg.push(`fixTJunctions: tol=${tol.toExponential(3)} endTol=${endTol.toExponential(3)} bslots=${bslots.length} bverts=${bv.length} facesWithInserts=${perFace.size} reasons=${JSON.stringify(why)}`);
  api._why = why;
  for (const [f, slots] of perFace) {
    if (mesh.dead[f]) continue;
    for (const list of slots.values()) { list.sort((p, q) => p.t - q.t); }
    let single = slots.size === 1;
    if (single) {
      const [k, list] = slots.entries().next().value;
      const seen = new Set(); const ins = [];
      for (const it of list) if (!seen.has(it.v)) { seen.add(it.v); ins.push(it.v); }
      const d = F[f * 3 + (k === 0 ? 2 : k - 1)];
      const a = F[f * 3 + k], b = F[f * 3 + (k === 2 ? 0 : k + 1)];
      let fresh = true; for (const v of ins) if (topo.findEdge(v, d) >= 0) { fresh = false; break; }
      const seq = [a, ...ins, b];
      for (let i = 0; i + 1 < seq.length && fresh; i++) { const e2 = topo.findEdge(seq[i], seq[i + 1]); if (e2 >= 0 && topo.eCnt[e2] >= 2) fresh = false; }
      if (fresh) { splitFaceEdge(mesh, f, k, ins); splits += ins.length; } else { skippedFaces++; why.fresh++; continue; }
    }
    if (!single) {
      let ok = true;
      for (let k = 0; k < 3 && ok; k++) {
        const list = slots.get(k); if (!list) continue;
        const seq = [F[f * 3 + k]]; const seen = new Set(); for (const it of list) if (!seen.has(it.v)) { seen.add(it.v); seq.push(it.v); } seq.push(F[f * 3 + (k === 2 ? 0 : k + 1)]);
        for (let i = 0; i + 1 < seq.length; i++) { const e2 = topo.findEdge(seq[i], seq[i + 1]); if (e2 >= 0 && topo.eCnt[e2] >= 2) { ok = false; break; } }
      }
      if (!ok) { skippedFaces++; why.full++; continue; }
      // polygon around the face with inserted points; fan from centroid to avoid collinear triangles
      const poly = [];
      for (let k = 0; k < 3; k++) {
        poly.push(F[f * 3 + k]);
        const list = slots.get(k); if (list) { const seen = new Set(); for (const it of list) if (!seen.has(it.v)) { seen.add(it.v); poly.push(it.v); splits++; } }
      }
      const a = F[f * 3], b = F[f * 3 + 1], c = F[f * 3 + 2];
      const cen = mesh.addVertex((V[a * 3] + V[b * 3] + V[c * 3]) / 3, (V[a * 3 + 1] + V[b * 3 + 1] + V[c * 3 + 1]) / 3, (V[a * 3 + 2] + V[b * 3 + 2] + V[c * 3 + 2]) / 3);
      const src = mesh.src[f], fl = mesh.flags[f] | FLAG_SPLIT; mesh.killFace(f);
      for (let i = 0; i < poly.length; i++) mesh.addFace(poly[i], poly[(i + 1) % poly.length], cen, src, fl);
    }
  }
  if (api._dbg) api._dbg.push(`fixTJunctions: splits=${splits} skippedFaces=${skippedFaces} reasons=${JSON.stringify(why)}`);
  return splits;
}

/* ----------------------------------------------------------- hole finding */
function boundaryLoops(mesh, topo) {
  const nf = mesh.nf, F = mesh.F, nv = mesh.nv;
  const outHead = new Int32Array(nv).fill(-1), outNext = new Int32Array(nf * 3).fill(-1), used = new Uint8Array(nf * 3);
  let nb = 0;
  for (let s = 0; s < nf * 3; s++) {
    const e = topo.sEdge[s]; if (e < 0 || topo.eCnt[e] !== 1 || mesh.dead[(s / 3) | 0]) continue;
    const a = F[s]; outNext[s] = outHead[a]; outHead[a] = s; nb++;
  }
  const loops = [], loopSlots = []; let broken = 0;
  if (!nb) return { loops, loopSlots, broken, boundarySlots: 0 };
  for (let s0 = 0; s0 < nf * 3; s0++) {
    if (used[s0] || !isBoundarySlot(s0)) continue;
    const verts = [], slots = []; let s = s0; let ok = false; let guard = nb + 1;
    while (guard-- > 0) {
      used[s] = 1; verts.push(F[s]); slots.push(s);
      const f = (s / 3) | 0, k = s % 3, b = F[f * 3 + (k === 2 ? 0 : k + 1)];
      if (b === F[s0]) { ok = true; break; }
      let nxt = -1;
      for (let t = outHead[b]; t >= 0; t = outNext[t]) if (!used[t]) { nxt = t; break; }
      if (nxt < 0) break;
      s = nxt;
    }
    if (ok && verts.length >= 3) { loops.push(verts); loopSlots.push(slots); } else broken++;
  }
  function isBoundarySlot(s) { const e = topo.sEdge[s]; return e >= 0 && topo.eCnt[e] === 1 && !mesh.dead[(s / 3) | 0]; }
  return { loops, loopSlots, broken, boundarySlots: nb };
}

function loopGeometry(V, loop) {
  // Newell normal, centroid, planarity, extent
  const n = loop.length; let nx = 0, ny = 0, nz = 0, cx = 0, cy = 0, cz = 0;
  let mnx = Infinity, mny = Infinity, mnz = Infinity, mxx = -Infinity, mxy = -Infinity, mxz = -Infinity;
  for (let i = 0; i < n; i++) {
    const a = loop[i] * 3, b = loop[(i + 1) % n] * 3;
    const ax = V[a], ay = V[a + 1], az = V[a + 2], bx = V[b], by = V[b + 1], bz = V[b + 2];
    nx += (ay - by) * (az + bz); ny += (az - bz) * (ax + bx); nz += (ax - bx) * (ay + by);
    cx += ax; cy += ay; cz += az;
    if (ax < mnx) mnx = ax; if (ax > mxx) mxx = ax; if (ay < mny) mny = ay; if (ay > mxy) mxy = ay; if (az < mnz) mnz = az; if (az > mxz) mxz = az;
  }
  const nl = Math.hypot(nx, ny, nz);
  if (nl > 0) { nx /= nl; ny /= nl; nz /= nl; }
  cx /= n; cy /= n; cz /= n;
  let maxDev = 0, perimeter = 0;
  for (let i = 0; i < n; i++) {
    const a = loop[i] * 3, b = loop[(i + 1) % n] * 3;
    const dev = Math.abs((V[a] - cx) * nx + (V[a + 1] - cy) * ny + (V[a + 2] - cz) * nz); if (dev > maxDev) maxDev = dev;
    perimeter += Math.hypot(V[b] - V[a], V[b + 1] - V[a + 1], V[b + 2] - V[a + 2]);
  }
  const extent = Math.hypot(mxx - mnx, mxy - mny, mxz - mnz);
  return { n: [nx, ny, nz], c: [cx, cy, cz], maxDev, extent, perimeter, degenerateNormal: nl === 0, area2: nl, min: [mnx, mny, mnz], max: [mxx, mxy, mxz] };
}

/* 2D basis for a plane normal */
function planeBasis(n) {
  const ax = Math.abs(n[0]), ay = Math.abs(n[1]), az = Math.abs(n[2]);
  let t = ax <= ay && ax <= az ? [1, 0, 0] : (ay <= az ? [0, 1, 0] : [0, 0, 1]);
  let u = [t[1] * n[2] - t[2] * n[1], t[2] * n[0] - t[0] * n[2], t[0] * n[1] - t[1] * n[0]];
  const ul = Math.hypot(u[0], u[1], u[2]) || 1; u = [u[0] / ul, u[1] / ul, u[2] / ul];
  const v = [n[1] * u[2] - n[2] * u[1], n[2] * u[0] - n[0] * u[2], n[0] * u[1] - n[1] * u[0]];
  return { u, v };
}

/* ---- minimum-weight triangulation (Liepa 2003): weight = (max dihedral, area) ---- */
function triangulateDP(V, poly, edgeNormals, canConnect) {
  const n = poly.length;
  const forb = new Uint8Array(n * n);
  if (canConnect) for (let i = 0; i < n; i++) for (let j = i + 2; j < n; j++) { if (i === 0 && j === n - 1) continue; if (!canConnect(poly[i], poly[j])) forb[i * n + j] = 1; }
  const P = new Float64Array(n * 3);
  for (let i = 0; i < n; i++) { P[i * 3] = V[poly[i] * 3]; P[i * 3 + 1] = V[poly[i] * 3 + 1]; P[i * 3 + 2] = V[poly[i] * 3 + 2]; }
  const A = new Float64Array(n * n).fill(0), R = new Float64Array(n * n).fill(0), L = new Int32Array(n * n).fill(-1);
  const N = new Float64Array(n * n * 3); // normal of the triangle chosen for span (i,j) (i.e. triangle i, L[i,j], j)
  const triNormal = (i, k, j, out) => {
    const ux = P[k * 3] - P[i * 3], uy = P[k * 3 + 1] - P[i * 3 + 1], uz = P[k * 3 + 2] - P[i * 3 + 2];
    const vx = P[j * 3] - P[i * 3], vy = P[j * 3 + 1] - P[i * 3 + 1], vz = P[j * 3 + 2] - P[i * 3 + 2];
    let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const l = Math.hypot(nx, ny, nz); if (l > 0) { nx /= l; ny /= l; nz /= l; }
    out[0] = nx; out[1] = ny; out[2] = nz; return l * 0.5;
  };
  const dih = (n1, o1, n2, o2) => { const d = n1[o1] * n2[o2] + n1[o1 + 1] * n2[o2 + 1] + n1[o1 + 2] * n2[o2 + 2]; return Math.acos(Math.max(-1, Math.min(1, d))); };
  const tn = [0, 0, 0];
  for (let len = 2; len < n; len++) {
    for (let i = 0; i + len < n; i++) {
      const j = i + len; let bestA = Infinity, bestR = Infinity, bestK = -1, bnx = 0, bny = 0, bnz = 0;
      for (let k = i + 1; k < j; k++) {
        if ((k - i >= 2 && (forb[i * n + k] || L[i * n + k] < 0)) || (j - k >= 2 && (forb[k * n + j] || L[k * n + j] < 0))) continue;
        const area = triNormal(i, k, j, tn);
        let ang = Math.max(A[i * n + k], A[k * n + j]);
        // dihedral with left span (i,k)
        let d1;
        if (k === i + 1) d1 = dih(tn, 0, edgeNormals, i * 3); else d1 = dih(tn, 0, N, (i * n + k) * 3);
        let d2;
        if (j === k + 1) d2 = dih(tn, 0, edgeNormals, k * 3); else d2 = dih(tn, 0, N, (k * n + j) * 3);
        let d3 = 0;
        if (i === 0 && j === n - 1) d3 = dih(tn, 0, edgeNormals, (n - 1) * 3);
        ang = Math.max(ang, d1, d2, d3);
        const r = R[i * n + k] + R[k * n + j] + area;
        if (ang < bestA - 1e-9 || (Math.abs(ang - bestA) <= 1e-9 && r < bestR)) { bestA = ang; bestR = r; bestK = k; bnx = tn[0]; bny = tn[1]; bnz = tn[2]; }
      }
      A[i * n + j] = bestA; R[i * n + j] = bestR; L[i * n + j] = bestK;
      N[(i * n + j) * 3] = bnx; N[(i * n + j) * 3 + 1] = bny; N[(i * n + j) * 3 + 2] = bnz;
    }
  }
  if (L[n - 1] < 0) return null;
  const tris = [];
  const rec = (i, j) => { if (j - i < 2) return; const k = L[i * n + j]; tris.push(poly[i], poly[k], poly[j]); rec(i, k); rec(k, j); };
  rec(0, n - 1);
  return tris;
}

/* ---- 2D ear clipping with hole bridging (outer CCW, holes CW). Returns flat index triples into pts ---- */
function earClip2D(px, py, outer, holes, canConnect) {
  const mk = (i) => ({ i, x: px[i], y: py[i], prev: null, next: null });
  const link = (ids) => {
    let head = null, last = null;
    for (const i of ids) { const nd = mk(i); if (!head) head = nd; else { last.next = nd; nd.prev = last; } last = nd; }
    if (head) { head.prev = last; last.next = head; }
    return head;
  };
  const cross = (a, b, c) => (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
  const inTri = (ax, ay, bx, by, cx, cy, x, y) => ((bx - ax) * (y - ay) - (by - ay) * (x - ax)) >= 0 && ((cx - bx) * (y - by) - (cy - by) * (x - bx)) >= 0 && ((ax - cx) * (y - cy) - (ay - cy) * (x - cx)) >= 0;
  let head = link(outer);
  if (!head) return [];
  // remove consecutive duplicate points
  const dedupe = (h) => {
    let n = 0, p = h; do { n++; p = p.next; } while (p !== h);
    p = h; let guard = 2 * n + 2;
    while (guard-- > 0 && p.next !== p) {
      if (p.x === p.next.x && p.y === p.next.y) { const r = p.next; p.next = r.next; r.next.prev = p; if (r === h) h = p; } else p = p.next;
    }
    return h;
  };
  head = dedupe(head);
  const locallyInside = (a, b) => cross(a.prev, a, a.next) > 0 ? (cross(a, b, a.next) <= 0 && cross(a, a.prev, b) <= 0) : (cross(a, b, a.prev) > 0 || cross(a, a.next, b) > 0);
  // bridge holes, sorted by leftmost x
  const holeHeads = holes.map((h) => link(h)).filter((h) => h);
  const leftmost = (h) => { let p = h, m = h; do { if (p.x < m.x || (p.x === m.x && p.y < m.y)) m = p; p = p.next; } while (p !== h); return m; };
  const queue = holeHeads.map((h) => leftmost(h)).sort((a, b) => a.x - b.x);
  for (const hole of queue) {
    const hx = hole.x, hy = hole.y;
    let qx = -Infinity, m = null, p = head;
    do {
      if (hy <= p.y && hy >= p.next.y && p.next.y !== p.y) {
        const x = p.x + (hy - p.y) * (p.next.x - p.x) / (p.next.y - p.y);
        if (x <= hx && x > qx) { qx = x; m = p.x < p.next.x ? p : p.next; if (x === hx) break; }
      }
      p = p.next;
    } while (p !== head);
    if (!m) continue;
    const stop = m, mx = m.x, my = m.y; let tanMin = Infinity; p = m;
    do {
      if (hx >= p.x && p.x >= mx && hx !== p.x && inTri(hy < my ? hx : qx, hy, mx, my, hy < my ? qx : hx, hy, p.x, p.y)) {
        const tan = Math.abs(hy - p.y) / (hx - p.x);
        if (locallyInside(p, hole) && (tan < tanMin || (tan === tanMin && p.x > m.x))) { m = p; tanMin = tan; }
      }
      p = p.next;
    } while (p !== stop);
    // split: connect m -> hole
    const a = m, b = hole;
    const a2 = mk(a.i), b2 = mk(b.i);
    const an = a.next, bp = b.prev;
    a.next = b; b.prev = a; a2.next = an; an.prev = a2; b2.next = a2; a2.prev = b2; bp.next = b2; b2.prev = bp;
  }
  // ear clipping
  const tris = [];
  let ear = head, stop = head; let guard = 0;
  const count = () => { let c = 0, p = head; do { c++; p = p.next; } while (p !== head); return c; };
  let remaining = count();
  const isEar = (e) => {
    const a = e.prev, b = e, c = e.next;
    if (cross(a, b, c) <= 0) return false;
    if (canConnect && !canConnect(a.i, c.i)) return false;
    let p = c.next;
    while (p !== a) {
      if (!((p.x === a.x && p.y === a.y) || (p.x === b.x && p.y === b.y) || (p.x === c.x && p.y === c.y)) && inTri(a.x, a.y, b.x, b.y, c.x, c.y, p.x, p.y) && cross(p.prev, p, p.next) <= 0) return false;
      p = p.next;
    }
    return true;
  };
  while (remaining > 3) {
    if (isEar(ear)) {
      tris.push(ear.prev.i, ear.i, ear.next.i);
      ear.prev.next = ear.next; ear.next.prev = ear.prev;
      if (head === ear) head = ear.next;
      ear = ear.next; stop = ear; remaining--; guard = 0; continue;
    }
    ear = ear.next;
    if (ear === stop) {
      // no ear found: clip the most convex vertex to guarantee progress
      let bestE = null, bestC = -Infinity, p = head;
      do { const c = cross(p.prev, p, p.next) - ((canConnect && !canConnect(p.prev.i, p.next.i)) ? 1e300 : 0); if (c > bestC) { bestC = c; bestE = p; } p = p.next; } while (p !== head);
      if (!bestE) break;
      tris.push(bestE.prev.i, bestE.i, bestE.next.i);
      bestE.prev.next = bestE.next; bestE.next.prev = bestE.prev;
      if (head === bestE) head = bestE.next;
      ear = bestE.next; stop = ear; remaining--;
      if (++guard > remaining + 5) break;
    }
  }
  if (remaining === 3) tris.push(head.i, head.next.i, head.next.next.i);
  return tris;
}

/* ---- advancing front by smallest angle (3D, for large non-planar loops) ---- */
function triangulateFront(V, poly, refN, canConnect) {
  const n = poly.length; const tris = [];
  const prev = new Int32Array(n), next = new Int32Array(n), alive = new Uint8Array(n).fill(1);
  for (let i = 0; i < n; i++) { prev[i] = (i + n - 1) % n; next[i] = (i + 1) % n; }
  const angleAt = (i) => {
    const p = poly[prev[i]] * 3, c = poly[i] * 3, q = poly[next[i]] * 3;
    const ax = V[p] - V[c], ay = V[p + 1] - V[c + 1], az = V[p + 2] - V[c + 2];
    const bx = V[q] - V[c], by = V[q + 1] - V[c + 1], bz = V[q + 2] - V[c + 2];
    const cx = by * az - bz * ay, cy = bz * ax - bx * az, cz = bx * ay - by * ax; // b x a
    const dot = ax * bx + ay * by + az * bz, cl = Math.hypot(cx, cy, cz);
    let ang = Math.atan2(cl, dot);
    if (cx * refN[0] + cy * refN[1] + cz * refN[2] < 0) ang = 2 * Math.PI - ang;
    return ang;
  };
  // simple binary heap with lazy invalidation
  const heap = []; const ver = new Int32Array(n);
  const push = (i, penalty) => { const item = { i, v: ver[i], a: angleAt(i) + (penalty || 0), pen: !!penalty }; heap.push(item); let k = heap.length - 1; while (k > 0) { const p = (k - 1) >> 1; if (heap[p].a <= heap[k].a) break; [heap[p], heap[k]] = [heap[k], heap[p]]; k = p; } };
  const pop = () => { const top = heap[0]; const last = heap.pop(); if (heap.length) { heap[0] = last; let k = 0; while (true) { let l = 2 * k + 1, r = l + 1, m = k; if (l < heap.length && heap[l].a < heap[m].a) m = l; if (r < heap.length && heap[r].a < heap[m].a) m = r; if (m === k) break; [heap[m], heap[k]] = [heap[k], heap[m]]; k = m; } } return top; };
  for (let i = 0; i < n; i++) push(i);
  let remaining = n;
  while (remaining > 3 && heap.length) {
    const it = pop(); if (!alive[it.i] || it.v !== ver[it.i]) continue;
    const i = it.i, p = prev[i], q = next[i];
    if (canConnect && !it.pen && !canConnect(poly[p], poly[q])) { push(i, 10); continue; }
    tris.push(poly[p], poly[i], poly[q]);
    alive[i] = 0; next[p] = q; prev[q] = p; remaining--;
    ver[p]++; ver[q]++; push(p); push(q);
  }
  if (remaining === 3) { let i = 0; while (!alive[i]) i++; tris.push(poly[prev[i]], poly[i], poly[next[i]]); }
  return tris;
}

function fillHoles(mesh, topo, opts, tol, out, stitchTol) {
  const { loops, loopSlots, broken } = boundaryLoops(mesh, topo);
  const V = mesh.V, F = mesh.F;
  // a new triangle edge must not coincide with an existing interior edge (that would create a non-manifold edge)
  const canConnect = (a, b) => topo.findEdge(a, b) < 0;
  const lineDeviation = (loop) => {
    // max distance of loop vertices from the line through its two most distant vertices
    let a = loop[0], far = 0, b = a;
    for (const v of loop) { const d = Math.hypot(V[v * 3] - V[a * 3], V[v * 3 + 1] - V[a * 3 + 1], V[v * 3 + 2] - V[a * 3 + 2]); if (d > far) { far = d; b = v; } }
    let c = b; far = 0;
    for (const v of loop) { const d = Math.hypot(V[v * 3] - V[b * 3], V[v * 3 + 1] - V[b * 3 + 1], V[v * 3 + 2] - V[b * 3 + 2]); if (d > far) { far = d; c = v; } }
    if (far === 0) return 0;
    const dx = (V[c * 3] - V[b * 3]) / far, dy = (V[c * 3 + 1] - V[b * 3 + 1]) / far, dz = (V[c * 3 + 2] - V[b * 3 + 2]) / far;
    let maxd = 0;
    for (const v of loop) { const px = V[v * 3] - V[b * 3], py = V[v * 3 + 1] - V[b * 3 + 1], pz = V[v * 3 + 2] - V[b * 3 + 2]; const t = px * dx + py * dy + pz * dz; const d = Math.hypot(px - t * dx, py - t * dy, pz - t * dz); if (d > maxd) maxd = d; }
    return maxd;
  };
  const maxEdges = opts.maxHoleEdges | 0;
  const geos = loops.map((l) => loopGeometry(V, l));
  const consumed = new Uint8Array(loops.length);
  const planarTol = (g) => Math.max(tol * 4, g.extent * 1e-4);
  let filled = 0, skipped = 0, islands = 0, collinear = 0;
  const addTris = (tris, loopIdx) => {
    // orientation check against first boundary slot of the loop
    const s0 = loopSlots[loopIdx][0], f0 = (s0 / 3) | 0, k0 = s0 % 3;
    const a = F[s0], b = F[f0 * 3 + (k0 === 2 ? 0 : k0 + 1)];
    let flipAll = false;
    for (let i = 0; i < tris.length; i += 3) {
      const t0 = tris[i], t1 = tris[i + 1], t2 = tris[i + 2];
      if ((t0 === a && t1 === b) || (t1 === a && t2 === b) || (t2 === a && t0 === b)) { flipAll = true; break; }
      if ((t0 === b && t1 === a) || (t1 === b && t2 === a) || (t2 === b && t0 === a)) { flipAll = false; break; }
    }
    for (let i = 0; i < tris.length; i += 3) {
      if (flipAll) mesh.addFace(tris[i], tris[i + 2], tris[i + 1], -1, FLAG_FILL); else mesh.addFace(tris[i], tris[i + 1], tris[i + 2], -1, FLAG_FILL);
    }
  };
  // sort loop indices by extent descending so outer loops are handled before islands
  const order = loops.map((_, i) => i).sort((p, q) => geos[q].extent - geos[p].extent);
  for (const li of order) {
    if (consumed[li]) continue;
    const loop = loops[li], g = geos[li], n = loop.length;
    if (maxEdges > 0 && n > maxEdges) { skipped++; consumed[li] = 1; continue; }
    consumed[li] = 1;
    if (lineDeviation(loop) < (stitchTol || tol)) collinear++;   // thin gap the stitcher could not close: filled with thin triangles
    const poly = loop.slice().reverse();
    if (n === 3) { addTris([poly[0], poly[1], poly[2]], li); filled++; continue; }
    const planar = !g.degenerateNormal && g.maxDev <= planarTol(g);
    // nested coplanar islands
    let holes = [];
    if (planar) {
      const { u, v } = planeBasis(g.n);
      const proj = (vid) => [ (V[vid * 3] - g.c[0]) * u[0] + (V[vid * 3 + 1] - g.c[1]) * u[1] + (V[vid * 3 + 2] - g.c[2]) * u[2], (V[vid * 3] - g.c[0]) * v[0] + (V[vid * 3 + 1] - g.c[1]) * v[1] + (V[vid * 3 + 2] - g.c[2]) * v[2] ];
      const ox = poly.map((id) => proj(id)[0]), oy = poly.map((id) => proj(id)[1]);
      const pip = (x, y) => { let inside = false; for (let i = 0, j = ox.length - 1; i < ox.length; j = i++) { if ((oy[i] > y) !== (oy[j] > y) && x < (ox[j] - ox[i]) * (y - oy[i]) / (oy[j] - oy[i]) + ox[i]) inside = !inside; } return inside; };
      for (const mi of order) {
        if (consumed[mi] || mi === li) continue;
        const gm = geos[mi]; if (gm.degenerateNormal || gm.maxDev > planarTol(gm)) continue;
        if (gm.min[0] < g.min[0] || gm.min[1] < g.min[1] || gm.min[2] < g.min[2] || gm.max[0] > g.max[0] || gm.max[1] > g.max[1] || gm.max[2] > g.max[2]) continue;
        if (Math.abs(gm.n[0] * g.n[0] + gm.n[1] * g.n[1] + gm.n[2] * g.n[2]) < 0.9999) continue;
        if (Math.abs((gm.c[0] - g.c[0]) * g.n[0] + (gm.c[1] - g.c[1]) * g.n[1] + (gm.c[2] - g.c[2]) * g.n[2]) > planarTol(g)) continue;
        // all vertices of candidate must lie inside outer polygon
        let allIn = true;
        for (const vid of loops[mi]) { const p = proj(vid); if (!pip(p[0], p[1])) { allIn = false; break; } }
        if (!allIn) continue;
        if (maxEdges > 0 && loops[mi].length > maxEdges) continue;
        holes.push(mi); consumed[mi] = 1;
      }
      if (holes.length || n > 150) {
        // 2D ear clipping with islands
        const ids = [], xs = [], ys = [];
        const outerIdx = [];
        let sa = 0; for (let i = 0; i < n; i++) sa += ox[i] * oy[(i + 1) % n] - ox[(i + 1) % n] * oy[i];
        const outerSeq = sa < 0 ? poly.slice().reverse() : poly;
        for (const id of outerSeq) { outerIdx.push(ids.length); ids.push(id); const p = proj(id); xs.push(p[0]); ys.push(p[1]); }
        const holeIdx = [];
        for (const mi of holes) {
          const hl = loops[mi]; const hx = hl.map((id) => proj(id)[0]), hy = hl.map((id) => proj(id)[1]);
          let ha = 0; for (let i = 0; i < hl.length; i++) ha += hx[i] * hy[(i + 1) % hl.length] - hx[(i + 1) % hl.length] * hy[i];
          const seq = ha > 0 ? hl.slice().reverse() : hl.slice();
          const idx = []; for (const id of seq) { idx.push(ids.length); ids.push(id); const p = proj(id); xs.push(p[0]); ys.push(p[1]); }
          holeIdx.push(idx);
        }
        const tri2 = earClip2D(xs, ys, outerIdx, holeIdx, (i, j) => canConnect(ids[i], ids[j]));
        if (tri2.length >= 3) {
          const tris = new Array(tri2.length); for (let i = 0; i < tri2.length; i++) tris[i] = ids[tri2[i]];
          addTris(tris, li); filled++; islands += holes.length; continue;
        }
        // fall through to simple fill of the outer loop only
        for (const mi of holes) consumed[mi] = 0; holes = [];
      }
    }
    if (n <= 150) {
      // per-edge normals of adjacent existing faces (polygon edge i = poly[i]->poly[i+1] corresponds to loop slot)
      const en = new Float64Array(n * 3); const tmp = [0, 0, 0];
      for (let i = 0; i < n; i++) {
        // poly[i] -> poly[i+1] is loop edge from loop[n-1-i-1]... compute via slot list: poly = reversed loop; polygon edge i connects loop[n-1-i] and loop[n-2-i]; that boundary half-edge starts at loop[n-2-i]
        const li2 = ((n - 2 - i) % n + n) % n; const s = loopSlots[li][li2];
        faceNormalInto(V, F, (s / 3) | 0, tmp); en[i * 3] = tmp[0]; en[i * 3 + 1] = tmp[1]; en[i * 3 + 2] = tmp[2];
      }
      const tris = triangulateDP(V, poly, en, canConnect);
      if (tris) { addTris(tris, li); filled++; continue; }
    }
    // large non-planar loop: advancing front, fan fallback
    let refN = g.degenerateNormal ? [0, 0, 1] : g.n;
    // reference normal should point like the filling faces; the filling faces oppose boundary half-edges, poly is reversed loop, so Newell of poly = -Newell(loop)
    refN = [-refN[0], -refN[1], -refN[2]];
    let tris = n > 150 ? triangulateFront(V, poly, refN, canConnect) : [];
    if (tris.length < 3) {
      const cen = mesh.addVertex(g.c[0], g.c[1], g.c[2]); tris = [];
      for (let i = 0; i < n; i++) tris.push(poly[i], poly[(i + 1) % n], cen);
    }
    addTris(tris, li); filled++;
  }
  if (out) { out.brokenLoops = broken; out.islands = islands; out.skipped = skipped; out.collinear = collinear; }
  return filled;
}

/* --------------------------------------------------------------- analysis */
function analyze(mesh, topo, ctx) {
  const V = mesh.V, F = mesh.F, nf = mesh.nf, dead = mesh.dead;
  const tol = ctx.tol;
  const res = {};
  // naked & non-manifold edges (as vertex pairs for the viewer)
  res.nakedEdges = topo.nakedEdges.length; res.nonManifoldEdges = topo.nmEdges.length;
  const nakedList = new Uint32Array(topo.nakedEdges.length * 2); for (let i = 0; i < topo.nakedEdges.length; i++) { const e = topo.nakedEdges[i]; nakedList[i * 2] = topo.eLo[e]; nakedList[i * 2 + 1] = topo.eHi[e]; }
  const nmList = new Uint32Array(topo.nmEdges.length * 2); for (let i = 0; i < topo.nmEdges.length; i++) { const e = topo.nmEdges[i]; nmList[i * 2] = topo.eLo[e]; nmList[i * 2 + 1] = topo.eHi[e]; }
  res.nakedEdgeList = nakedList; res.nonManifoldEdgeList = nmList;
  // holes
  const { loops, broken } = boundaryLoops(mesh, topo);
  let planar = 0, nonPlanar = 0; const holes = [];
  for (const l of loops) {
    const g = loopGeometry(V, l);
    const isPlanar = !g.degenerateNormal && g.maxDev <= Math.max(tol * 4, g.extent * 1e-4);
    if (isPlanar) planar++; else nonPlanar++;
    holes.push({ edges: l.length, planar: isPlanar, perimeter: g.perimeter, extent: g.extent });
  }
  res.planarHoles = planar; res.nonPlanarHoles = nonPlanar; res.holes = holes; res.brokenLoops = broken;
  // degenerate & duplicate
  // reported as degenerate: thinner than one float32 step of the model (its shape does not survive in the file);
  // the cleanup passes use the stricter ctx.tol
  const dg = classifyDegenerate(mesh, ctx.reportTol || tol);
  const degList = []; for (let i = 0; i < dg.needles.length; i += 3) degList.push(dg.needles[i]); for (let i = 0; i < dg.caps.length; i += 2) degList.push(dg.caps[i]);
  res.degenerateFaces = degList.length; res.degenerateFaceList = Uint32Array.from(degList);
  const dup = findDuplicates(mesh);
  res.duplicateFaces = dup.count; res.duplicateFaceList = Uint32Array.from(dup.remove);
  // components & orientation
  const comps = faceComponents(mesh, topo.opp);
  const { flip, conflicts } = orientationFlips(mesh, topo.opp);
  const co = componentOrientation(mesh, topo.opp, comps.comp, comps.count, flip, ctx.storedNormals || null, !!ctx.quick);
  const inv = []; let invCount = 0;
  for (let f = 0; f < nf; f++) { if (dead[f] || comps.comp[f] < 0) continue; if ((flip[f] ^ co.compFlip[comps.comp[f]]) & 1) { invCount++; if (inv.length < 2000000) inv.push(f); } }
  res.invertedNormals = invCount; res.invertedFaceList = Uint32Array.from(inv); res.orientationConflicts = conflicts;
  res.shells = comps.count; res.disjointShells = Math.max(0, comps.count - 1);
  // shell details
  const shellInfo = [];
  for (let c = 0; c < comps.count; c++) shellInfo.push({ faces: comps.sizes[c], closed: !!co.closed[c], volume: Math.abs(co.vol[c]) / 6, depth: co.depth[c] });
  shellInfo.sort((a, b) => b.faces - a.faces);
  res.shellInfo = shellInfo;
  // normal mismatches vs stored normals
  let mismatches = 0;
  if (ctx.storedNormals) {
    const n = [0, 0, 0]; const sn = ctx.storedNormals;
    for (let f = 0; f < nf; f++) {
      if (dead[f] || mesh.src[f] < 0) continue; const s = mesh.src[f] * 3;
      const sl = sn[s] * sn[s] + sn[s + 1] * sn[s + 1] + sn[s + 2] * sn[s + 2]; if (sl < 1e-12) continue;
      faceNormalInto(V, F, f, n);
      if (n[0] * sn[s] + n[1] * sn[s + 1] + n[2] * sn[s + 2] < -1e-6) mismatches++;
    }
  }
  res.normalMismatches = mismatches;
  // stats
  let area = 0, vol6 = 0; const nn = [0, 0, 0]; let alive = 0;
  for (let f = 0; f < nf; f++) { if (dead[f]) continue; alive++; area += faceNormalInto(V, F, f, nn); vol6 += det3(V, F[f * 3], F[f * 3 + 1], F[f * 3 + 2]); }
  let closedShells = 0, absVol = 0; for (let c = 0; c < comps.count; c++) if (co.closed[c]) { closedShells++; absVol += Math.abs(co.vol[c]) / 6; }
  const usedV = new Uint8Array(mesh.nv); let nvUsed = 0; for (let f = 0; f < nf; f++) { if (dead[f]) continue; for (let k = 0; k < 3; k++) usedV[F[f * 3 + k]] = 1; } for (let v = 0; v < mesh.nv; v++) if (usedV[v]) nvUsed++;
  const bb = bbox(V, mesh.nv);
  const watertight = res.nakedEdges === 0 && res.nonManifoldEdges === 0;
  let genus = null;
  if (watertight && res.degenerateFaces === 0) { const chi = nvUsed - topo.ne + alive; genus = comps.count - chi / 2; }
  res.stats = { vertices: nvUsed, triangles: alive, edges: topo.ne, bbox: bb, area, volume: absVol, signedVolume: vol6 / 6, watertight, manifold: res.nonManifoldEdges === 0 && conflicts === 0, closedShells, genus };
  if ((!ctx.quick || ctx.finalCheck) && ctx.selfIntersections !== false && alive <= (ctx.siMaxFaces || 3000000)) {
    const si = findSelfIntersections(mesh, 200000);
    res.selfIntersections = si.pairs; res.selfIntersectingFaces = si.faces; res.selfIntersectionsTruncated = !!si.truncated;
  } else { res.selfIntersections = null; res.selfIntersectingFaces = new Uint32Array(0); }
  res.clean = res.nakedEdges === 0 && res.nonManifoldEdges === 0 && res.invertedNormals === 0 && res.duplicateFaces === 0 && res.degenerateFaces === 0 && conflicts === 0;
  res.printable = alive > 0 && res.nakedEdges === 0 && res.nonManifoldEdges === 0 && res.invertedNormals === 0 && res.duplicateFaces === 0 && conflicts === 0;
  return res;
}

/* ------------------------------------------------------------------ repair */
const DEFAULTS = {
  tolerance: 1e-5,          // relative to bbox diagonal (gap closing of boundary vertices)
  fillHoles: true,
  maxHoleEdges: 0,          // 0 = unlimited
  removeZeroVolumeShells: true,
  removeSmallShells: false,
  smallShellFraction: 0.001, // of largest shell volume
  smallShellMaxFaces: 0,     // 0 = ignore face count criterion
  maxIterations: 12,
  cavities: true,           // an enclosed shell drawn inward stays a cavity; false = every shell faces outward
  mergeParts: true,         // exact union of overlapping parts into one solid (hidden geometry removed)
  mergeTimeLimit: 120,      // seconds for all merging in one repair (with filling hollows too); 0 = no limit
  mergeMaxPairs: 1500000,   // more crossing triangle pairs than this: the merge is skipped (memory)
  removeInternalParts: true, // parts sealed inside other parts, and voids trapped between merged parts, are removed
  checkSelfIntersections: true,
  selfIntersectionMaxFaces: 3000000,
  fillHollows: 0,           // > 0: fill hollows reachable only through openings narrower than this fraction of the model size
  solidify: false,          // rebuild the result as one voxel-classified solid (removes self-intersections, unions shells)
  solidifyResolution: 200,  // voxels along the longest axis
};

function repair(parsed, options, progress) {
  const opts = Object.assign({}, DEFAULTS, options || {});
  // filling hollows makes the model solid inside: enclosed voids are filled too, and everything is merged
  if (opts.fillHollows > 0) { opts.cavities = false; opts.mergeParts = true; opts.removeInternalParts = true; opts.solidInside = true; }
  const log = [];
  const t0 = now();
  const say = (s, cls) => log.push({ t: s, c: cls || '' });
  let lastStage = 'start', lastT = now();
  const prog = (stage, frac) => { const t = now(); if (opts.trace) opts.trace.push(`   ${lastStage}: ${(t - lastT).toFixed(0)} ms`); lastStage = stage; lastT = t; if (progress) progress(stage, frac); };
  const count = parsed.count;
  prog('Welding vertices', 0.02);
  let mesh = weldExact(parsed.tris, count);
  const bb0 = bbox(mesh.V, mesh.nv);
  const diag = bb0.diag || 1;
  // float32 coordinates carry ~7 significant digits: anything thinner than a few ulps of the model size is numerically zero
  let maxAbs = 0; for (let i = 0; i < mesh.nv * 3; i++) { const a = Math.abs(mesh.V[i]); if (a > maxAbs) maxAbs = a; }
  const degTol = Math.max(4e-7 * Math.max(maxAbs, diag), 1e-12);
  const tol = Math.max(opts.tolerance * diag, 0);
  const ctx = { tol: degTol, reportTol: Math.max(Math.pow(2, Math.ceil(Math.log2(maxAbs || 1)) - 23), 1e-12), storedNormals: parsed.normals || null, diag, selfIntersections: opts.checkSelfIntersections, siMaxFaces: opts.selfIntersectionMaxFaces };
  prog('Analyzing', 0.08);
  let topo = buildTopology(mesh);
  const before = analyze(mesh, topo, ctx);
  const snapBefore = mesh.snapshot();
  const rawRefs = count * 3;
  say(`Welded ${fmtInt(rawRefs)} vertex references into ${fmtInt(mesh.nv)} unique vertices`);
  const actions = [];
  const rebuild = () => { mesh.compact(); topo = buildTopology(mesh); };
  let iter = 0, lastScore = Infinity, lastSig = '';
  let cur = before;
  const signature = () => Object.values(totals).join('|') + '|' + mesh.alive() + '|' + mesh.nv;
  const score = (a) => a.nakedEdges + 2 * a.nonManifoldEdges + a.duplicateFaces + a.orientationConflicts + (a.degenerateFaces ? 1 : 0);
  const totals = { separated: 0, welded: 0, needles: 0, caps: 0, collinearLoops: 0, folds: 0, sliverFlips: 0, sliverCollapses: 0, duplicates: 0, cancelled: 0, fins: 0, splitVerts: 0, flipped: 0, tjunctions: 0, holes: 0, islands: 0, skippedHoles: 0, brokenLoops: 0, zeroShells: 0, smallShells: 0, removedShellFaces: 0, cavities: 0, internalParts: 0 };
  while (iter < opts.maxIterations) {
    iter++;
    if (cur.clean || (cur.printable && iter > 1)) break;
    // keep going while a pass still changes something; stop when an iteration changed nothing
    const sig = signature(); if (iter > 1 && sig === lastSig) break; lastSig = sig;
    const sc = score(cur); if (iter > 4 && sc > lastScore) break; lastScore = Math.min(lastScore, sc);
    const base = 0.1 + 0.7 * ((iter - 1) / opts.maxIterations);
    const step = 0.7 / opts.maxIterations;
    // 1. gap closing on boundary vertices
    if (tol > 0 && cur.nakedEdges > 0) {
      prog('Closing gaps', base + step * 0.05);
      const isB = new Uint8Array(mesh.nv);
      for (const e of topo.nakedEdges) { isB[topo.eLo[e]] = 1; isB[topo.eHi[e]] = 1; }
      for (const e of topo.nmEdges) { isB[topo.eLo[e]] = 1; isB[topo.eHi[e]] = 1; }
      const bv = []; for (let v = 0; v < mesh.nv; v++) if (isB[v]) bv.push(v);
      const merged = weldTolerance(mesh, Uint32Array.from(bv), tol);
      if (merged) { totals.welded += merged; say(`Closed ${fmtInt(merged)} micro-gaps (merged boundary vertices within ${fmtTol(tol)})`); rebuild(); }
    }
    // 2. degenerate faces
    prog('Removing degenerate faces', base + step * 0.15);
    const weldBoundary = () => {
      if (!(tol > 0) || !topo.nakedEdges.length) return 0;
      const isB = new Uint8Array(mesh.nv);
      for (const e of topo.nakedEdges) { isB[topo.eLo[e]] = 1; isB[topo.eHi[e]] = 1; }
      const bv = []; for (let v = 0; v < mesh.nv; v++) if (isB[v]) bv.push(v);
      const merged = weldTolerance(mesh, Uint32Array.from(bv), tol);
      if (merged) { totals.welded += merged; rebuild(); }
      return merged;
    };
    const cleanDegenerate = () => {
      let changed = false, prevCount = Infinity;
      for (let pass = 0; pass < 5; pass++) {
        const dg = classifyDegenerate(mesh, degTol);
        const capsNow = [];
        if (iter === 1) for (let i = 0; i < dg.caps.length; i += 2) if (!(mesh.flags[dg.caps[i]] & FLAG_FILL)) capsNow.push(dg.caps[i], dg.caps[i + 1]);
        const count = dg.needles.length / 3 + capsNow.length / 2;
        if (!count || count >= prevCount) break;
        prevCount = count;
        if (dg.needles.length) { collapseNeedles(mesh, dg.needles); totals.needles += dg.needles.length / 3; }
        const nCaps = capsNow.length ? removeCaps(mesh, capsNow) : 0; totals.caps += nCaps;
        rebuild(); changed = true;
        if (nCaps) {
          // removed slivers expose collinear gaps: weld coincident ends and stitch the T-junctions right away
          weldBoundary();
          const n = fixTJunctions(mesh, topo, Math.max(tol, degTol * 4), Math.max(tol, degTol));
          if (n) { totals.tjunctions += n; rebuild(); }
        }
      }
      return changed;
    };
    cleanDegenerate();
    // 3. duplicate faces
    prog('Removing duplicate faces', base + step * 0.3);
    {
      const dup = findDuplicates(mesh, iter === 1, topo);
      if (dup.remove.length) { for (const f of dup.remove) mesh.killFace(f); totals.duplicates += dup.count; totals.cancelled += dup.cancelled; rebuild(); }
    }
    // 4. non-manifold edges
    if (topo.nmEdges.length) {
      prog('Resolving non-manifold edges', base + step * 0.4);
      const comps = faceComponents(mesh, topo.opp);
      const r = fixNonManifold(mesh, topo, comps.comp, iter);
      totals.fins += r.removed; totals.splitVerts += r.split;
      rebuild();
    }
    // 5. winding consistency
    prog('Fixing winding', base + step * 0.5);
    {
      const { flip, conflicts, conflictSlots } = orientationFlips(mesh, topo.opp);
      const n = applyFlips(mesh, flip, null, null);
      if (n) { totals.flipped += n; rebuild(); }
      if (conflicts) {
        // a face that cannot agree with its neighbours sits on a fold; remove the face on the far side of each conflicting edge
        let cut = 0;
        for (const s of conflictSlots) {
          const o = topo.opp[s]; if (o < 0) continue;
          const g = (s / 3) | 0, h = (o / 3) | 0;
          let victim = h;
          if ((mesh.flags[h] & FLAG_FILL) && !(mesh.flags[g] & FLAG_FILL)) victim = g;
          if (!mesh.dead[victim]) { mesh.killFace(victim); cut++; }
        }
        if (cut) { totals.folds += cut; rebuild(); }
      }
    }
    // 6. T-junctions
    if (topo.nakedEdges.length) {
      prog('Stitching T-junctions', base + step * 0.6);
      const n = fixTJunctions(mesh, topo, Math.max(tol, degTol * 4), Math.max(tol, degTol));
      if (n) { totals.tjunctions += n; rebuild(); }
    }
    // 7. holes
    if (opts.fillHoles && topo.nakedEdges.length) {
      prog('Filling holes', base + step * 0.7);
      const info = {};
      const n = fillHoles(mesh, topo, opts, degTol, info, Math.max(tol, degTol * 4));
      totals.holes += n; totals.islands += info.islands || 0; totals.skippedHoles += info.skipped || 0; totals.brokenLoops = info.brokenLoops || 0; totals.collinearLoops = info.collinear || 0;
      if (n) rebuild();
      // fills may introduce degenerate/duplicate faces: clean again (caps are closed by stitching in the next iteration)
      cleanDegenerate();
      const dup = findDuplicates(mesh, false, topo);
      if (dup.remove.length) { for (const f of dup.remove) mesh.killFace(f); totals.duplicates += dup.count; rebuild(); }
    }
    // 7c. thin slivers left by stitching and filling
    {
      const r = removeSlivers(mesh, degTol, diag, 12);
      if (r.flips || r.collapses) { totals.sliverFlips += r.flips; totals.sliverCollapses += r.collapses; rebuild(); const dup = findDuplicates(mesh, false, topo); if (dup.remove.length) { for (const f of dup.remove) mesh.killFace(f); totals.duplicates += dup.count; rebuild(); } }
    }
    prog('Verifying', base + step * 0.9);
    cur = analyze(mesh, topo, Object.assign({ quick: true }, ctx));
    if (opts.trace) opts.trace.push(`iter ${iter}: naked=${cur.nakedEdges} nm=${cur.nonManifoldEdges} holes=${cur.planarHoles + cur.nonPlanarHoles} inv=${cur.invertedNormals} dup=${cur.duplicateFaces} deg=${cur.degenerateFaces} shells=${cur.shells} conflicts=${cur.orientationConflicts} T=${mesh.alive()} | needles=${totals.needles} caps=${totals.caps} dup=${totals.duplicates}/${totals.cancelled} fins=${totals.fins} split=${totals.splitVerts} tj=${totals.tjunctions} holes=${totals.holes} flipped=${totals.flipped}`);
  }
  // 9. shell cleanup
  prog('Cleaning shells', 0.9);
  {
    const comps = faceComponents(mesh, topo.opp);
    const flip0 = new Uint8Array(mesh.nf);
    const co = componentOrientation(mesh, topo.opp, comps.comp, comps.count, flip0, null);
    let maxVol = 0; for (let c = 0; c < comps.count; c++) if (co.closed[c]) maxVol = Math.max(maxVol, Math.abs(co.vol[c]) / 6);
    let biggest = -1; for (let c = 0; c < comps.count; c++) if (biggest < 0 || co.area[c] > co.area[biggest]) biggest = c;
    const kill = new Uint8Array(comps.count); let zero = 0, small = 0;
    for (let c = 0; c < comps.count; c++) {
      if (c === biggest) continue;
      const vol = Math.abs(co.vol[c]) / 6;
      // a double-sided sheet has (almost) no volume for its surface area; a real thin part still has some
      const zeroVol = vol < 1e-4 * Math.pow(co.area[c], 1.5);
      if (opts.removeZeroVolumeShells && co.closed[c] && zeroVol && comps.count > 1) { kill[c] = 1; zero++; continue; }
      if (opts.removeSmallShells && comps.count > 1) {
        const byVol = co.closed[c] && maxVol > 0 && vol < opts.smallShellFraction * maxVol;
        const byFaces = opts.smallShellMaxFaces > 0 && comps.sizes[c] < opts.smallShellMaxFaces;
        if ((byVol || byFaces) && vol < maxVol) { kill[c] = 1; small++; }
      }
    }
    if (zero + small) {
      let rf = 0;
      for (let f = 0; f < mesh.nf; f++) if (!mesh.dead[f] && kill[comps.comp[f]]) { mesh.killFace(f); rf++; }
      totals.zeroShells = zero; totals.smallShells = small; totals.removedShellFaces = rf; rebuild();
    }
  }
  // 8. global orientation with cavities
  prog('Orienting shells', 0.84);
  {
    const comps = faceComponents(mesh, topo.opp);
    const { flip } = orientationFlips(mesh, topo.opp);
    const co = componentOrientation(mesh, topo.opp, comps.comp, comps.count, flip, ctx.storedNormals, !opts.cavities);
    if (opts.trace) { const fd = new Int32Array(mesh.nf), ff = new Int8Array(mesh.nf), fv = new Float64Array(mesh.nf); for (let f = 0; f < mesh.nf; f++) { const c = comps.comp[f]; if (c >= 0) { fd[f] = co.depth[c]; ff[f] = co.compFlip[c] * 2 + flip[f]; fv[f] = co.vol[c] / 6; } } api._orientFaceDepth = fd; api._orientFaceFlip = ff; api._orientFaceVol = fv; api._orientNf = mesh.nf; }
    const n = applyFlips(mesh, flip, co.compFlip, comps.comp);
    if (n) { totals.flipped += n; rebuild(); }
    for (let c = 0; c < comps.count; c++) if (co.closed[c] && (co.depth[c] & 1) && !co.drawnOutward[c] && opts.cavities) totals.cavities++;
  }
  // 10. parts sealed inside other parts print as nothing (or as a void in even-odd slicers): remove them
  if (opts.removeInternalParts && !opts.mergeParts) {
    const h = hiddenShells(mesh, topo, null);
    if (h.parts) { for (let f = 0; f < mesh.nf; f++) if (!mesh.dead[f] && h.comps.comp[f] >= 0 && h.remove[h.comps.comp[f]]) mesh.killFace(f); totals.internalParts += h.parts; rebuild(); }
  }
  mesh.removeUnusedVertices();
  rebuild();
  // 11a. fill interior hollows (opt-in): space the outside reaches only through openings narrower than the given width
  //      becomes solid. The filling goes in as one more part and a single exact union absorbs it together with every
  //      overlapping part; whatever ends up sealed inside is removed with the voids. Where the filling happens to
  //      slice through faces of the model that coincide, the union can come out unclean: the lattice is then turned
  //      differently and the fill tried again.
  let hollowInfo = null, fillMerge = null, mergeSkipped = null;
  const startMergeClock = () => { if (!opts._mergeDeadline) opts._mergeDeadline = opts.mergeTimeLimit > 0 ? now() + opts.mergeTimeLimit * 1000 : Infinity; };
  const outOfTime = () => opts._mergeDeadline && now() > opts._mergeDeadline;
  if (opts.fillHollows > 0 && mesh.alive() > 0) {
    startMergeClock();
    prog('Filling interior hollows', 0.845);
    const bbm = bbox(mesh.V, mesh.nv), maxDim = Math.max(bbm.size[0], bbm.size[1], bbm.size[2]) || 1;
    const radius = opts.fillHollows * bbm.diag / 2;
    // at most about 16 million voxels (some 430 MB of working memory, fine for a browser tab)
    const vb = (bbm.size[0] + 4 * radius) * (bbm.size[1] + 4 * radius) * (bbm.size[2] + 4 * radius) * 1.3;
    const voxel = Math.max(maxDim / 500, radius / 3, Math.cbrt(vb / 16e6));
    let alive = 0; for (let f = 0; f < mesh.nf; f++) if (!mesh.dead[f]) alive++;
    let best = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt && outOfTime()) break;
      const fillPart = hollowFill(mesh, radius, voxel, attempt);
      if (!fillPart) break;
      const soup = new Float32Array((alive + fillPart.count) * 9); let o = 0;
      for (let f = 0; f < mesh.nf; f++) {
        if (mesh.dead[f]) continue;
        for (let c = 0; c < 3; c++) { const v = mesh.F[f * 3 + c] * 3; soup[o * 9 + c * 3] = mesh.V[v]; soup[o * 9 + c * 3 + 1] = mesh.V[v + 1]; soup[o * 9 + c * 3 + 2] = mesh.V[v + 2]; }
        o++;
      }
      soup.set(fillPart.soup, alive * 9);
      const fw = weldExact(fillPart.soup.slice(), fillPart.count), fillShells = faceComponents(fw, buildTopology(fw).opp).count;
      const inner = repair({ tris: soup, normals: null, count: alive + fillPart.count, format: 'filled', header: '' }, Object.assign({}, opts, { fillHollows: 0, solidInside: true, solidify: false, trace: null, checkSelfIntersections: true }), null);
      if (inner.mergeSkipped) { mergeSkipped = inner.mergeSkipped; break; }
      const a = inner.after, clean = a.printable && a.selfIntersections === 0 && !a.degenerateFaces && !!inner.merge;
      if (opts.trace) opts.trace.push(`fill attempt ${attempt + 1}: ${clean ? 'clean' : 'not clean'} (shells ${a.shells}, crossings ${a.selfIntersections}, degenerate ${a.degenerateFaces}, merged ${!!inner.merge})`);
      const score = (a.printable ? 0 : 1e9) + (inner.merge ? 0 : 1e8) + (a.selfIntersections || 0) * 1000 + a.degenerateFaces * 10 + a.shells;
      if (!best || score < best.score) best = { inner, fillPart, fillShells, score, clean };
      if (clean) break;
    }
    if (best && best.inner.merge) {
      const snap = best.inner.repaired;
      mesh = new Mesh(Math.max(4, snap.nv), Math.max(4, snap.nf));
      mesh.V = Float64Array.from(snap.V); mesh.nv = snap.nv; mesh.F = Uint32Array.from(snap.F); mesh.nf = snap.nf;
      mesh.src = new Int32Array(Math.max(1, snap.nf)).fill(-1); mesh.flags = new Uint8Array(Math.max(1, snap.nf)); mesh.dead = new Uint8Array(Math.max(1, snap.nf)); mesh.ndead = 0;
      rebuild();
      fillMerge = best.inner;
      hollowInfo = { hollows: best.fillPart.hollows, volume: best.fillPart.volume, width: 2 * radius, parts: best.fillShells };
      if (!best.clean) say('The filled model still has crossing triangles in a few spots (the filling met faces of the model that coincide)', 'warn');
    } else if (mergeSkipped) say(`Could not fill the interior hollows: merging the filling with the model ${mergeSkipped.why}`, 'warn');
    else if (best) say('Could not fill the interior hollows cleanly; the model is repaired without filling', 'warn');
  }
  // 11. merge overlapping parts into one solid (exact union). Output coordinates are rounded to float32, which can
  //     leave a few new micro-overlaps in near-degenerate spots; a second exact pass resolves those.
  let mergeInfo = null;
  if (opts.mergeParts && mesh.alive() > 0 && !fillMerge) {
    prog('Merging overlapping parts', 0.85);
    startMergeClock();
    const comps0 = faceComponents(mesh, topo.opp);
    const co0 = componentOrientation(mesh, topo.opp, comps0.comp, comps0.count, new Uint8Array(mesh.nf), null, true);
    // the union lies inside the outer shells, and holds at least the biggest part less every cavity
    let sumVol = 0, maxVol = 0, cavVol = 0; for (let c = 0; c < comps0.count; c++) { const v = co0.vol[c] / 6; if (v > 0) sumVol += v; else cavVol -= v; if (v > maxVol) maxVol = v; }
    const cavityPart = new Uint8Array(comps0.count); for (let c = 0; c < comps0.count; c++) cavityPart[c] = co0.vol[c] < 0 ? 1 : 0;
    const mesh0 = { V: Float64Array.from(mesh.V.subarray(0, mesh.nv * 3)), F: Uint32Array.from(mesh.F.subarray(0, mesh.nf * 3)), nf: mesh.nf, nv: mesh.nv, dead: new Uint8Array(mesh.nf), comp: comps0.comp };
    let cur = mesh; cur.src = Int32Array.from(comps0.comp.subarray(0, mesh.nf)); // src now holds the input part of every face
    let skipped = null, minVol = maxVol, accepted = null, firstStats = null, passes = 0, lastLog = null, failNote = '', microCollapsed = 0, best = null;
    for (let pass = 0; pass < (opts.mergePasses || 3); pass++) {
      // a later pass only polishes: it is not started once the time is up (the best pass so far is kept)
      if (outOfTime()) { if (!pass) skipped = budgetNote({ mergeBudget: 'time', phase: 'start', stats: null }, opts.mergeTimeLimit); break; }
      cur.compact();
      const topoC = buildTopology(cur), cc = faceComponents(cur, topoC.opp);
      let mr;
      try { mr = mergeShells(cur, cc.comp, opts); }
      catch (e) {
        if (!e || !e.mergeBudget) throw e;
        if (!pass) skipped = budgetNote(e, opts.mergeTimeLimit);
        if (opts.trace) opts.trace.push(`merge pass ${pass + 1} stopped: ${e.mergeBudget} budget in ${e.phase}, ${e.stats ? e.stats.intersectingPairs : 0} pairs, ${JSON.stringify(e.stats && e.stats.ms)}`);
        break;
      }
      if (!mr.changed || !mr.mesh.nf) break;
      if (!firstStats) {
        firstStats = mr.stats;
        // a part that crosses itself has a signed volume above its own solid (the overlap counts twice): only parts
        // that do not bound the union from below
        const selfPart = new Set(mr.stats.selfCrossingFaces.map((f) => cur.src[f]));
        minVol = 0; for (let c = 0; c < comps0.count; c++) if (!selfPart.has(c) && co0.vol[c] / 6 > minVol) minVol = co0.vol[c] / 6;
      }
      const R = mr.mesh, partOut = new Int32Array(R.nf);
      for (let f = 0; f < R.nf; f++) partOut[f] = cur.src[mr.parentOf[f]];
      const soup = new Float32Array(R.nf * 9);
      for (let f = 0; f < R.nf; f++) for (let c = 0; c < 3; c++) { const v = R.F[f * 3 + c] * 3; soup[f * 9 + c * 3] = R.V[v]; soup[f * 9 + c * 3 + 1] = R.V[v + 1]; soup[f * 9 + c * 3 + 2] = R.V[v + 2]; }
      // voids between the merged parts keep their inward orientation here (they are judged right after)
      const inner = repair({ tris: soup, normals: null, count: R.nf, format: 'merged', header: '' }, Object.assign({}, opts, { fillHollows: 0, cavities: true, mergeParts: false, removeInternalParts: false, solidify: false, trace: null, checkSelfIntersections: false }), null);
      const snap = inner.repaired;
      const M = new Mesh(Math.max(4, snap.nv), Math.max(4, snap.nf));
      M.V = Float64Array.from(snap.V); M.nv = snap.nv; M.F = Uint32Array.from(snap.F); M.nf = snap.nf;
      M.src = new Int32Array(Math.max(1, snap.nf)); for (let f = 0; f < snap.nf; f++) M.src[f] = snap.src[f] >= 0 && snap.src[f] < partOut.length ? partOut[snap.src[f]] : -1;
      M.flags = new Uint8Array(Math.max(1, snap.nf)); M.dead = new Uint8Array(Math.max(1, snap.nf)); M.ndead = 0;
      // sanity: the union can be no bigger than all parts together and no smaller than the biggest part
      const uv = inner.after.stats.signedVolume;
      const volOk = uv <= sumVol * (1 + 1e-6) + 1e-9 && uv >= (minVol - cavVol) * (1 - 1e-3) - 1e-9;
      if (!inner.after.printable || !volOk) { failNote = inner.after.printable ? `volume check failed (${uv.toPrecision(6)} vs parts ${sumVol.toPrecision(6)}, biggest ${minVol.toPrecision(6)}, cavities ${cavVol.toPrecision(4)})` : 'merged surface not watertight'; if (opts.trace) opts.trace.push(`merge pass ${pass + 1} rejected: ${failNote} (naked ${inner.after.nakedEdges}, nm ${inner.after.nonManifoldEdges}, inverted ${inner.after.invertedNormals}, dup ${inner.after.duplicateFaces}, conflicts ${inner.after.orientationConflicts})`); break; }
      // and the merged solid must agree with the original about what is solid next to every part's surface
      const agree = unionAgrees(mesh0, M, diag);
      if (!agree.ok) { failNote = `merged solid disagrees with the parts at ${agree.bad} of ${agree.total} test points`; if (opts.trace) opts.trace.push(`merge pass ${pass + 1} rejected: ${failNote}`); break; }
      accepted = M; passes++; lastLog = inner.log;
      // microscopic edges the boolean leaves at near-degenerate spots turn into crossings once rounded to float32
      const micro = collapseMicroEdges(M, 1e-5 * diag);
      if (micro) { microCollapsed += micro; M.removeUnusedVertices(); }
      const left = findSelfIntersections(M, 1).pairs;
      if (opts.trace) opts.trace.push(`merge pass ${pass + 1}: ${mr.stats.intersectingPairs} cuts, ${left} crossings left, ${M.nf} faces`);
      if (!best || left < best.left) best = { M, left, log: inner.log };
      if (!left) break;
      cur = M;
    }
    if (best) { accepted = best.M; lastLog = best.log; }   // a later pass can round into more crossings than it fixed
    if (accepted) {
      const M = accepted;
      let topoM = buildTopology(M);
      const shellOf = (f) => M.src[f];
      let voids = 0, parts = 0;
      if (opts.removeInternalParts) {
        for (let round = 0; round < 3; round++) {
          const h = hiddenShells(M, topoM, shellOf, opts.solidInside ? () => false : (part) => cavityPart[part] === 1);
          if (!h.parts && !h.voids) break;
          for (let f = 0; f < M.nf; f++) if (!M.dead[f] && h.comps.comp[f] >= 0 && h.remove[h.comps.comp[f]]) M.killFace(f);
          voids += h.voids; parts += h.parts; M.compact(); topoM = buildTopology(M);
        }
        M.removeUnusedVertices();
      }
      M.src.fill(-1);
      mesh = M; rebuild();
      mergeInfo = { parts: comps0.count, stats: firstStats, passes, microCollapsed, voids, internal: parts, volumeBefore: sumVol - cavVol, volumeAfter: signedVolumeOf(mesh), innerLog: lastLog };
    } else if (skipped) {
      mesh.src.fill(-1); mergeSkipped = skipped;
      say(`Skipped merging the overlapping parts: the merge ${skipped.why}. They are kept as separate shells (most slicers print overlapping shells fine); "Rebuild as solid" makes one solid instead`, 'warn');
    } else if (failNote) {
      mesh.src.fill(-1);
      say(`Could not merge the overlapping parts cleanly (${failNote}); they are kept as separate shells`, 'warn');
    } else mesh.src.fill(-1);
    // parts sealed inside other parts still print as nothing when the parts stay separate
    if (!accepted && opts.removeInternalParts) {
      const h = hiddenShells(mesh, topo, null);
      if (h.parts) { for (let f = 0; f < mesh.nf; f++) if (!mesh.dead[f] && h.comps.comp[f] >= 0 && h.remove[h.comps.comp[f]]) mesh.killFace(f); totals.internalParts += h.parts; mesh.removeUnusedVertices(); rebuild(); }
    }
  }
  let solidInfo = null;
  if (opts.solidify && mesh.alive() > 0) {
    prog('Rebuilding as solid', 0.86);
    const sol = solidify(mesh, opts.solidifyResolution, (stage, frac) => prog(stage, 0.86 + frac * 0.08));
    if (sol.mesh.nf > 0) {
      const soup = new Float32Array(sol.mesh.nf * 9);
      for (let f = 0; f < sol.mesh.nf; f++) for (let c = 0; c < 3; c++) { const v = sol.mesh.F[f * 3 + c] * 3; soup[f * 9 + c * 3] = sol.mesh.V[v]; soup[f * 9 + c * 3 + 1] = sol.mesh.V[v + 1]; soup[f * 9 + c * 3 + 2] = sol.mesh.V[v + 2]; }
      const inner = repair({ tris: soup, normals: null, count: sol.mesh.nf, format: 'solid', header: '' }, Object.assign({}, opts, { fillHollows: 0, solidify: false, trace: null, checkSelfIntersections: false, _mergeDeadline: 0 }), null);
      const snap = inner.repaired;
      mesh = new Mesh(Math.max(4, snap.nv), Math.max(4, snap.nf));
      mesh.V = Float64Array.from(snap.V); mesh.nv = snap.nv; mesh.F = Uint32Array.from(snap.F); mesh.nf = snap.nf;
      mesh.src = new Int32Array(Math.max(1, snap.nf)).fill(-1); mesh.flags = new Uint8Array(Math.max(1, snap.nf)); mesh.dead = new Uint8Array(Math.max(1, snap.nf)); mesh.ndead = 0;
      rebuild();
      solidInfo = { resolution: sol.resolution, voxel: sol.voxel, triangles: snap.nf, innerLog: inner.log };
    }
  }
  // 12. an STL file only stores positions: vertices the repair kept apart (solids touching along an edge or at a
  //     point) must also be apart after rounding to float32, or a reader would weld them back together
  if (mesh.alive() > 0 && (mergeInfo || solidInfo || hollowInfo) && opts.finalSliverPass !== false) {
    // the merged or rebuilt surface gets the same final sliver pass as the main loop
    const r = removeSlivers(mesh, degTol, diag, 12);
    if (r.flips || r.collapses) { totals.sliverFlips += r.flips; totals.sliverCollapses += r.collapses; mesh.removeUnusedVertices(); rebuild(); }
  }
  if (mesh.alive() > 0 && opts.separateCoincident !== false) { const moved = separateCoincidentVertices(mesh, maxAbs, diag); if (moved) { totals.separated = moved; rebuild(); } }
  // 13. a merged or rebuilt solid must not cross itself; crossings that rounding to float32 leaves in thin, nearly
  //     coincident spots are rebuilt locally
  let untangled = null;
  if (mesh.alive() > 0 && (mergeInfo || solidInfo || hollowInfo) && opts.untangle !== false) {
    const un = untangleCrossings(mesh, opts, diag);
    if (un) { mesh = un.mesh; rebuild(); untangled = un; }
  }
  // 14. crumbs the later passes can leave behind: closed shells with next to no volume for their area, or dust far
  //     too small to print (its volume is so close to zero that rounding to float32 can even turn it inside out)
  if (mesh.alive() > 0 && opts.removeZeroVolumeShells) {
    const comps = faceComponents(mesh, topo.opp);
    if (comps.count > 1) {
      const co = componentOrientation(mesh, topo.opp, comps.comp, comps.count, new Uint8Array(mesh.nf), null, true);
      let biggest = 0, maxVol = 0; for (let c = 0; c < comps.count; c++) { if (co.area[c] > co.area[biggest]) biggest = c; if (co.closed[c]) maxVol = Math.max(maxVol, Math.abs(co.vol[c]) / 6); }
      const kill = new Uint8Array(comps.count); let zero = 0;
      for (let c = 0; c < comps.count; c++) {
        if (c === biggest || !co.closed[c]) continue;
        const v = Math.abs(co.vol[c]) / 6;
        if (v < 1e-4 * Math.pow(co.area[c], 1.5) || v < 1e-8 * maxVol) { kill[c] = 1; zero++; }
      }
      if (zero) {
        for (let f = 0; f < mesh.nf; f++) if (!mesh.dead[f] && comps.comp[f] >= 0 && kill[comps.comp[f]]) { mesh.killFace(f); totals.removedShellFaces++; }
        totals.zeroShells += zero; mesh.removeUnusedVertices(); rebuild();
      }
    }
  }
  // 15. the final check judges every closed shell as it is written, by its nesting: make the orientation agree (a shell
  //     an earlier pass kept as a cavity can end up outside every other shell once parts are merged or removed)
  if (mesh.alive() > 0) {
    const comps = faceComponents(mesh, topo.opp), flip0 = new Uint8Array(mesh.nf);
    const co = componentOrientation({ nf: mesh.nf, F: mesh.F, V: mesh.V, dead: mesh.dead, src: mesh.src, flags: null }, topo.opp, comps.comp, comps.count, flip0, null, !opts.cavities);
    const n = applyFlips(mesh, flip0, co.compFlip, comps.comp);
    if (n) { totals.flipped += n; rebuild(); }
  }
  prog('Final check', 0.95);
  // the verification runs on exactly what the file will contain: float32 positions, welded by value
  let after;
  {
    const nf = mesh.nf, soup = new Float32Array(nf * 9);
    for (let f = 0; f < nf; f++) for (let c = 0; c < 3; c++) { const v = mesh.F[f * 3 + c] * 3; soup[f * 9 + c * 3] = mesh.V[v]; soup[f * 9 + c * 3 + 1] = mesh.V[v + 1]; soup[f * 9 + c * 3 + 2] = mesh.V[v + 2]; }
    const fileMesh = weldExact(soup, nf);
    after = analyze(fileMesh, buildTopology(fileMesh), Object.assign({ quick: !opts.cavities }, ctx, { storedNormals: null, finalCheck: true }));
  }
  const snapAfter = mesh.snapshot();
  // narrative log
  if (totals.needles) say(`Collapsed ${fmtInt(totals.needles)} needle-thin degenerate face${totals.needles === 1 ? '' : 's'}`);
  if (totals.caps) say(`Removed ${fmtInt(totals.caps)} zero-height (collinear) face${totals.caps === 1 ? '' : 's'} and stitched the gaps`);
  if (totals.duplicates) say(`Removed ${fmtInt(totals.duplicates)} duplicate face${totals.duplicates === 1 ? '' : 's'}${totals.cancelled ? ` (${fmtInt(totals.cancelled)} cancelled as opposite-facing pairs)` : ''}`);
  if (totals.fins) say(`Removed ${fmtInt(totals.fins)} dangling fin / internal wall face${totals.fins === 1 ? '' : 's'} at non-manifold edges`);
  if (totals.splitVerts) say(`Split ${fmtInt(totals.splitVerts)} non-manifold vert${totals.splitVerts === 1 ? 'ex' : 'ices'} into separate shells`);
  if (totals.tjunctions) say(`Stitched ${fmtInt(totals.tjunctions)} T-junction${totals.tjunctions === 1 ? '' : 's'}`);
  if (totals.holes) say(`Filled ${fmtInt(totals.holes)} hole${totals.holes === 1 ? '' : 's'}${totals.islands ? ` (${totals.islands} with islands kept open)` : ''}`);
  if (totals.skippedHoles) say(`Left ${fmtInt(totals.skippedHoles)} hole${totals.skippedHoles === 1 ? '' : 's'} open (larger than the hole size limit)`, 'warn');
  if (totals.brokenLoops) say(`${fmtInt(totals.brokenLoops)} boundary loop${totals.brokenLoops === 1 ? '' : 's'} could not be closed`, 'warn');
  if (totals.sliverFlips || totals.sliverCollapses) say(`Reshaped ${fmtInt(totals.sliverFlips + totals.sliverCollapses)} hairline sliver${totals.sliverFlips + totals.sliverCollapses === 1 ? '' : 's'} (${fmtInt(totals.sliverFlips)} edge flips, ${fmtInt(totals.sliverCollapses)} collapses)`);
  if (totals.flipped) say(`Flipped ${fmtInt(totals.flipped)} inverted face${totals.flipped === 1 ? '' : 's'}`);
  if (totals.folds) say(`Cut ${fmtInt(totals.folds)} face${totals.folds === 1 ? '' : 's'} at non-orientable folds and refilled`);
  if (after.degenerateFaces && after.stats.watertight) say(`${fmtInt(after.degenerateFaces)} hairline sliver face${after.degenerateFaces === 1 ? '' : 's'} left in place (thinner than float precision, topology is intact)`, 'warn');
  if (totals.zeroShells) say(`Removed ${totals.zeroShells} zero-volume shell${totals.zeroShells === 1 ? '' : 's'}`);
  if (totals.separated) say(`Moved ${fmtInt(totals.separated)} vert${totals.separated === 1 ? 'ex' : 'ices'} where solids touch along an edge or a point by ${fmtTol(Math.max(1e-6 * diag, 8 * Math.pow(2, Math.ceil(Math.log2(maxAbs || 1)) - 23)))} so the file stays manifold`);
  if (totals.smallShells) say(`Removed ${totals.smallShells} small floating shell${totals.smallShells === 1 ? '' : 's'} (${fmtInt(totals.removedShellFaces)} faces)`);
  if (totals.cavities) say(`${totals.cavities} inner shell${totals.cavities > 1 ? 's' : ''} kept as cavit${totals.cavities > 1 ? 'ies' : 'y'} (drawn facing inward)`);
  if (totals.internalParts) say(`Removed ${totals.internalParts} part${totals.internalParts > 1 ? 's' : ''} sealed inside other parts`);
  if (mergeInfo) {
    const st = mergeInfo.stats;
    const np = mergeInfo.parts - (hollowInfo ? hollowInfo.parts : 0);
    say(`Merged ${fmtInt(np)} overlapping part${np === 1 ? '' : 's'}${hollowInfo ? ' and the filling' : ''} into ${after.shells === 1 ? 'one solid' : fmtInt(after.shells) + ' solids'}: cut ${fmtInt(st.intersectingPairs)} crossing triangle pairs, dropped ${fmtInt(st.droppedFaces)} hidden faces`);
    if (mergeInfo.internal) say(`Removed ${mergeInfo.internal} part${mergeInfo.internal > 1 ? 's' : ''} sealed inside the merged solid`);
    if (mergeInfo.voids) say(`Filled ${mergeInfo.voids} void${mergeInfo.voids > 1 ? 's' : ''} trapped between merged parts`);
    if (st.failedFaces) say(`${fmtInt(st.failedFaces)} crossing triangle${st.failedFaces === 1 ? '' : 's'} could not be cut exactly and were re-stitched`, 'warn');
    if (untangled) say(`Rebuilt ${fmtInt(untangled.removed)} faces around crossings left by rounding to float32 (${untangled.rounds} round${untangled.rounds === 1 ? '' : 's'})`);
  }
  if (fillMerge) for (const l of fillMerge.log) if (/^(Merged|Removed \d+ parts? sealed|Filled \d+ voids?|Rebuilt)/.test(l.t)) say(l.t.replace(/^Merged (\S+) overlapping parts?/, (m, n) => { const k = parseInt(n.replace(/,/g, ''), 10) - hollowInfo.parts; return `Merged ${fmtInt(k)} overlapping part${k === 1 ? '' : 's'} and the filling`; }), l.c);
  if (hollowInfo) say(`Filled ${hollowInfo.hollows} interior hollow${hollowInfo.hollows === 1 ? '' : 's'} (about ${hollowInfo.volume.toPrecision(3)} volume) that open${hollowInfo.hollows === 1 ? 's' : ''} only through gaps narrower than ${fmtTol(hollowInfo.width)}`);
  if (solidInfo) {
    say(`Rebuilt as one solid at ${solidInfo.resolution} voxels (${fmtTol(solidInfo.voxel)} units per voxel): ${fmtInt(after.stats.triangles)} triangles, ${after.shells} shell${after.shells === 1 ? '' : 's'}`);
    for (const l of solidInfo.innerLog) if (!/^Welded|^Flipped/.test(l.t)) say('    ' + l.t, l.c);
  }
  const ms = now() - t0;
  prog('Done', 1);
  return {
    before, after, log, totals, iterations: iter, ms, diag, tolerance: tol, solid: solidInfo ? { resolution: solidInfo.resolution, voxel: solidInfo.voxel } : null,
    merge: mergeInfo ? { parts: mergeInfo.parts, stats: mergeInfo.stats, voids: mergeInfo.voids, internal: mergeInfo.internal, volumeBefore: mergeInfo.volumeBefore, volumeAfter: mergeInfo.volumeAfter } : fillMerge ? fillMerge.merge : null,
    mergeSkipped,
    original: snapBefore, repaired: snapAfter,
    counts: { rawTriangles: count, vertsBefore: before.stats.vertices, vertsAfter: after.stats.vertices, trisBefore: before.stats.triangles, trisAfter: after.stats.triangles },
    format: parsed.format, header: parsed.header, invalidValues: parsed.invalidValues || 0, droppedTriangles: parsed.droppedTriangles || 0, commaDecimals: parsed.commaDecimals || 0,
  };
}

/* Why a merge was given up, in words for the report. e: { mergeBudget: 'time' | 'size', phase, stats } */
function budgetNote(e, limit) {
  // stopped while pairs were still being found: at least that many (a size stop is one past the cap)
  const pairs = e.stats ? e.stats.intersectingPairs - (e.mergeBudget === 'size' ? 1 : 0) : 0;
  const where = pairs ? ` (the parts cross at ${e.phase === 'pairs' ? 'more than ' : ''}${fmtInt(pairs)} triangle pairs)` : '';
  if (e.mergeBudget === 'size') return { reason: 'size', pairs, why: `would need too much memory${where}` };
  return { reason: 'time', pairs, phase: e.phase, why: `did not finish within the time limit${limit > 0 ? ` of ${limit} s` : ''}${where}` };
}

/* Collapse edges shorter than maxLen (shortest first) into their midpoint when the collapse is safe: the two ends
   share no neighbours except the apexes of the two faces on the edge (the surface stays manifold) and no face around
   them turns by more than about 70 degrees. Removes the microscopic features a boolean leaves behind. */
function collapseMicroEdges(mesh, maxLen) {
  mesh.compact();
  const F = mesh.F, V = mesh.V;
  let collapsed = 0;
  for (let round = 0; round < 4; round++) {
    const topo = buildTopology(mesh), adj = vertexFaces(mesh);
    const cand = [];
    for (let e = 0; e < topo.ne; e++) {
      if (topo.eCnt[e] !== 2) continue;
      const a = topo.eLo[e], b = topo.eHi[e];
      const L = Math.hypot(V[a * 3] - V[b * 3], V[a * 3 + 1] - V[b * 3 + 1], V[a * 3 + 2] - V[b * 3 + 2]);
      if (L < maxLen) cand.push([L, e]);
    }
    if (!cand.length) break;
    cand.sort((x, y) => x[0] - y[0]);
    const touched = new Uint8Array(mesh.nv); let n = 0;
    const nrm = [0, 0, 0];
    for (const [, e] of cand) {
      const a = topo.eLo[e], b = topo.eHi[e];
      if (touched[a] || touched[b]) continue;
      const s1 = topo.eFirst[e], s2 = topo.sNext[s1], f1 = (s1 / 3) | 0, f2 = (s2 / 3) | 0;
      if (mesh.dead[f1] || mesh.dead[f2]) continue;
      const apex = new Set();
      for (const f of [f1, f2]) for (let k = 0; k < 3; k++) { const v = F[f * 3 + k]; if (v !== a && v !== b) apex.add(v); }
      const nbA = new Set();
      for (let j = adj.start[a]; j < adj.start[a + 1]; j++) { const f = adj.items[j]; if (mesh.dead[f]) continue; for (let k = 0; k < 3; k++) { const v = F[f * 3 + k]; if (v !== a) nbA.add(v); } }
      let ok = true;
      for (let j = adj.start[b]; j < adj.start[b + 1] && ok; j++) { const f = adj.items[j]; if (mesh.dead[f]) continue; for (let k = 0; k < 3; k++) { const v = F[f * 3 + k]; if (v !== b && v !== a && nbA.has(v) && !apex.has(v)) { ok = false; break; } } }
      if (!ok) continue;
      const mx = (V[a * 3] + V[b * 3]) / 2, my = (V[a * 3 + 1] + V[b * 3 + 1]) / 2, mz = (V[a * 3 + 2] + V[b * 3 + 2]) / 2;
      // no surviving face may turn over
      for (const v of [a, b]) for (let j = adj.start[v]; j < adj.start[v + 1] && ok; j++) {
        const f = adj.items[j]; if (mesh.dead[f] || f === f1 || f === f2) continue;
        faceNormalInto(V, F, f, nrm); const before = [nrm[0], nrm[1], nrm[2]];
        const P = [0, 1, 2].map((k) => { const x = F[f * 3 + k]; return x === a || x === b ? [mx, my, mz] : [V[x * 3], V[x * 3 + 1], V[x * 3 + 2]]; });
        const ux = P[1][0] - P[0][0], uy = P[1][1] - P[0][1], uz = P[1][2] - P[0][2], wx = P[2][0] - P[0][0], wy = P[2][1] - P[0][1], wz = P[2][2] - P[0][2];
        const nx = uy * wz - uz * wy, ny = uz * wx - ux * wz, nz = ux * wy - uy * wx, l = Math.hypot(nx, ny, nz);
        if (!(l > 0) || (nx * before[0] + ny * before[1] + nz * before[2]) / l < 0.35) ok = false;
      }
      if (!ok) continue;
      V[a * 3] = mx; V[a * 3 + 1] = my; V[a * 3 + 2] = mz;
      for (let j = adj.start[b]; j < adj.start[b + 1]; j++) { const f = adj.items[j]; if (mesh.dead[f]) continue; for (let k = 0; k < 3; k++) if (F[f * 3 + k] === b) F[f * 3 + k] = a; }
      mesh.killFace(f1); mesh.killFace(f2);
      touched[a] = 1; touched[b] = 1;
      for (const v of apex) touched[v] = 1;
      n++;
    }
    collapsed += n; mesh.compact();
    if (!n) break;
  }
  return collapsed;
}

/* Distinct vertices that round to the same float32 position are moved a few float steps into their own fan
   (toward the centre of their ring of neighbours). Returns how many vertices moved. */
function separateCoincidentVertices(mesh, maxAbs, diag) {
  const nv = mesh.nv, F = mesh.F, V = mesh.V;
  const used = new Uint8Array(nv); for (let f = 0; f < mesh.nf; f++) if (!mesh.dead[f]) { used[F[f * 3]] = 1; used[F[f * 3 + 1]] = 1; used[F[f * 3 + 2]] = 1; }
  const ulp = Math.pow(2, Math.ceil(Math.log2(maxAbs || 1)) - 23);   // float32 step at the largest coordinate
  const step = Math.max(8 * ulp, 1e-6 * diag);
  const f32 = new Float32Array(3);
  let moved = 0;
  for (let round = 0; round < 4; round++) {
    const groups = new Map();
    for (let v = 0; v < nv; v++) {
      if (!used[v]) continue;
      f32[0] = V[v * 3]; f32[1] = V[v * 3 + 1]; f32[2] = V[v * 3 + 2];
      const k = f32[0] + ',' + f32[1] + ',' + f32[2];
      let g = groups.get(k); if (!g) groups.set(k, g = []); g.push(v);
    }
    const clash = [];
    for (const g of groups.values()) if (g.length > 1) for (const v of g) clash.push(v);
    if (!clash.length) break;
    // direction: toward the centre of the vertex's own ring of neighbours, which lies inside its own fan
    const dir = new Float64Array(nv * 3), cnt = new Float64Array(nv), set = new Set(clash);
    for (let f = 0; f < mesh.nf; f++) {
      if (mesh.dead[f]) continue;
      for (let c = 0; c < 3; c++) {
        const v = F[f * 3 + c]; if (!set.has(v)) continue;
        for (let d = 1; d <= 2; d++) { const w = F[f * 3 + (c + d) % 3]; dir[v * 3] += V[w * 3] - V[v * 3]; dir[v * 3 + 1] += V[w * 3 + 1] - V[v * 3 + 1]; dir[v * 3 + 2] += V[w * 3 + 2] - V[v * 3 + 2]; cnt[v] += 1; }
      }
    }
    for (const v of clash) {
      const l = Math.hypot(dir[v * 3], dir[v * 3 + 1], dir[v * 3 + 2]); if (!(l > 0)) continue;
      const d = step * (round + 1);
      V[v * 3] += dir[v * 3] / l * d; V[v * 3 + 1] += dir[v * 3 + 1] / l * d; V[v * 3 + 2] += dir[v * 3 + 2] / l * d; moved++;
    }
  }
  return moved;
}
/* Test points just inside and just outside every part's surface (up to 40 per part, spread over its faces):
   "solid in the union" is winding >= 1 of the original parts, and the merged surface must say the same there.
   Faces too small to put a test point beside are skipped. (Skipping points near other surfaces as well was tried on
   synthetic hairline gaps: it let a few more merges through, one of them with 2 % of the volume missing.) */
function unionAgrees(orig, merged, diag) {
  const W0 = windingIndex(orig.V, orig.F, orig.nf, orig.dead);
  const W1 = windingIndex(merged.V, merged.F, merged.nf, merged.dead);
  const perPart = new Map();
  for (let f = 0; f < orig.nf; f++) { const c = orig.comp[f]; if (c < 0) continue; let l = perPart.get(c); if (!l) perPart.set(c, l = []); l.push(f); }
  const n = [0, 0, 0]; let total = 0, bad = 0; const badParts = new Set();
  for (const [part, faces] of perPart) {
    const sorted = faces.slice().sort((a, b) => faceNormalInto(orig.V, orig.F, b, n) - faceNormalInto(orig.V, orig.F, a, n));
    const step = Math.max(1, Math.floor(sorted.length / 40));
    for (let i = 0, k = 0; i < sorted.length && k < 40; i += step, k++) {
      const f = sorted[i], V = orig.V, F = orig.F;
      const area = faceNormalInto(V, F, f, n); if (!(area > 0)) continue;
      const a = F[f * 3] * 3, b = F[f * 3 + 1] * 3, c = F[f * 3 + 2] * 3;
      const la = Math.hypot(V[b] - V[c], V[b + 1] - V[c + 1], V[b + 2] - V[c + 2]), lb = Math.hypot(V[c] - V[a], V[c + 1] - V[a + 1], V[c + 2] - V[a + 2]), lc = Math.hypot(V[a] - V[b], V[a + 1] - V[b + 1], V[a + 2] - V[b + 2]);
      const per = la + lb + lc, r = 2 * area / per, h = Math.min(1e-4 * diag, 0.25 * r);
      if (h < 1e-6 * diag) continue;
      const cx = (la * V[a] + lb * V[b] + lc * V[c]) / per, cy = (la * V[a + 1] + lb * V[b + 1] + lc * V[c + 1]) / per, cz = (la * V[a + 2] + lb * V[b + 2] + lc * V[c + 2]) / per;
      for (const sgn of [1, -1]) {
        const x = cx + sgn * h * n[0], y = cy + sgn * h * n[1], z = cz + sgn * h * n[2];
        const w0 = W0.at(x, y, z) >= 1, w1 = W1.at(x, y, z) >= 1;
        total++; if (w0 !== w1) { bad++; badParts.add(part); if (api._agreeDbg) api._agreeDbg.push({ part, f, sgn, h, w0: W0.at(x, y, z), w1: W1.at(x, y, z), p: [x, y, z] }); }
      }
    }
  }
  // a handful of disagreements come from test points that land within float noise of a surface
  return { ok: bad <= Math.max(2, 0.005 * total), bad, total, badParts: [...badParts] };
}
function signedVolumeOf(mesh) { let v = 0; for (let f = 0; f < mesh.nf; f++) if (!mesh.dead[f]) v += det3(mesh.V, mesh.F[f * 3], mesh.F[f * 3 + 1], mesh.F[f * 3 + 2]); return v / 6; }
function fmtTol(t) { if (t >= 1) return t.toFixed(3); if (t >= 1e-3) return t.toFixed(4); return t.toExponential(2); }
function now() { return (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now(); }

/* ----------------------------------------------------------- vertex->faces */
function vertexFaces(mesh) {
  const nf = mesh.nf, F = mesh.F, dead = mesh.dead, nv = mesh.nv;
  const start = new Int32Array(nv + 1);
  for (let f = 0; f < nf; f++) { if (dead[f]) continue; start[F[f * 3] + 1]++; start[F[f * 3 + 1] + 1]++; start[F[f * 3 + 2] + 1]++; }
  for (let v = 0; v < nv; v++) start[v + 1] += start[v];
  const items = new Int32Array(start[nv]); const fill = start.slice(0, nv);
  for (let f = 0; f < nf; f++) { if (dead[f]) continue; items[fill[F[f * 3]]++] = f; items[fill[F[f * 3 + 1]]++] = f; items[fill[F[f * 3 + 2]]++] = f; }
  return { start, items };
}
function minAltitude(V, a, b, c) {
  const ax = V[a * 3], ay = V[a * 3 + 1], az = V[a * 3 + 2], bx = V[b * 3], by = V[b * 3 + 1], bz = V[b * 3 + 2], cx = V[c * 3], cy = V[c * 3 + 1], cz = V[c * 3 + 2];
  const ux = bx - ax, uy = by - ay, uz = bz - az, vx = cx - ax, vy = cy - ay, vz = cz - az;
  const area2 = Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx);
  const longest = Math.max(Math.hypot(ux, uy, uz), Math.hypot(vx, vy, vz), Math.hypot(cx - bx, cy - by, cz - bz));
  return longest > 0 ? area2 / longest : 0;
}

/* ----------------------------------------------------------- sliver removal */
/* Final pass for thin faces that survived the main loop: flip the long edge of a
   collinear face into its neighbour (this is what a T-junction split does, applied
   where it can improve the shape), or collapse a very short edge when no face folds. */
function removeSlivers(mesh, degTol, diag, maxRounds) {
  let flips = 0, collapses = 0;
  const why = { noNeighbour: 0, edgeExists: 0, noImprove: 0, tooLong: 0, link: 0, fold: 0, touched: 0, rounds: 0, capsSeen: 0 };
  api._sliverWhy = why;
  const collapseTol = Math.max(degTol * 4, 1e-3 * diag);   // a collapse moves one vertex by at most this much
  const gentleTol = Math.max(degTol * 4, 1e-4 * diag);      // above this, neighbours must keep their normals closely
  const microTol = Math.max(degTol * 4, 2e-5 * diag);       // below this, the move is invisible: only topology is checked
  const nrm = [0, 0, 0];
  for (let round = 0; round < maxRounds; round++) {
    mesh.compact();
    const topo = buildTopology(mesh);
    const dg = classifyDegenerate(mesh, degTol);
    if (!dg.needles.length && !dg.caps.length) break;
    if (dg.needles.length) { collapseNeedles(mesh, dg.needles); collapses += dg.needles.length / 3; continue; }
    const F = mesh.F, V = mesh.V;
    const touched = new Uint8Array(mesh.nf);
    let progress = 0; why.rounds++; why.capsSeen += dg.caps.length / 2;
    const adj = vertexFaces(mesh);
    const faceNormal = (f, out) => faceNormalInto(V, F, f, out);
    for (let i = 0; i < dg.caps.length; i += 2) {
      const f = dg.caps[i], k = dg.caps[i + 1];
      if (mesh.dead[f] || touched[f]) continue;
      const a = F[f * 3 + k], b = F[f * 3 + (k === 2 ? 0 : k + 1)], c = F[f * 3 + (k === 0 ? 2 : k - 1)];
      const h0 = minAltitude(V, a, b, c);
      let done = false;
      // try flipping each edge of the sliver into its neighbour, long edge first
      for (let q = 0; q < 3 && !done; q++) {
        const kk = (k + q) % 3;
        const s = f * 3 + kk, o = topo.opp[s];
        if (o < 0) { why.noNeighbour++; continue; }
        const g = (o / 3) | 0, ok2 = o % 3;
        if (mesh.dead[g] || touched[g]) { why.touched++; continue; }
        const ea = F[s], eb = F[f * 3 + (kk === 2 ? 0 : kk + 1)], ec = F[f * 3 + (kk === 0 ? 2 : kk - 1)];
        const d = F[g * 3 + (ok2 === 0 ? 2 : ok2 - 1)];
        if (d === ec || topo.findEdge(ec, d) >= 0) { why.edgeExists++; continue; }
        const h1 = minAltitude(V, eb, ec, d), h2 = minAltitude(V, ec, ea, d);
        const hm = Math.min(h1, h2);
        if (hm >= degTol || hm > 2 * h0) {
          touched[f] = 1; touched[g] = 1; mesh.killFace(f); splitFaceEdge(mesh, g, ok2, [ec]); flips++; progress++; done = true;
        } else why.noImprove++;
      }
      if (done) continue;
      // collapse the apex onto the nearer base end (or the other one) if the move is small and nothing folds
      const lac = Math.hypot(V[c * 3] - V[a * 3], V[c * 3 + 1] - V[a * 3 + 1], V[c * 3 + 2] - V[a * 3 + 2]);
      const lcb = Math.hypot(V[c * 3] - V[b * 3], V[c * 3 + 1] - V[b * 3 + 1], V[c * 3 + 2] - V[b * 3 + 2]);
      const order = lac < lcb ? [[a, lac], [b, lcb]] : [[b, lcb], [a, lac]];
      let collapsed = false;
      for (const [w, L] of order) {
      if (collapsed) break;
      if (L >= collapseTol) { why.tooLong++; continue; }
      let ok = true; const before = [0, 0, 0];
      // link condition: the only vertices adjacent to both c and w may be the apexes of the faces on edge (c,w)
      {
        const nbC = new Set(), apex = new Set();
        for (let j = adj.start[c]; j < adj.start[c + 1]; j++) { const g = adj.items[j]; if (mesh.dead[g]) continue; const g0 = F[g * 3], g1 = F[g * 3 + 1], g2 = F[g * 3 + 2]; const hasW = g0 === w || g1 === w || g2 === w; for (const x of [g0, g1, g2]) { if (x === c || x === w) continue; if (hasW) apex.add(x); else nbC.add(x); } }
        for (const x of nbC) if (!apex.has(x) && topo.findEdge(w, x) >= 0) { ok = false; break; }
      }
      if (!ok) { why.link++; continue; }
      for (let j = adj.start[c]; j < adj.start[c + 1] && ok; j++) {
        const g = adj.items[j]; if (mesh.dead[g] || touched[g]) { if (touched[g]) ok = false; continue; }
        if (L < microTol) continue; // invisible move: topology (link condition) is all that matters
        const g0 = F[g * 3], g1 = F[g * 3 + 1], g2 = F[g * 3 + 2];
        if (g0 === w || g1 === w || g2 === w) continue; // dies with the collapse
        if (minAltitude(V, g0, g1, g2) < 4 * degTol) continue; // itself a sliver: no reliable normal to compare
        faceNormal(g, before);
        const n0 = g0 === c ? w : g0, n1 = g1 === c ? w : g1, n2 = g2 === c ? w : g2;
        // normal after
        const ux = V[n1 * 3] - V[n0 * 3], uy = V[n1 * 3 + 1] - V[n0 * 3 + 1], uz = V[n1 * 3 + 2] - V[n0 * 3 + 2];
        const vx = V[n2 * 3] - V[n0 * 3], vy = V[n2 * 3 + 1] - V[n0 * 3 + 1], vz = V[n2 * 3 + 2] - V[n0 * 3 + 2];
        const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
        const nl = Math.hypot(nx, ny, nz);
        if (nl > 0 && (nx * before[0] + ny * before[1] + nz * before[2]) / nl < (L > gentleTol ? 0.7 : 0.2)) ok = false;
      }
      if (!ok) { why.fold++; continue; }
      for (let j = adj.start[c]; j < adj.start[c + 1]; j++) {
        const g = adj.items[j]; if (mesh.dead[g]) continue;
        for (let q = 0; q < 3; q++) if (F[g * 3 + q] === c) F[g * 3 + q] = w;
        touched[g] = 1;
        if (F[g * 3] === F[g * 3 + 1] || F[g * 3 + 1] === F[g * 3 + 2] || F[g * 3] === F[g * 3 + 2]) mesh.killFace(g);
      }
      collapses++; progress++; collapsed = true;
      }
    }
    if (!progress) break;
  }
  mesh.compact();
  return { flips, collapses };
}

/* ------------------------------------------------------ self-intersections */
function triTriIntersect(V, a0, a1, a2, b0, b1, b2, eps, lenEps) {
  const p = (i, k) => V[i * 3 + k];
  // plane of B
  let e1x = p(b1, 0) - p(b0, 0), e1y = p(b1, 1) - p(b0, 1), e1z = p(b1, 2) - p(b0, 2);
  let e2x = p(b2, 0) - p(b0, 0), e2y = p(b2, 1) - p(b0, 1), e2z = p(b2, 2) - p(b0, 2);
  const n2x = e1y * e2z - e1z * e2y, n2y = e1z * e2x - e1x * e2z, n2z = e1x * e2y - e1y * e2x;
  const n2l = Math.hypot(n2x, n2y, n2z); if (n2l === 0) return false;
  const d2 = -(n2x * p(b0, 0) + n2y * p(b0, 1) + n2z * p(b0, 2));
  const tol2 = eps * n2l;
  let da0 = n2x * p(a0, 0) + n2y * p(a0, 1) + n2z * p(a0, 2) + d2; if (Math.abs(da0) < tol2) da0 = 0;
  let da1 = n2x * p(a1, 0) + n2y * p(a1, 1) + n2z * p(a1, 2) + d2; if (Math.abs(da1) < tol2) da1 = 0;
  let da2 = n2x * p(a2, 0) + n2y * p(a2, 1) + n2z * p(a2, 2) + d2; if (Math.abs(da2) < tol2) da2 = 0;
  // a real crossing has corners strictly on both sides of the other plane; touching along an edge or a
  // point (zero penetration) and coplanar contact are not counted
  if (!((da0 > 0 || da1 > 0 || da2 > 0) && (da0 < 0 || da1 < 0 || da2 < 0))) return false;
  // plane of A
  e1x = p(a1, 0) - p(a0, 0); e1y = p(a1, 1) - p(a0, 1); e1z = p(a1, 2) - p(a0, 2);
  e2x = p(a2, 0) - p(a0, 0); e2y = p(a2, 1) - p(a0, 1); e2z = p(a2, 2) - p(a0, 2);
  const n1x = e1y * e2z - e1z * e2y, n1y = e1z * e2x - e1x * e2z, n1z = e1x * e2y - e1y * e2x;
  const n1l = Math.hypot(n1x, n1y, n1z); if (n1l === 0) return false;
  const d1 = -(n1x * p(a0, 0) + n1y * p(a0, 1) + n1z * p(a0, 2));
  const tol1 = eps * n1l;
  let db0 = n1x * p(b0, 0) + n1y * p(b0, 1) + n1z * p(b0, 2) + d1; if (Math.abs(db0) < tol1) db0 = 0;
  let db1 = n1x * p(b1, 0) + n1y * p(b1, 1) + n1z * p(b1, 2) + d1; if (Math.abs(db1) < tol1) db1 = 0;
  let db2 = n1x * p(b2, 0) + n1y * p(b2, 1) + n1z * p(b2, 2) + d1; if (Math.abs(db2) < tol1) db2 = 0;
  if (!((db0 > 0 || db1 > 0 || db2 > 0) && (db0 < 0 || db1 < 0 || db2 < 0))) return false;
  // intersection line direction, pick the dominant axis
  const Dx = n1y * n2z - n1z * n2y, Dy = n1z * n2x - n1x * n2z, Dz = n1x * n2y - n1y * n2x;
  let axis = 0, m = Math.abs(Dx); if (Math.abs(Dy) > m) { m = Math.abs(Dy); axis = 1; } if (Math.abs(Dz) > m) axis = 2;
  const iv = (vp0, vp1, vp2, d0, d1, d2) => {
    if (d0 * d1 > 0) return [vp2 + (vp0 - vp2) * d2 / (d2 - d0), vp2 + (vp1 - vp2) * d2 / (d2 - d1)];
    if (d0 * d2 > 0) return [vp1 + (vp0 - vp1) * d1 / (d1 - d0), vp1 + (vp2 - vp1) * d1 / (d1 - d2)];
    if (d1 * d2 > 0 || d0 !== 0) return [vp0 + (vp1 - vp0) * d0 / (d0 - d1), vp0 + (vp2 - vp0) * d0 / (d0 - d2)];
    if (d1 !== 0) return [vp1 + (vp0 - vp1) * d1 / (d1 - d0), vp1 + (vp2 - vp1) * d1 / (d1 - d2)];
    if (d2 !== 0) return [vp2 + (vp0 - vp2) * d2 / (d2 - d0), vp2 + (vp1 - vp2) * d2 / (d2 - d1)];
    return null;
  };
  const ia = iv(p(a0, axis), p(a1, axis), p(a2, axis), da0, da1, da2); if (!ia) return false;
  const ib = iv(p(b0, axis), p(b1, axis), p(b2, axis), db0, db1, db2); if (!ib) return false;
  const a_lo = Math.min(ia[0], ia[1]), a_hi = Math.max(ia[0], ia[1]), b_lo = Math.min(ib[0], ib[1]), b_hi = Math.max(ib[0], ib[1]);
  // depth decides whether the triangles really pass through each other (eps); once they do, any overlap of their
  // intervals on the meeting line counts, however short
  return Math.max(a_lo, b_lo) < Math.min(a_hi, b_hi) - (lenEps === undefined ? eps : lenEps);
}

function findSelfIntersections(mesh, maxList, penTol) {
  const V = mesh.V, F = mesh.F;
  // two triangles cross only if each has a corner deeper than float32 noise on both sides of the other's plane
  let eps = penTol;
  if (!(eps > 0)) { const bb = bbox(V, mesh.nv); let mx = 0; for (let i = 0; i < mesh.nv * 3; i++) { const a = Math.abs(V[i]); if (a > mx) mx = a; } eps = 4e-7 * Math.max(mx, bb.diag || 1); }
  const hit = new Uint8Array(mesh.nf); let pairs = 0;
  const lenEps = 1e-9 * (bbox(V, mesh.nv).diag || 1);
  const done = forEachOverlappingPair(mesh, (f, g) => {
    if (triTriIntersect(V, F[f * 3], F[f * 3 + 1], F[f * 3 + 2], F[g * 3], F[g * 3 + 1], F[g * 3 + 2], eps, lenEps)) { pairs++; hit[f] = 1; hit[g] = 1; }
  }, 6e7);
  const faces = []; for (let f = 0; f < mesh.nf && faces.length < (maxList || 200000); f++) if (hit[f]) faces.push(f);
  return { pairs, faces: Uint32Array.from(faces), truncated: !done };
}

/* map from three non-negative int32 keys to a non-negative int32 value (open addressing, typed arrays) */
class IntTripleMap {
  constructor() { this.size = 1024; this.n = 0; this.alloc(); }
  alloc() { this.ka = new Int32Array(this.size); this.kb = new Int32Array(this.size); this.kc = new Int32Array(this.size); this.val = new Int32Array(this.size).fill(-1); }
  slot(a, b, c) { return mix3(a, b, c) & (this.size - 1); }
  get(a, b, c) {
    const m = this.size - 1; let h = mix3(a, b, c) & m;
    while (true) { const v = this.val[h]; if (v < 0) return -1; if (this.ka[h] === a && this.kb[h] === b && this.kc[h] === c) return v; h = (h + 1) & m; }
  }
  set(a, b, c, v) {   // a new key (the callers set each key once)
    if ((this.n + 1) * 2 > this.size) {
      const { ka, kb, kc, val } = this; this.size *= 2; this.alloc();
      for (let i = 0; i < val.length; i++) if (val[i] >= 0) this.put(ka[i], kb[i], kc[i], val[i]);
    }
    this.put(a, b, c, v); this.n++;
  }
  put(a, b, c, v) { const m = this.size - 1; let h = mix3(a, b, c) & m; while (this.val[h] >= 0) h = (h + 1) & m; this.ka[h] = a; this.kb[h] = b; this.kc[h] = c; this.val[h] = v; }
}

/* ============================================================ merging parts
   Exact union of overlapping shells (a mesh boolean). Every pair of crossing
   triangles is cut along its intersection segment; each resulting piece is kept
   only if it lies on the boundary of the union: winding number 0 just outside
   the piece and at least 1 just inside it. Geometry hidden inside another part
   (bullets in a grip, overlapping halves, internal walls) is dropped, and the
   pieces that remain meet exactly along the intersection curves.
   ========================================================================== */

/* broad phase shared by self-intersection detection and merging: calls fn(f, g) once for
   every pair of live faces whose bounding boxes overlap and that share no vertex */
function forEachOverlappingPair(mesh, fn, budget, allowShared) {
  const nf = mesh.nf, F = mesh.F, V = mesh.V, dead = mesh.dead;
  let alive = 0; const mn = [Infinity, Infinity, Infinity], mx = [-Infinity, -Infinity, -Infinity];
  const fb = new Float64Array(nf * 6);
  for (let f = 0; f < nf; f++) {
    if (dead[f]) continue; alive++;
    for (let k = 0; k < 3; k++) { fb[f * 6 + k] = Infinity; fb[f * 6 + 3 + k] = -Infinity; }
    for (let c = 0; c < 3; c++) { const v = F[f * 3 + c] * 3; for (let k = 0; k < 3; k++) { const x = V[v + k]; if (x < fb[f * 6 + k]) fb[f * 6 + k] = x; if (x > fb[f * 6 + 3 + k]) fb[f * 6 + 3 + k] = x; } }
    for (let k = 0; k < 3; k++) { if (fb[f * 6 + k] < mn[k]) mn[k] = fb[f * 6 + k]; if (fb[f * 6 + 3 + k] > mx[k]) mx[k] = fb[f * 6 + 3 + k]; }
  }
  if (alive < 2) return true;
  const ex = [Math.max(mx[0] - mn[0], 1e-9), Math.max(mx[1] - mn[1], 1e-9), Math.max(mx[2] - mn[2], 1e-9)];
  const targetCells = Math.max(1, alive / 3);
  const base = Math.cbrt(targetCells / (ex[0] * ex[1] * ex[2]));
  const res = [0, 1, 2].map((k) => Math.max(1, Math.min(200, Math.ceil(ex[k] * base))));
  const hs = [ex[0] / res[0], ex[1] / res[1], ex[2] / res[2]];
  const cellOf = (x, k) => { let c = Math.floor((x - mn[k]) / hs[k]); if (c < 0) c = 0; if (c >= res[k]) c = res[k] - 1; return c; };
  const ncell = res[0] * res[1] * res[2];
  const count = new Int32Array(ncell + 1);
  const lo = new Int32Array(nf * 3), hi = new Int32Array(nf * 3);
  for (let f = 0; f < nf; f++) {
    if (dead[f]) continue;
    for (let k = 0; k < 3; k++) { lo[f * 3 + k] = cellOf(fb[f * 6 + k], k); hi[f * 3 + k] = cellOf(fb[f * 6 + 3 + k], k); }
    for (let i = lo[f * 3]; i <= hi[f * 3]; i++) for (let j = lo[f * 3 + 1]; j <= hi[f * 3 + 1]; j++) for (let k = lo[f * 3 + 2]; k <= hi[f * 3 + 2]; k++) count[(i * res[1] + j) * res[2] + k + 1]++;
  }
  for (let c = 0; c < ncell; c++) count[c + 1] += count[c];
  const items = new Int32Array(count[ncell]); const fill = count.slice(0, ncell);
  for (let f = 0; f < nf; f++) {
    if (dead[f]) continue;
    for (let i = lo[f * 3]; i <= hi[f * 3]; i++) for (let j = lo[f * 3 + 1]; j <= hi[f * 3 + 1]; j++) for (let k = lo[f * 3 + 2]; k <= hi[f * 3 + 2]; k++) items[fill[(i * res[1] + j) * res[2] + k]++] = f;
  }
  let left = budget || Infinity;
  for (let c = 0; c < ncell; c++) {
    const ci = (c / (res[1] * res[2])) | 0, cj = ((c / res[2]) | 0) % res[1], ck = c % res[2];
    const s = count[c], e = count[c + 1];
    for (let p = s; p < e; p++) {
      const f = items[p];
      for (let q = p + 1; q < e; q++) {
        const g = items[q];
        if (--left < 0) return false;
        if (fb[f * 6] > fb[g * 6 + 3] || fb[g * 6] > fb[f * 6 + 3] || fb[f * 6 + 1] > fb[g * 6 + 4] || fb[g * 6 + 1] > fb[f * 6 + 4] || fb[f * 6 + 2] > fb[g * 6 + 5] || fb[g * 6 + 2] > fb[f * 6 + 5]) continue;
        // each pair once: in the cell holding the min corner of the overlap box
        if (Math.max(lo[f * 3], lo[g * 3]) !== ci || Math.max(lo[f * 3 + 1], lo[g * 3 + 1]) !== cj || Math.max(lo[f * 3 + 2], lo[g * 3 + 2]) !== ck) continue;
        const a0 = F[f * 3], a1 = F[f * 3 + 1], a2 = F[f * 3 + 2], b0 = F[g * 3], b1 = F[g * 3 + 1], b2 = F[g * 3 + 2];
        if ((a0 === b0 || a0 === b1 || a0 === b2 || a1 === b0 || a1 === b1 || a1 === b2 || a2 === b0 || a2 === b1 || a2 === b2) && !(allowShared && allowShared(f, g))) continue;
        fn(f, g);
      }
    }
  }
  return true;
}

/* winding number of an oriented triangle mesh at arbitrary points. Rays go along +x, +y
   and +z through three 2D grids of projected faces; the median of the three counts is
   robust against a ray that grazes an edge. */
function windingIndex(V, F, nf, dead, onlyFace) {
  const use = (f) => !(dead && dead[f]) && (!onlyFace || onlyFace(f));
  const mn = [Infinity, Infinity, Infinity], mx = [-Infinity, -Infinity, -Infinity];
  let alive = 0;
  for (let f = 0; f < nf; f++) {
    if (!use(f)) continue; alive++;
    for (let c = 0; c < 3; c++) { const v = F[f * 3 + c] * 3; for (let k = 0; k < 3; k++) { const x = V[v + k]; if (x < mn[k]) mn[k] = x; if (x > mx[k]) mx[k] = x; } }
  }
  if (!alive) return { at() { return 0; } };
  const diag = Math.hypot(mx[0] - mn[0], mx[1] - mn[1], mx[2] - mn[2]) || 1;
  const res = Math.max(1, Math.min(512, Math.round(Math.sqrt(alive / 2))));
  const grids = [];
  for (let axis = 0; axis < 3; axis++) {
    const u = (axis + 1) % 3, w = (axis + 2) % 3;
    const su = (mx[u] - mn[u]) || 1, sw = (mx[w] - mn[w]) || 1;
    const cu = (x) => { const i = Math.floor((x - mn[u]) / su * res); return i < 0 ? 0 : i >= res ? res - 1 : i; };
    const cw = (x) => { const i = Math.floor((x - mn[w]) / sw * res); return i < 0 ? 0 : i >= res ? res - 1 : i; };
    const cnt = new Int32Array(res * res + 1), rng = new Int32Array(nf * 4);
    for (let f = 0; f < nf; f++) {
      if (!use(f)) continue;
      let u0 = Infinity, u1 = -Infinity, w0 = Infinity, w1 = -Infinity;
      for (let c = 0; c < 3; c++) { const v = F[f * 3 + c] * 3; const a = V[v + u], b = V[v + w]; if (a < u0) u0 = a; if (a > u1) u1 = a; if (b < w0) w0 = b; if (b > w1) w1 = b; }
      const i0 = cu(u0), i1 = cu(u1), j0 = cw(w0), j1 = cw(w1);
      rng[f * 4] = i0; rng[f * 4 + 1] = i1; rng[f * 4 + 2] = j0; rng[f * 4 + 3] = j1;
      for (let i = i0; i <= i1; i++) for (let j = j0; j <= j1; j++) cnt[i * res + j + 1]++;
    }
    for (let c = 0; c < res * res; c++) cnt[c + 1] += cnt[c];
    const items = new Int32Array(cnt[res * res]); const fill = cnt.slice(0, res * res);
    for (let f = 0; f < nf; f++) { if (!use(f)) continue; for (let i = rng[f * 4]; i <= rng[f * 4 + 1]; i++) for (let j = rng[f * 4 + 2]; j <= rng[f * 4 + 3]; j++) items[fill[i * res + j]++] = f; }
    grids.push({ axis, u, w, cu, cw, cnt, items });
  }
  const jit = 1e-9 * diag, p = [0, 0, 0];
  const ray = (g) => {
    const pu = p[g.u] + jit * 0.70710678, pw = p[g.w] + jit * 0.31830989, pa = p[g.axis];
    const c = g.cu(pu) * res + g.cw(pw);
    let wn = 0;
    for (let it = g.cnt[c]; it < g.cnt[c + 1]; it++) {
      const f = g.items[it];
      const a = F[f * 3] * 3, b = F[f * 3 + 1] * 3, d = F[f * 3 + 2] * 3;
      const au = V[a + g.u] - pu, aw = V[a + g.w] - pw, bu = V[b + g.u] - pu, bw = V[b + g.w] - pw, du = V[d + g.u] - pu, dw = V[d + g.w] - pw;
      const d1 = au * bw - aw * bu, d2 = bu * dw - bw * du, d3 = du * aw - dw * au;
      if (!((d1 > 0 && d2 > 0 && d3 > 0) || (d1 < 0 && d2 < 0 && d3 < 0))) continue;
      const tot = d1 + d2 + d3;
      const x = (V[a + g.axis] * d2 + V[b + g.axis] * d3 + V[d + g.axis] * d1) / tot;
      if (x > pa) wn += tot > 0 ? 1 : -1;
    }
    return wn;
  };
  return {
    at(x, y, z) {
      p[0] = x; p[1] = y; p[2] = z;
      const a = ray(grids[0]), b = ray(grids[1]), c = ray(grids[2]);
      return a <= b ? (b <= c ? b : (a <= c ? c : a)) : (a <= c ? a : (b <= c ? c : b));
    },
  };
}

/* triangulate points inside one triangle with required (constraint) edges. Greedy: all
   constraints first, then the shortest edges that cross nothing; faces are the empty
   3-cycles of the resulting maximal planar graph. Returns [i,j,k,...] or null. */
function greedyTriangulate(xs, ys, cons, eps) {
  const n = xs.length;
  const orient = (a, b, c) => (xs[b] - xs[a]) * (ys[c] - ys[a]) - (ys[b] - ys[a]) * (xs[c] - xs[a]);
  const accSet = new Set(), acc = [], adj = [];
  for (let i = 0; i < n; i++) adj.push(new Set());
  const add = (i, j) => { const k = i < j ? i * n + j : j * n + i; if (accSet.has(k)) return; accSet.add(k); acc.push(i, j); adj[i].add(j); adj[j].add(i); };
  const crosses = (a, b, c, d) => {
    if (a === c || a === d || b === c || b === d) return false;
    const o1 = orient(a, b, c), o2 = orient(a, b, d);
    if (!((o1 > 0 && o2 < 0) || (o1 < 0 && o2 > 0))) return false;
    const o3 = orient(c, d, a), o4 = orient(c, d, b);
    return (o3 > 0 && o4 < 0) || (o3 < 0 && o4 > 0);
  };
  const onSeg = (m, a, b) => {
    const dx = xs[b] - xs[a], dy = ys[b] - ys[a], L2 = dx * dx + dy * dy; if (!L2) return false;
    const t = ((xs[m] - xs[a]) * dx + (ys[m] - ys[a]) * dy) / L2; if (t <= 0 || t >= 1) return false;
    const px = xs[a] + t * dx - xs[m], py = ys[a] + t * dy - ys[m]; return px * px + py * py <= eps * eps;
  };
  for (const [i, j] of cons) if (i !== j) add(i, j);
  for (let p = 0; p < acc.length; p += 2) for (let q = p + 2; q < acc.length; q += 2) if (crosses(acc[p], acc[p + 1], acc[q], acc[q + 1])) return null;
  const cand = [];
  for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) {
    if (accSet.has(i * n + j)) continue;
    let blocked = false; for (let m = 0; m < n && !blocked; m++) if (m !== i && m !== j && onSeg(m, i, j)) blocked = true;
    if (!blocked) cand.push([i, j, (xs[j] - xs[i]) ** 2 + (ys[j] - ys[i]) ** 2]);
  }
  cand.sort((a, b) => a[2] - b[2]);
  for (const [i, j] of cand) {
    let ok = true;
    for (let p = 0; p < acc.length; p += 2) if (crosses(i, j, acc[p], acc[p + 1])) { ok = false; break; }
    if (ok) add(i, j);
  }
  const area0 = Math.abs(orient(0, 1, 2)), tiny = 1e-12 * area0;
  const tris = [];
  for (let i = 0; i < n; i++) for (const j of adj[i]) {
    if (j <= i) continue;
    for (const k of adj[j]) {
      if (k <= j || !adj[i].has(k)) continue;
      const o = orient(i, j, k); if (Math.abs(o) <= tiny) continue;
      let empty = true;
      for (let m = 0; m < n && empty; m++) {
        if (m === i || m === j || m === k) continue;
        const o1 = orient(i, j, m), o2 = orient(j, k, m), o3 = orient(k, i, m);
        if (o > 0 ? (o1 > 0 && o2 > 0 && o3 > 0) : (o1 < 0 && o2 < 0 && o3 < 0)) empty = false;
      }
      if (empty) tris.push(i, j, k);
    }
  }
  return tris;
}

/* Constrained Delaunay triangulation of points inside a triangle, for faces crossed by many cuts (the greedy
   triangulation costs n^3 there). Points 0, 1, 2 are the corners and every other point lies inside the triangle or on
   its edges; cons holds index pairs that must become edges. orient(i, j, l) is an exact orientation sign, so every
   triangle is valid. xy holds approximate coordinates (two per point) that only steer the shape of the triangles (the
   in-circle test) and the insertion order. Returns index triples with the orientation of the corners, or null (why.reason)
   when the input is inconsistent: a point twice, a constraint through a point, two constraints crossing. */
function cdtTriangulate(n, orient, xy, cons, why) {
  const fail = (k) => { if (why) why.reason = k; return null; };
  const s0 = orient(0, 1, 2); if (!s0) return fail('flat');
  const o = s0 > 0 ? orient : (a, b, c) => -orient(a, b, c);
  let cap = 2 * n + 16, T = new Int32Array(cap * 3), NB = new Int32Array(cap * 3), CF = new Uint8Array(cap * 3), nt = 0;
  const vt = new Int32Array(n).fill(-1);
  const make = (a, b, c) => {
    if (nt >= cap) {
      cap *= 2;
      const t2 = new Int32Array(cap * 3); t2.set(T); T = t2;
      const n2 = new Int32Array(cap * 3); n2.set(NB); NB = n2;
      const c2 = new Uint8Array(cap * 3); c2.set(CF); CF = c2;
    }
    const t = nt++;
    T[t * 3] = a; T[t * 3 + 1] = b; T[t * 3 + 2] = c; NB[t * 3] = NB[t * 3 + 1] = NB[t * 3 + 2] = -1; CF[t * 3] = CF[t * 3 + 1] = CF[t * 3 + 2] = 0;
    vt[a] = t; vt[b] = t; vt[c] = t;
    return t;
  };
  // edge e of triangle t runs T[e] -> T[e + 1]; NB is the triangle across it, CF marks a constraint
  const edgeOf = (t, a, b) => T[t * 3] === a && T[t * 3 + 1] === b ? 0 : T[t * 3 + 1] === a && T[t * 3 + 2] === b ? 1 : T[t * 3 + 2] === a && T[t * 3] === b ? 2 : -1;
  const link = (t, e, u) => { NB[t * 3 + e] = u; if (u >= 0) { const f = edgeOf(u, T[t * 3 + (e + 1) % 3], T[t * 3 + e]); if (f >= 0) NB[u * 3 + f] = t; } };
  const incircle = (a, b, c, d) => {
    const dx = xy[d * 2], dy = xy[d * 2 + 1];
    const adx = xy[a * 2] - dx, ady = xy[a * 2 + 1] - dy, bdx = xy[b * 2] - dx, bdy = xy[b * 2 + 1] - dy, cdx = xy[c * 2] - dx, cdy = xy[c * 2 + 1] - dy;
    const al = adx * adx + ady * ady, bl = bdx * bdx + bdy * bdy, cl = cdx * cdx + cdy * cdy;
    const det = al * (bdx * cdy - cdx * bdy) + bl * (cdx * ady - adx * cdy) + cl * (adx * bdy - bdx * ady);
    const perm = al * (Math.abs(bdx * cdy) + Math.abs(cdx * bdy)) + bl * (Math.abs(cdx * ady) + Math.abs(adx * cdy)) + cl * (Math.abs(adx * bdy) + Math.abs(bdx * ady));
    return (s0 > 0 ? det : -det) > 1e-10 * perm;
  };
  // Lawson flips: every edge slot on the stack is made locally Delaunay (constraints stay); a flip needs a strictly
  // convex quad (exact), so the triangulation stays valid whatever the in-circle test says
  const stack = [];
  let flips = 0; const maxFlips = 64 * n + 1024;
  const legalize = () => {
    while (stack.length) {
      const s = stack.pop(), t = (s / 3) | 0, e = s % 3;
      if (T[t * 3] < 0 || CF[s] || flips >= maxFlips) continue;
      const u = NB[s]; if (u < 0) continue;
      const a = T[t * 3 + e], b = T[t * 3 + (e + 1) % 3], c = T[t * 3 + (e + 2) % 3];
      const f = edgeOf(u, b, a); if (f < 0) continue;
      const d = T[u * 3 + (f + 2) % 3];
      if (!incircle(a, b, c, d) || o(c, a, d) <= 0 || o(d, b, c) <= 0) continue;
      const n1 = NB[t * 3 + (e + 1) % 3], c1 = CF[t * 3 + (e + 1) % 3], n2 = NB[t * 3 + (e + 2) % 3], c2 = CF[t * 3 + (e + 2) % 3];
      const n3 = NB[u * 3 + (f + 1) % 3], c3 = CF[u * 3 + (f + 1) % 3], n4 = NB[u * 3 + (f + 2) % 3], c4 = CF[u * 3 + (f + 2) % 3];
      // (a, b, c) + (b, a, d)  ->  (c, a, d) + (d, b, c)
      T[t * 3] = c; T[t * 3 + 1] = a; T[t * 3 + 2] = d; T[u * 3] = d; T[u * 3 + 1] = b; T[u * 3 + 2] = c;
      CF[t * 3] = c2; CF[t * 3 + 1] = c3; CF[t * 3 + 2] = 0; CF[u * 3] = c4; CF[u * 3 + 1] = c1; CF[u * 3 + 2] = 0;
      NB[t * 3 + 2] = u; NB[u * 3 + 2] = t;
      link(t, 0, n2); link(t, 1, n3); link(u, 0, n4); link(u, 1, n1);
      vt[a] = t; vt[c] = t; vt[d] = t; vt[b] = u;
      flips++;
      stack.push(t * 3, t * 3 + 1, u * 3, u * 3 + 1);
    }
  };
  make(0, 1, 2);
  // insertion order: rows of a coarse grid, alternating direction, so each walk starts next to its point
  const order = [];
  {
    let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
    for (let i = 0; i < n; i++) { const x = xy[i * 2], y = xy[i * 2 + 1]; if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
    const G = Math.max(1, Math.ceil(Math.sqrt(n / 4))), sx = (x1 - x0) / G || 1, sy = (y1 - y0) / G || 1;
    const key = new Float64Array(n);
    for (let i = 3; i < n; i++) {
      const r = Math.min(G - 1, Math.floor((xy[i * 2 + 1] - y0) / sy)), cx = (xy[i * 2] - x0) / sx;
      key[i] = r * (G + 1) + (r & 1 ? G - cx : cx);
      order.push(i);
    }
    order.sort((i, j) => key[i] - key[j]);
  }
  let last = 0;
  const locate = (p) => {
    let t = last;
    for (let steps = 1; ; steps++) {
      if (steps > 4 * nt + 64) {
        // a walk that goes round in circles: look at every triangle
        for (let u = 0; u < nt; u++) {
          if (T[u * 3] < 0) continue;
          let zeros = 0, ze = -1, inside = true;
          for (let e = 0; e < 3 && inside; e++) { const s = o(T[u * 3 + e], T[u * 3 + (e + 1) % 3], p); if (s < 0) inside = false; else if (!s) { zeros++; ze = e; } }
          if (inside) return { t: u, zeros, ze };
        }
        return null;
      }
      let next = -1, zeros = 0, ze = -1;
      for (let q = 0; q < 3; q++) {
        const e = (q + steps) % 3;
        const s = o(T[t * 3 + e], T[t * 3 + (e + 1) % 3], p);
        if (s < 0) { next = NB[t * 3 + e]; if (next < 0) return null; break; }
        if (!s) { zeros++; ze = e; }
      }
      if (next < 0) return { t, zeros, ze };
      t = next;
    }
  };
  for (const p of order) {
    const L = locate(p);
    if (!L) return fail('outside');
    if (L.zeros >= 2) return fail('duplicate point');
    const t = L.t; last = t;
    if (!L.zeros) {
      // inside: (a, b, c) -> (a, b, p), (b, c, p), (c, a, p)
      const a = T[t * 3], b = T[t * 3 + 1], c = T[t * 3 + 2];
      const nb = NB[t * 3 + 1], nc = NB[t * 3 + 2], fb = CF[t * 3 + 1], fc = CF[t * 3 + 2];
      T[t * 3 + 2] = p; vt[a] = t; vt[b] = t;
      const t1 = make(b, c, p), t2 = make(c, a, p);
      CF[t * 3 + 1] = 0; CF[t * 3 + 2] = 0; CF[t1 * 3] = fb; CF[t2 * 3] = fc;
      NB[t * 3 + 1] = t1; NB[t * 3 + 2] = t2; NB[t1 * 3 + 1] = t2; NB[t1 * 3 + 2] = t; NB[t2 * 3 + 1] = t; NB[t2 * 3 + 2] = t1;
      link(t1, 0, nb); link(t2, 0, nc);
      stack.push(t * 3, t1 * 3, t2 * 3);
    } else {
      // on edge (a, b): (a, b, c) -> (a, p, c), (p, b, c), and the triangle (b, a, d) across it -> (b, p, d), (p, a, d)
      const e = L.ze, a = T[t * 3 + e], b = T[t * 3 + (e + 1) % 3], c = T[t * 3 + (e + 2) % 3];
      const u = NB[t * 3 + e], fab = CF[t * 3 + e];
      const nbc = NB[t * 3 + (e + 1) % 3], fbc = CF[t * 3 + (e + 1) % 3], nca = NB[t * 3 + (e + 2) % 3], fca = CF[t * 3 + (e + 2) % 3];
      const f = u >= 0 ? edgeOf(u, b, a) : -1;
      T[t * 3] = a; T[t * 3 + 1] = p; T[t * 3 + 2] = c; vt[a] = t;
      const t1 = make(p, b, c);
      CF[t * 3] = fab; CF[t * 3 + 1] = 0; CF[t * 3 + 2] = fca; CF[t1 * 3] = fab; CF[t1 * 3 + 1] = fbc; CF[t1 * 3 + 2] = 0;
      NB[t * 3 + 1] = t1; NB[t1 * 3 + 2] = t; NB[t * 3] = -1; NB[t1 * 3] = -1;
      link(t, 2, nca); link(t1, 1, nbc);
      if (u >= 0) {
        const d = T[u * 3 + (f + 2) % 3];
        const nad = NB[u * 3 + (f + 1) % 3], fad = CF[u * 3 + (f + 1) % 3], ndb = NB[u * 3 + (f + 2) % 3], fdb = CF[u * 3 + (f + 2) % 3];
        T[u * 3] = b; T[u * 3 + 1] = p; T[u * 3 + 2] = d; vt[d] = u;
        const u1 = make(p, a, d);
        CF[u * 3] = fab; CF[u * 3 + 1] = 0; CF[u * 3 + 2] = fdb; CF[u1 * 3] = fab; CF[u1 * 3 + 1] = fad; CF[u1 * 3 + 2] = 0;
        NB[u * 3 + 1] = u1; NB[u1 * 3 + 2] = u;
        link(u, 2, ndb); link(u1, 1, nad);
        NB[t * 3] = u1; NB[u1 * 3] = t; NB[t1 * 3] = u; NB[u * 3] = t1;
        stack.push(u * 3 + 2, u1 * 3 + 1);
      }
      stack.push(t * 3 + 2, t1 * 3 + 1);
    }
    legalize();
  }
  // constraints: an edge already there is marked; otherwise the triangles the segment crosses are removed and the two
  // polygons on either side are triangulated again (ear clipping with exact predicates)
  const idx = (t, a) => T[t * 3] === a ? 0 : T[t * 3 + 1] === a ? 1 : 2;
  const mark = (t, e) => { CF[t * 3 + e] = 1; const u = NB[t * 3 + e]; if (u >= 0) { const f = edgeOf(u, T[t * 3 + (e + 1) % 3], T[t * 3 + e]); if (f >= 0) CF[u * 3 + f] = 1; } };
  const around = (a) => {
    const res = [], t0 = vt[a]; let t = t0, closed = false;
    for (let g = 0; g <= nt; g++) { res.push(t); const nx = NB[t * 3 + (idx(t, a) + 2) % 3]; if (nx < 0) break; if (nx === t0) { closed = true; break; } t = nx; }
    if (!closed) { t = t0; for (let g = 0; g <= nt; g++) { const pv = NB[t * 3 + idx(t, a)]; if (pv < 0 || pv === t0) break; res.push(pv); t = pv; } }
    return res;
  };
  const earClip = (P, out) => {
    P = P.slice();
    let i = 0;
    while (P.length > 3) {
      let found = false;
      for (let tries = 0; tries < P.length; tries++, i++) {
        const m = P.length; i %= m;
        const pa = P[(i + m - 1) % m], pb = P[i], pc = P[(i + 1) % m];
        if (o(pa, pb, pc) <= 0) continue;
        let ok = true;
        for (const v of P) { if (v === pa || v === pb || v === pc) continue; if (o(pa, pb, v) >= 0 && o(pb, pc, v) >= 0 && o(pc, pa, v) >= 0) { ok = false; break; } }
        if (!ok) continue;
        out.push(make(pa, pb, pc)); P.splice(i, 1); if (i > 0) i--; found = true; break;
      }
      if (!found) return false;
    }
    if (o(P[0], P[1], P[2]) <= 0) return false;
    out.push(make(P[0], P[1], P[2]));
    return true;
  };
  for (const con of cons) {
    const a = con[0], b = con[1];
    if (a === b) continue;
    const ring = around(a);
    let start = -1, done = false;
    for (const t of ring) {
      const i = idx(t, a), x = T[t * 3 + (i + 1) % 3], y = T[t * 3 + (i + 2) % 3];
      if (x === b) { mark(t, i); done = true; break; }
      if (y === b) { mark(t, (i + 2) % 3); done = true; break; }
      if (start < 0 && o(a, x, b) > 0 && o(a, b, y) > 0) start = t;
    }
    if (done) continue;
    if (start < 0) return fail('constraint through a point');
    const crossed = [start], inC = new Set(crossed);
    const i0 = idx(start, a);
    let x = T[start * 3 + (i0 + 1) % 3], y = T[start * 3 + (i0 + 2) % 3], t = start;
    const right = [x], left = [y];
    for (;;) {
      const e = edgeOf(t, x, y);
      if (e < 0 || CF[t * 3 + e]) return fail('constraints cross');
      const u = NB[t * 3 + e]; if (u < 0 || inC.has(u)) return fail('walk');
      const z = T[u * 3 + (edgeOf(u, y, x) + 2) % 3];
      crossed.push(u); inC.add(u);
      if (z === b) break;
      const s = o(a, b, z);
      if (!s) return fail('constraint through a point');
      if (s < 0) { right.push(z); x = z; } else { left.push(z); y = z; }
      t = u;
    }
    const outside = new Map();
    for (const c of crossed) for (let e = 0; e < 3; e++) { const nb = NB[c * 3 + e]; if (nb >= 0 && inC.has(nb)) continue; outside.set(T[c * 3 + e] + ',' + T[c * 3 + (e + 1) % 3], [nb, CF[c * 3 + e]]); }
    for (const c of crossed) T[c * 3] = -1;
    const created = [];
    if (!earClip([a, ...right, b], created) || !earClip([b, ...left.reverse(), a], created)) return fail('cavity');
    const own = new Map();
    for (const c of created) for (let e = 0; e < 3; e++) own.set(T[c * 3 + e] + ',' + T[c * 3 + (e + 1) % 3], c * 3 + e);
    for (const c of created) for (let e = 0; e < 3; e++) {
      const v1 = T[c * 3 + e], v2 = T[c * 3 + (e + 1) % 3];
      const tw = own.get(v2 + ',' + v1);
      if (tw !== undefined) { NB[c * 3 + e] = (tw / 3) | 0; CF[c * 3 + e] = (v1 === a && v2 === b) || (v1 === b && v2 === a) ? 1 : 0; continue; }
      const out = outside.get(v1 + ',' + v2);
      if (!out) return fail('cavity edge');
      CF[c * 3 + e] = out[1]; link(c, e, out[0]);
    }
    for (const c of created) stack.push(c * 3, c * 3 + 1, c * 3 + 2);
    legalize();
  }
  const out = [];
  let hull = 0, tris = 0;
  for (let t = 0; t < nt; t++) {
    if (T[t * 3] < 0) continue;
    tris++; out.push(T[t * 3], T[t * 3 + 1], T[t * 3 + 2]);
    for (let e = 0; e < 3; e++) if (NB[t * 3 + e] < 0) hull++;
  }
  // Euler: a triangulation of n points with h of them on the outline has 2n - h - 2 triangles
  if (tris !== 2 * n - hull - 2) return fail('count');
  if (why) why.flips = flips;
  return out;
}

/* mesh: closed, outward-oriented shells (the repair result). comp: face -> shell id.
   Returns the union as a new Mesh plus the source shell of every output face.
   The input mesh is not modified.

   Cutting is exact: the model is placed on an integer grid finer than float32 precision, every cut point is an
   exact rational (BigInt numerators over a common denominator), and two cut points are the same point exactly when
   their values are equal. Both faces along a cut therefore see the same points, and every cut closes. */
function mergeShells(mesh, comp, opts) {
  mesh.compact();
  const nf0 = mesh.nf, nv0 = mesh.nv, V0 = mesh.V;
  const stats = { intersectingPairs: 0, coplanarPairs: 0, splitFaces: 0, failedFaces: 0, droppedRegions: 0, keptRegions: 0, droppedFaces: 0, triplePoints: 0, weldedVertices: 0, fail: {} };
  const T0 = now(), tm = {}; stats.ms = tm;
  const failWhy = (k) => { stats.fail[k] = (stats.fail[k] || 0) + 1; return null; };
  // budget: past the deadline (or past the cap on crossing pairs) the merge gives up; repair() keeps the parts separate
  const deadline = opts._mergeDeadline || Infinity, maxPairs = opts.mergeMaxPairs > 0 ? opts.mergeMaxPairs : Infinity;
  let ticks = 0;
  const budget = (phase, mask) => { if ((++ticks & mask) === 0 && now() > deadline) throw { mergeBudget: 'time', phase, stats }; };
  const bb = bbox(V0, nv0);
  let maxAbs = 0; for (let i = 0; i < nv0 * 3; i++) { const a = Math.abs(V0[i]); if (a > maxAbs) maxAbs = a; }
  const scale = Math.max(maxAbs, bb.diag) || 1;
  const weldTol = 4e-7 * scale, weldTol2 = weldTol * weldTol;
  const cellKey = (x, y, z) => (Math.imul(x, 73856093) ^ Math.imul(y, 19349663) ^ Math.imul(z, 83492791)) | 0;
  const Bg = BigInt;

  /* ---- 0. vertices of different parts at the same spot (float32 noise) become one vertex ---- */
  const F0 = mesh.F.slice(0, nf0 * 3), dead0 = new Uint8Array(nf0);
  {
    const vshell = new Int32Array(nv0).fill(-1);
    for (let f = 0; f < nf0; f++) for (let k = 0; k < 3; k++) vshell[F0[f * 3 + k]] = comp[f];
    const vp = new Int32Array(nv0); for (let i = 0; i < nv0; i++) vp[i] = i;
    const vf = (a) => { while (vp[a] !== a) { vp[a] = vp[vp[a]]; a = vp[a]; } return a; };
    // vertices bucketed by the 32-bit cell key (a typed hash table: the same buckets a Map keyed by cellKey holds,
    // each in ascending vertex order)
    const inv = 1 / weldTol;
    let nused = 0; for (let v = 0; v < nv0; v++) if (vshell[v] >= 0) nused++;
    const hsize = nextPow2(Math.max(16, nused * 2)), hmask = hsize - 1;
    const hHead = new Int32Array(hsize).fill(-1), vKey = new Int32Array(nv0), vNext = new Int32Array(nv0).fill(-1), hTail = new Int32Array(nv0);
    const slotOf = (k) => (Math.imul(k, 0x9E3779B1) >>> 7) & hmask;
    const bucket = (k) => { let h = slotOf(k); while (true) { const t = hHead[h]; if (t < 0 || vKey[t] === k) return h; h = (h + 1) & hmask; } };
    for (let v = 0; v < nv0; v++) {
      if (vshell[v] < 0) continue;
      const k = cellKey(Math.floor(V0[v * 3] * inv), Math.floor(V0[v * 3 + 1] * inv), Math.floor(V0[v * 3 + 2] * inv));
      vKey[v] = k;
      const h = bucket(k), t = hHead[h];
      if (t < 0) { hHead[h] = v; hTail[v] = v; } else { vNext[hTail[t]] = v; hTail[t] = v; }
    }
    for (let v = 0; v < nv0; v++) {
      if (vshell[v] < 0) continue;
      const cx = Math.floor(V0[v * 3] * inv), cy = Math.floor(V0[v * 3 + 1] * inv), cz = Math.floor(V0[v * 3 + 2] * inv);
      for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) for (let dz = -1; dz <= 1; dz++) {
        const head = hHead[bucket(cellKey(cx + dx, cy + dy, cz + dz))]; if (head < 0) continue;
        for (let o = head; o >= 0; o = vNext[o]) {
          if (o <= v || vshell[o] === vshell[v]) continue;
          const ex = V0[o * 3] - V0[v * 3], ey = V0[o * 3 + 1] - V0[v * 3 + 1], ez = V0[o * 3 + 2] - V0[v * 3 + 2];
          if (ex * ex + ey * ey + ez * ez > weldTol2) continue;
          const ra = vf(v), rb = vf(o); if (ra === rb) continue;
          if (ra < rb) vp[rb] = ra; else vp[ra] = rb; stats.weldedVertices++;
        }
      }
    }
    if (stats.weldedVertices) for (let i = 0; i < nf0 * 3; i++) F0[i] = vf(F0[i]);
  }

  /* ---- 0b. flush contacts on axis-aligned faces. Two faces of different parts that are both flat across an axis
     (up to float32 noise), face each other within that noise and overlap, touch: all their vertices move exactly onto
     one common plane, so the contact becomes an exact flush pair. ---- */
  const VS = V0.slice(0, nv0 * 3);
  {
    const flushTol = 4 * weldTol, flat = 2 * weldTol;
    for (let axis = 0; axis < 3; axis++) {
      const u = (axis + 1) % 3, w = (axis + 2) % 3;
      const cand = [];   // [value, face, umin, umax, wmin, wmax, area]
      for (let f = 0; f < nf0; f++) {
        if (dead0[f]) continue;
        const a = F0[f * 3], b = F0[f * 3 + 1], c = F0[f * 3 + 2];
        const xa = VS[a * 3 + axis], xb = VS[b * 3 + axis], xc = VS[c * 3 + axis];
        if (Math.max(xa, xb, xc) - Math.min(xa, xb, xc) > flat) continue;
        const umin = Math.min(V0[a * 3 + u], V0[b * 3 + u], V0[c * 3 + u]), umax = Math.max(V0[a * 3 + u], V0[b * 3 + u], V0[c * 3 + u]);
        const wmin = Math.min(V0[a * 3 + w], V0[b * 3 + w], V0[c * 3 + w]), wmax = Math.max(V0[a * 3 + w], V0[b * 3 + w], V0[c * 3 + w]);
        cand.push([(xa + xb + xc) / 3, f, umin, umax, wmin, wmax, (umax - umin) * (wmax - wmin)]);
      }
      if (cand.length < 2) continue;
      cand.sort((p1, p2) => p1[0] - p2[0]);
      const gp = new Int32Array(cand.length); for (let i = 0; i < cand.length; i++) gp[i] = i;
      const gf = (x) => { while (gp[x] !== x) { gp[x] = gp[gp[x]]; x = gp[x]; } return x; };
      let joined = false;
      for (let i = 0; i < cand.length; i++) {
        const A = cand[i];
        for (let j = i + 1; j < cand.length && cand[j][0] - A[0] <= flushTol; j++) {
          const B = cand[j];
          if (comp[A[1]] === comp[B[1]]) continue;
          if (A[3] <= B[2] || B[3] <= A[2] || A[5] <= B[4] || B[5] <= A[4]) continue;   // no overlap across the plane
          const ra = gf(i), rb = gf(j); if (ra !== rb) { gp[rb] = ra; joined = true; }
        }
      }
      if (!joined) continue;
      const groups = new Map();
      for (let i = 0; i < cand.length; i++) { const r = gf(i); let g = groups.get(r); if (!g) groups.set(r, g = []); g.push(i); }
      for (const g of groups.values()) {
        if (g.length < 2) continue;
        // the common plane is the value of the largest face in the contact
        let best = g[0]; for (const i of g) if (cand[i][6] > cand[best][6]) best = i;
        const x = cand[best][0];
        for (const i of g) for (let k = 0; k < 3; k++) { const v = F0[cand[i][1] * 3 + k]; if (VS[v * 3 + axis] !== x) { VS[v * 3 + axis] = x; stats.snappedToFlush = (stats.snappedToFlush || 0) + 1; } }
      }
    }
  }

  /* ---- 1. integer grid: |coordinate| / q < 2^23, so every product of grid differences is exact in a double ---- */
  const q = Math.pow(2, Math.ceil(Math.log2(maxAbs || 1)) - 23);
  const QI = new Float64Array(nv0 * 3); for (let i = 0; i < nv0 * 3; i++) QI[i] = Math.round(VS[i] / q);
  // exact points: homogeneous BigInt (x, y, z, w), w > 0, reduced; original vertices keep their index with w = 1
  const PX = [], PY = [], PZ = [], PW = []; let DA = new Float64Array(Math.max(64, nv0 * 6)); let np = 0;
  const gcd = (a, b) => { if (a < 0n) a = -a; if (b < 0n) b = -b; while (b) { const t = a % b; a = b; b = t; } return a; };
  let PU = new Uint8Array(Math.max(64, nv0 * 2));   // 1 where w = 1 (the approximate coordinates are then exact)
  const pushPoint = (x, y, z, w) => {
    if ((np + 1) * 3 > DA.length) { const t = new Float64Array(DA.length * 2); t.set(DA); DA = t; }
    if (np + 1 > PU.length) { const t = new Uint8Array(PU.length * 2); t.set(PU); PU = t; }
    PU[np] = w === 1n ? 1 : 0;
    PX.push(x); PY.push(y); PZ.push(z); PW.push(w);
    DA[np * 3] = Number(x) / Number(w); DA[np * 3 + 1] = Number(y) / Number(w); DA[np * 3 + 2] = Number(z) / Number(w);
    return np++;
  };
  for (let v = 0; v < nv0; v++) pushPoint(Bg(QI[v * 3]), Bg(QI[v * 3 + 1]), Bg(QI[v * 3 + 2]), 1n);
  // pkey: the exact points by value (reduced x, y, z, w). A hash table on the approximate coordinates (a function of
  // the reduced values, so equal points share a slot chain) holding point ids; a hit is confirmed exactly.
  const pkNaN = new Map();
  let pkSize = nextPow2(Math.max(64, nv0 * 2)), pkMask = pkSize - 1, pkTab = new Int32Array(pkSize).fill(-1), pkCount = 0;
  const f64 = new Float64Array(1), u32 = new Uint32Array(f64.buffer);
  const dblHash = (x) => { f64[0] = x; return Math.imul(u32[0] ^ Math.imul(u32[1], 0x85EBCA6B), 0xC2B2AE35); };
  const pkSlot = (ax, ay, az) => mix3(dblHash(ax), dblHash(ay), dblHash(az)) & pkMask;
  const pkInsert = (id) => {
    if ((pkCount + 1) * 2 > pkSize) {
      const old = pkTab; pkSize *= 2; pkMask = pkSize - 1; pkTab = new Int32Array(pkSize).fill(-1);
      for (let i = 0; i < old.length; i++) { const t = old[i]; if (t < 0) continue; let h = pkSlot(DA[t * 3], DA[t * 3 + 1], DA[t * 3 + 2]); while (pkTab[h] >= 0) h = (h + 1) & pkMask; pkTab[h] = t; }
    }
    let h = pkSlot(DA[id * 3], DA[id * 3 + 1], DA[id * 3 + 2]); while (pkTab[h] >= 0) h = (h + 1) & pkMask; pkTab[h] = id; pkCount++;
  };
  // the id of the point (x, y, z, w) with approximate coordinates (ax, ay, az), or -1
  const pkFind = (x, y, z, w, ax, ay, az) => {
    let h = pkSlot(ax, ay, az);
    while (true) {
      const t = pkTab[h]; if (t < 0) return -1;
      if (DA[t * 3] === ax && DA[t * 3 + 1] === ay && DA[t * 3 + 2] === az && PX[t] === x && PY[t] === y && PZ[t] === z && PW[t] === w) return t;
      h = (h + 1) & pkMask;
    }
  };
  {
    const used = new Uint8Array(nv0); for (let i = 0; i < nf0 * 3; i++) used[F0[i]] = 1;
    for (let v = 0; v < nv0; v++) if (used[v] && pkFind(PX[v], PY[v], PZ[v], 1n, DA[v * 3], DA[v * 3 + 1], DA[v * 3 + 2]) < 0) pkInsert(v);
  }
  const addExact = (x, y, z, w) => {
    if (w < 0n) { x = -x; y = -y; z = -z; w = -w; }
    // gcd of all four (stops as soon as it is 1: the same value as gcd(gcd(x, y), gcd(z, w)))
    let g = gcd(w, x); if (g !== 1n) { g = gcd(g, y); if (g !== 1n) g = gcd(g, z); }
    if (g > 1n) { x /= g; y /= g; z /= g; w /= g; }
    const nw = Number(w), ax = Number(x) / nw, ay = Number(y) / nw, az = Number(z) / nw;
    if (ax !== ax || ay !== ay || az !== az) {   // never for a real point (w > 0); kept by value all the same
      const key = x + ',' + y + ',' + z + ',' + w;
      let id = pkNaN.get(key); if (id !== undefined) return id;
      id = pushPoint(x, y, z, w); pkNaN.set(key, id); return id;
    }
    let id = pkFind(x, y, z, w, ax, ay, az); if (id >= 0) return id;
    id = pushPoint(x, y, z, w); pkInsert(id); return id;
  };
  // exact planes: normal from grid coordinates is exact in doubles (|component| < 2^49)
  const N = new Float64Array(nf0 * 3), KAX = new Uint8Array(nf0);
  for (let f = 0; f < nf0; f++) {
    const a = F0[f * 3] * 3, b = F0[f * 3 + 1] * 3, c = F0[f * 3 + 2] * 3;
    const ux = QI[b] - QI[a], uy = QI[b + 1] - QI[a + 1], uz = QI[b + 2] - QI[a + 2], vx = QI[c] - QI[a], vy = QI[c + 1] - QI[a + 1], vz = QI[c + 2] - QI[a + 2];
    const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    N[f * 3] = nx; N[f * 3 + 1] = ny; N[f * 3 + 2] = nz;
    if (!nx && !ny && !nz) dead0[f] = 1;
    const ax = Math.abs(nx), ay = Math.abs(ny), az = Math.abs(nz); KAX[f] = ax >= ay && ax >= az ? 0 : ay >= az ? 1 : 2;
  }
  for (let f = 0; f < nf0; f++) { const a = F0[f * 3], b = F0[f * 3 + 1], c = F0[f * 3 + 2]; if (a === b || b === c || a === c) dead0[f] = 1; }
  // exact n_f . (v - a_f) for an original vertex v, and its sign (double first, BigInt when too close to call)
  const planeBig = (v, f) => {
    const a = F0[f * 3] * 3;
    // all three products and their sums are integers below 2^53 (so exact in doubles) when the sum of magnitudes is
    const p0 = N[f * 3] * (QI[v * 3] - QI[a]), p1 = N[f * 3 + 1] * (QI[v * 3 + 1] - QI[a + 1]), p2 = N[f * 3 + 2] * (QI[v * 3 + 2] - QI[a + 2]);
    if (Math.abs(p0) + Math.abs(p1) + Math.abs(p2) < 9007199254740992) return Bg(p0 + p1 + p2);
    return Bg(N[f * 3]) * Bg(QI[v * 3] - QI[a]) + Bg(N[f * 3 + 1]) * Bg(QI[v * 3 + 1] - QI[a + 1]) + Bg(N[f * 3 + 2]) * Bg(QI[v * 3 + 2] - QI[a + 2]);
  };
  // the exact plane value as a double when it is exact (see planeBig), else NaN
  const planeD = (v, f) => {
    const a = F0[f * 3] * 3;
    const p0 = N[f * 3] * (QI[v * 3] - QI[a]), p1 = N[f * 3 + 1] * (QI[v * 3 + 1] - QI[a + 1]), p2 = N[f * 3 + 2] * (QI[v * 3 + 2] - QI[a + 2]);
    return Math.abs(p0) + Math.abs(p1) + Math.abs(p2) < 9007199254740992 ? p0 + p1 + p2 : NaN;
  };
  const planeSign = (v, f) => {
    const a = F0[f * 3] * 3;
    const p0 = N[f * 3] * (QI[v * 3] - QI[a]), p1 = N[f * 3 + 1] * (QI[v * 3 + 1] - QI[a + 1]), p2 = N[f * 3 + 2] * (QI[v * 3 + 2] - QI[a + 2]);
    const val = p0 + p1 + p2, bound = (Math.abs(p0) + Math.abs(p1) + Math.abs(p2)) * 5e-16;
    if (val > bound) return 1; if (val < -bound) return -1;
    const e = planeBig(v, f); return e > 0n ? 1 : e < 0n ? -1 : 0;
  };
  // the point where original edge (u,w) crosses the plane of face f (u and w strictly on opposite sides, or one on it)
  const epCache = new IntTripleMap();
  const edgePlane = (u, w, f) => {
    if (u > w) { const t = u; u = w; w = t; }
    let id = epCache.get(u, w, f); if (id >= 0) return id;
    const du = planeBig(u, f), dw = planeBig(w, f), W = du - dw;
    id = addExact(PX[w] * du - PX[u] * dw, PY[w] * du - PY[u] * dw, PZ[w] * du - PZ[u] * dw, W);
    epCache.set(u, w, f, id); return id;
  };
  // exact 2D orientation of three points in the projection that drops axis k (scaled by positive factors)
  const coordU = (k) => (k + 1) % 3, coordW = (k) => (k + 2) % 3;
  const PA = [PX, PY, PZ];
  const orientBig = (k, p, q2, r) => {
    const U = PA[coordU(k)], W = PA[coordW(k)];
    const pw = PW[p], qw = PW[q2], rw = PW[r];
    return (U[q2] * pw - U[p] * qw) * (W[r] * pw - W[p] * rw) - (W[q2] * pw - W[p] * qw) * (U[r] * pw - U[p] * rw);
  };
  const orientSign = (k, p, q2, r) => {
    const u = coordU(k), w = coordW(k);
    const pu = DA[p * 3 + u], pv = DA[p * 3 + w], qu = DA[q2 * 3 + u], qv = DA[q2 * 3 + w], ru = DA[r * 3 + u], rv = DA[r * 3 + w];
    const a = (qu - pu) * (rv - pv), b = (qv - pv) * (ru - pu), val = a - b;
    const M = Math.max(Math.abs(pu), Math.abs(pv), Math.abs(qu), Math.abs(qv), Math.abs(ru), Math.abs(rv), 1);
    const bound = 1e-13 * M * (Math.abs(qu - pu) + Math.abs(qv - pv) + Math.abs(ru - pu) + Math.abs(rv - pv)) + 1e-13 * (Math.abs(a) + Math.abs(b));
    if (val > bound) return 1; if (val < -bound) return -1;
    // three points with w = 1 and integer coordinates below 2^24: every operation above was exact
    if (PU[p] & PU[q2] & PU[r] && M <= 16777216) return val > 0 ? 1 : val < 0 ? -1 : 0;
    const e = orientBig(k, p, q2, r); return e > 0n ? 1 : e < 0n ? -1 : 0;
  };
  // p strictly between a and b on the (exactly collinear) segment a-b
  const between = (k, a, b, p) => {
    const U = PA[coordU(k)], W = PA[coordW(k)];
    const aw = PW[a], bw = PW[b], pw = PW[p];
    const du = U[b] * aw - U[a] * bw, dv = W[b] * aw - W[a] * bw;           // (b - a) * aw * bw
    const eu = U[p] * aw - U[a] * pw, ev = W[p] * aw - W[a] * pw;           // (p - a) * aw * pw
    const fu = U[p] * bw - U[b] * pw, fv = W[p] * bw - W[b] * pw;           // (p - b) * bw * pw
    return eu * du + ev * dv > 0n && fu * du + fv * dv < 0n;
  };
  const onSegment = (k, a, b, p) => p !== a && p !== b && orientSign(k, a, b, p) === 0 && between(k, a, b, p);
  // exact order of points along a segment a->b (for sorting cut pieces)
  const param = (a, b, p) => { const dx = DA[b * 3] - DA[a * 3], dy = DA[b * 3 + 1] - DA[a * 3 + 1], dz = DA[b * 3 + 2] - DA[a * 3 + 2]; return ((DA[p * 3] - DA[a * 3]) * dx + (DA[p * 3 + 1] - DA[a * 3 + 1]) * dy + (DA[p * 3 + 2] - DA[a * 3 + 2]) * dz) / (dx * dx + dy * dy + dz * dz || 1); };
  const sortAlong = (a, b, pts) => {
    const k = (() => { const dx = Math.abs(DA[b * 3] - DA[a * 3]), dy = Math.abs(DA[b * 3 + 1] - DA[a * 3 + 1]), dz = Math.abs(DA[b * 3 + 2] - DA[a * 3 + 2]); return dx >= dy && dx >= dz ? 0 : dy >= dz ? 1 : 2; })();
    const A = PA[k], dir = (A[b] * PW[a] - A[a] * PW[b]) > 0n ? 1 : -1;
    return pts.map((p) => [p, param(a, b, p)]).sort((x, y) => {
      if (Math.abs(x[1] - y[1]) > 1e-9) return x[1] - y[1];
      const c = A[x[0]] * PW[y[0]] - A[y[0]] * PW[x[0]]; return c === 0n ? 0 : (c > 0n ? dir : -dir);
    }).map((x) => x[0]);
  };

  /* ---- 2. cut segments of every crossing pair ---- */
  const segs = [], segOther = [], faceSegs = new Map(), coplanar = new Map();
  const pushFaceSeg = (f, s) => { let a = faceSegs.get(f); if (!a) faceSegs.set(f, a = []); a.push(s); };
  const addSeg = (p, q2, f, g, other) => { const s = segs.length / 4; segs.push(p, q2, f, g); segOther.push(other === undefined ? g : other); pushFaceSeg(f, s); if (g >= 0) pushFaceSeg(g, s); return s; };
  const ratLess = (n1, d1, n2, d2) => n1 * d2 < n2 * d1;  // d > 0
  // clip the segment A-B (lying in the plane of face h) against h's triangle; ends on h's edges are named by edgeAt
  const clip = (h, A, B, edgeAt) => {
    const k = KAX[h], hs = [F0[h * 3], F0[h * 3 + 1], F0[h * 3 + 2]];
    const sgn = orientSign(k, hs[0], hs[1], hs[2]); if (!sgn) return null;
    let t0n = 0n, t0d = 1n, t1n = 1n, t1d = 1n, e0 = -1, e1 = -1;
    for (let i = 0; i < 3; i++) {
      const a = hs[i], b = hs[i === 2 ? 0 : i + 1];
      const sA = orientSign(k, a, b, A) * sgn, sB = orientSign(k, a, b, B) * sgn;
      if (sA < 0 && sB < 0) return null;
      if (sA >= 0 && sB >= 0) continue;
      // exact parameter of the crossing along A->B: oA*BW / (oA*BW - oB*AW) with the true orientations
      const oA = orientBig(k, a, b, A) * Bg(sgn), oB = orientBig(k, a, b, B) * Bg(sgn);
      let n = oA * PW[B], d = oA * PW[B] - oB * PW[A]; if (d < 0n) { n = -n; d = -d; }
      if (sA < 0) { if (ratLess(t0n, t0d, n, d)) { t0n = n; t0d = d; e0 = i; } }
      else if (ratLess(n, d, t1n, t1d)) { t1n = n; t1d = d; e1 = i; }
    }
    if (!ratLess(t0n, t0d, t1n, t1d)) return null;
    const P = e0 < 0 ? A : edgeAt(hs[e0], hs[e0 === 2 ? 0 : e0 + 1], t0n, t0d);
    const Q = e1 < 0 ? B : edgeAt(hs[e1], hs[e1 === 2 ? 0 : e1 + 1], t1n, t1d);
    return P === Q ? null : [P, Q];
  };
  // point at parameter t = n/d along A->B (exact)
  const lerpExact = (A, B, n, d) => {
    const aw = PW[A], bw = PW[B];
    return addExact(PX[A] * bw * (d - n) + PX[B] * aw * n, PY[A] * bw * (d - n) + PY[B] * aw * n, PZ[A] * bw * (d - n) + PZ[B] * aw * n, aw * bw * d);
  };
  function coplanarPair(f, g) {
    const k = KAX[f], fv = [F0[f * 3], F0[f * 3 + 1], F0[f * 3 + 2]], gv = [F0[g * 3], F0[g * 3 + 1], F0[g * 3 + 2]];
    const sf = orientSign(k, fv[0], fv[1], fv[2]), sg = orientSign(k, gv[0], gv[1], gv[2]);
    if (!sf || !sg) return;
    const separated = (A, sa, B) => { for (let i = 0; i < 3; i++) { const a = A[i], b = A[i === 2 ? 0 : i + 1]; if (B.every((p) => sa * orientSign(k, a, b, p) <= 0)) return true; } return false; };
    if (separated(fv, sf, gv) || separated(gv, sg, fv)) return;
    stats.coplanarPairs++;
    let l = coplanar.get(f); if (!l) coplanar.set(f, l = []); l.push(g);
    l = coplanar.get(g); if (!l) coplanar.set(g, l = []); l.push(f);
    // each face is cut along the other's edges; ends on the host's edges are exact edge-edge crossings
    for (const [host, other, otherFace] of [[f, gv, g], [g, fv, f]]) {
      for (let e = 0; e < 3; e++) {
        const A = other[e], B = other[e === 2 ? 0 : e + 1];
        const r = clip(host, A, B, (a, b, n, d) => lerpExact(A, B, n, d));
        if (r) addSeg(r[0], r[1], host, -1, otherFace);
      }
    }
  }
  // For the pair (f, g) of the loop below: true when f and g share exactly one vertex v, v is f's only vertex on g's
  // plane, the other two (u, w) lie strictly on opposite sides of it, and the point X where u-w crosses the plane is
  // strictly outside one of g's two edge lines through v. Then clip(g, v, X) returns null: v is on both lines, so a
  // crossing of either is at the parameter 0 and leaves an empty interval. orient(a, b, X) is affine in X, and
  // X = (du w - dw u) / (du - dw) with du, dw the plane values of u and w: its sign is that of
  // (du orient(a, b, w) - dw orient(a, b, u)) times that of du (du and dw have opposite signs). Exact: the
  // orientations of original vertices are exact in doubles, the products are decided by a float filter with a wide
  // margin, and BigInt is used when it cannot decide.
  const sharedCornerMiss = (fa, sf, g) => {
    let iv = -1;
    for (let i = 0; i < 3; i++) if (sf[i] === 0) { if (iv >= 0) return false; iv = i; }
    if (iv < 0) return false;
    const v = fa[iv], u = fa[iv === 2 ? 0 : iv + 1], w = fa[iv === 0 ? 2 : iv - 1];
    if (sf[iv === 2 ? 0 : iv + 1] * sf[iv === 0 ? 2 : iv - 1] >= 0) return false;
    const h0 = F0[g * 3], h1 = F0[g * 3 + 1], h2 = F0[g * 3 + 2];
    if (v !== h0 && v !== h1 && v !== h2) return false;
    if (u === h0 || u === h1 || u === h2 || w === h0 || w === h1 || w === h2) return false;
    const k = KAX[g], sgn = orientSign(k, h0, h1, h2);
    if (!sgn) return true;
    const U = coordU(k), Wd = coordW(k);
    let du = planeD(u, g), dw = planeD(w, g), bu = null, bw = null;
    if (du !== du) { bu = planeBig(u, g); du = Number(bu); }
    if (dw !== dw) { bw = planeBig(w, g); dw = Number(bw); }
    const sdu = du > 0 ? 1 : -1;
    for (let e = 0; e < 3; e++) {
      const a = e === 0 ? h0 : e === 1 ? h1 : h2, b = e === 0 ? h1 : e === 1 ? h2 : h0;
      if (a !== v && b !== v) continue;
      const bU = QI[b * 3 + U] - QI[a * 3 + U], bW = QI[b * 3 + Wd] - QI[a * 3 + Wd];
      const ou = bU * (QI[u * 3 + Wd] - QI[a * 3 + Wd]) - bW * (QI[u * 3 + U] - QI[a * 3 + U]);
      const ow = bU * (QI[w * 3 + Wd] - QI[a * 3 + Wd]) - bW * (QI[w * 3 + U] - QI[a * 3 + U]);
      const p1 = du * ow, p2 = dw * ou, val = p1 - p2, bound = 1e-14 * (Math.abs(p1) + Math.abs(p2));
      let sv;
      if (val > bound) sv = 1; else if (val < -bound) sv = -1;
      else {
        if (bu === null) bu = planeBig(u, g); if (bw === null) bw = planeBig(w, g);
        const x = bu * Bg(ow) - bw * Bg(ou); sv = x > 0n ? 1 : x < 0n ? -1 : 0;
      }
      if (sv * sdu * sgn < 0) return true;
    }
    return false;
  };
  tm.prep = Math.round(now() - T0);
  const selfCross = new Map(); stats.selfCrossingFaces = [];
  forEachOverlappingPair({ nf: nf0, nv: nv0, F: F0, V: VS, dead: dead0 }, (f, g) => {
    budget('pairs', 1023);
    const fa = [F0[f * 3], F0[f * 3 + 1], F0[f * 3 + 2]];
    const sf = [planeSign(fa[0], g), planeSign(fa[1], g), planeSign(fa[2], g)];
    if ((sf[0] > 0 && sf[1] > 0 && sf[2] > 0) || (sf[0] < 0 && sf[1] < 0 && sf[2] < 0)) return;
    if (!sf[0] && !sf[1] && !sf[2]) { coplanarPair(f, g); return; }
    const ga = [F0[g * 3], F0[g * 3 + 1], F0[g * 3 + 2]];
    if (api._flushDbg) {
      const nearPlane = (tv, h) => { const nl = Math.hypot(N[h * 3], N[h * 3 + 1], N[h * 3 + 2]) || 1; return tv.every((v) => Math.abs(Number(planeBig(v, h))) / nl <= 4 * weldTol / q); };
      if (nearPlane(fa, g) && nearPlane(ga, f)) api._flushDbg.push([f, g, comp[f], comp[g]]);
    }
    const sg = [planeSign(ga[0], f), planeSign(ga[1], f), planeSign(ga[2], f)];
    if ((sg[0] > 0 && sg[1] > 0 && sg[2] > 0) || (sg[0] < 0 && sg[1] < 0 && sg[2] < 0)) return;
    // a pair sharing one vertex v, with f's other two vertices on opposite sides of g's plane: the chord is v-X (X on
    // f's far edge) and the cut is empty when X lies outside g's corner at v (then the clip below returns nothing).
    // That is decided without making X.
    if (sharedCornerMiss(fa, sf, g)) return;
    // where f meets g's plane: its vertices on the plane and its edges that cross it
    const ends = [];
    for (let i = 0; i < 3; i++) if (!sf[i]) ends.push(fa[i]);
    for (let i = 0; i < 3; i++) { const j = i === 2 ? 0 : i + 1; if (sf[i] * sf[j] < 0) ends.push(edgePlane(fa[i], fa[j], g)); }
    if (ends.length !== 2 || ends[0] === ends[1]) return;
    // the cut is the part of that chord inside g; a clip at g's edge ends where that edge crosses f's plane
    const r = clip(g, ends[0], ends[1], (a, b) => {
      const sa = planeSign(a, f), sb = planeSign(b, f);
      if (!sa) return a; if (!sb) return b;
      return edgePlane(a, b, f);
    });
    if (!r) return;
    addSeg(r[0], r[1], f, g);
    if (++stats.intersectingPairs > maxPairs) throw { mergeBudget: 'size', phase: 'pairs', stats };
    // a part that crosses itself: its signed volume counts the overlap twice (one face of it is remembered)
    if (comp[f] === comp[g] && !selfCross.has(comp[f])) selfCross.set(comp[f], f);
  }, 0, (f, g) => {
    let shared = 0;
    for (let i = 0; i < 3; i++) { const a = F0[f * 3 + i]; if (a === F0[g * 3] || a === F0[g * 3 + 1] || a === F0[g * 3 + 2]) shared++; }
    return shared === 1;
  });
  tm.pairs = Math.round(now() - T0);
  stats.selfCrossingFaces = [...selfCross.values()];
  let splitSet = new Set();
  if (!segs.length && !coplanar.size) return classifyAndBuild(new Map(), new Set());

  /* ---- 3. crossings of cuts inside a face, points on cuts and points on edges: all exact, all shared ---- */
  const nseg = segs.length / 4;
  const splits = []; for (let s = 0; s < nseg; s++) splits.push(new Set());
  const edgeKey = (a, b) => a < b ? a * nv0 + b : b * nv0 + a;
  const edgePts = new Map();
  const regEdge = (a, b, p) => { const ek = edgeKey(a, b); let s = edgePts.get(ek); if (!s) edgePts.set(ek, s = new Set()); if (s.has(p)) return false; s.add(p); return true; };
  const segPoints = (s) => [segs[s * 4], segs[s * 4 + 1], ...splits[s]];
  for (let round = 0; round < 12; round++) {
    let changed = 0;
    for (const [T, list] of faceSegs) {
      budget('points', 15);
      const k = KAX[T], c = [F0[T * 3], F0[T * 3 + 1], F0[T * 3 + 2]];
      // a face crossed by many cuts: cuts and points are binned on a grid in the face's projection (approximate
      // coordinates with a margin), and only neighbours are tested exactly
      const U = coordU(k), Wd = coordW(k), many = list.length > 32 && !opts.noBins;
      let G = 1, u0 = 0, w0 = 0, cu = 1, cw = 1;
      const box = many ? new Float64Array(list.length * 4) : null;
      if (many) {
        let u1 = -Infinity, w1 = -Infinity; u0 = Infinity; w0 = Infinity;
        const pad = 1e-3;   // grid units: far above the rounding of the approximate coordinates
        for (let i = 0; i < list.length; i++) {
          const a = segs[list[i] * 4], b = segs[list[i] * 4 + 1];
          const ua = DA[a * 3 + U], ub = DA[b * 3 + U], wa = DA[a * 3 + Wd], wb = DA[b * 3 + Wd];
          box[i * 4] = Math.min(ua, ub) - pad; box[i * 4 + 1] = Math.max(ua, ub) + pad; box[i * 4 + 2] = Math.min(wa, wb) - pad; box[i * 4 + 3] = Math.max(wa, wb) + pad;
          if (box[i * 4] < u0) u0 = box[i * 4]; if (box[i * 4 + 1] > u1) u1 = box[i * 4 + 1]; if (box[i * 4 + 2] < w0) w0 = box[i * 4 + 2]; if (box[i * 4 + 3] > w1) w1 = box[i * 4 + 3];
        }
        G = Math.max(1, Math.min(256, Math.ceil(Math.sqrt(list.length))));
        cu = (u1 - u0) / G || 1; cw = (w1 - w0) / G || 1;
      }
      const cellU = (x) => { const i = Math.floor((x - u0) / cu); return i < 0 ? 0 : i >= G ? G - 1 : i; };
      const cellW = (x) => { const i = Math.floor((x - w0) / cw); return i < 0 ? 0 : i >= G ? G - 1 : i; };
      const cross2 = (s1, s2) => {
        const a = segs[s1 * 4], b = segs[s1 * 4 + 1], cc = segs[s2 * 4], d = segs[s2 * 4 + 1];
        if (a === cc || a === d || b === cc || b === d) return;
        const oc = orientSign(k, a, b, cc), od = orientSign(k, a, b, d);
        if (!(oc * od < 0)) return;
        const oa = orientSign(k, cc, d, a), ob = orientSign(k, cc, d, b);
        if (!(oa * ob < 0)) return;
        // exact crossing along c->d
        const Oc = orientBig(k, a, b, cc), Od = orientBig(k, a, b, d);
        let n = Oc * PW[d], den = Oc * PW[d] - Od * PW[cc]; if (den < 0n) { n = -n; den = -den; }
        const X = lerpExact(cc, d, n, den);
        stats.triplePoints++;
        if (!splits[s1].has(X)) { splits[s1].add(X); changed++; }
        if (!splits[s2].has(X)) { splits[s2].add(X); changed++; }
      };
      // crossings of two cuts (the cuts do not change between rounds, so they are found in the first one)
      if (round === 0) {
        if (!many) { for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) cross2(list[i], list[j]); }
        else {
          const cells = new Map();
          for (let i = 0; i < list.length; i++) for (let x = cellU(box[i * 4]); x <= cellU(box[i * 4 + 1]); x++) for (let y = cellW(box[i * 4 + 2]); y <= cellW(box[i * 4 + 3]); y++) { const key = x * G + y; let l = cells.get(key); if (!l) cells.set(key, l = []); l.push(i); }
          for (const [key, l] of cells) for (let x = 0; x < l.length; x++) for (let y = x + 1; y < l.length; y++) {
            const i = l[x], j = l[y];
            if (box[i * 4] > box[j * 4 + 1] || box[j * 4] > box[i * 4 + 1] || box[i * 4 + 2] > box[j * 4 + 3] || box[j * 4 + 2] > box[i * 4 + 3]) continue;
            // a pair is tested only in the cell holding the low corner of the overlap of its boxes
            if (cellU(Math.max(box[i * 4], box[j * 4])) * G + cellW(Math.max(box[i * 4 + 2], box[j * 4 + 2])) !== key) continue;
            cross2(list[i], list[j]);
          }
        }
      }
      // every point of this face that lies on one of its cuts or on one of its edges
      const pts = new Set(c);
      for (let e = 0; e < 3; e++) { const set = edgePts.get(edgeKey(c[e], c[e === 2 ? 0 : e + 1])); if (set) for (const x of set) pts.add(x); }
      for (const s of list) for (const x of segPoints(s)) pts.add(x);
      if (!many) {
        for (const s of list) {
          const a = segs[s * 4], b = segs[s * 4 + 1];
          for (const p of pts) if (!splits[s].has(p) && onSegment(k, a, b, p)) { splits[s].add(p); changed++; }
        }
      } else {
        const pc = new Map();
        for (const p of pts) { const key = cellU(DA[p * 3 + U]) * G + cellW(DA[p * 3 + Wd]); let l = pc.get(key); if (!l) pc.set(key, l = []); l.push(p); }
        for (let i = 0; i < list.length; i++) {
          const s = list[i], a = segs[s * 4], b = segs[s * 4 + 1];
          for (let x = cellU(box[i * 4]); x <= cellU(box[i * 4 + 1]); x++) for (let y = cellW(box[i * 4 + 2]); y <= cellW(box[i * 4 + 3]); y++) {
            const l = pc.get(x * G + y); if (!l) continue;
            for (const p of l) {
              const pu = DA[p * 3 + U], pw = DA[p * 3 + Wd];
              if (pu < box[i * 4] || pu > box[i * 4 + 1] || pw < box[i * 4 + 2] || pw > box[i * 4 + 3]) continue;
              if (!splits[s].has(p) && onSegment(k, a, b, p)) { splits[s].add(p); changed++; }
            }
          }
        }
      }
      for (const p of pts) {
        if (p === c[0] || p === c[1] || p === c[2]) continue;
        for (let e = 0; e < 3; e++) { const a = c[e], b = c[e === 2 ? 0 : e + 1]; if (onSegment(k, a, b, p) && regEdge(a, b, p)) changed++; }
      }
    }
    if (!changed) break;
  }
  splitSet = new Set(faceSegs.keys());
  tm.points = Math.round(now() - T0);
  const topo0 = buildTopology({ nf: nf0, F: F0, dead: dead0 });
  for (const ek of edgePts.keys()) {
    const u = Math.floor(ek / nv0), w = ek - u * nv0; const e = topo0.findEdge(u, w); if (e < 0) continue;
    for (let s = topo0.eFirst[e]; s >= 0; s = topo0.sNext[s]) splitSet.add((s / 3) | 0);
  }

  /* ---- 4. triangulate every affected face along its cuts ---- */
  const curve = new Set(), results = new Map();
  const cdtMin = opts.cdtMinPoints >= 0 ? opts.cdtMinPoints : 40;
  for (const T of splitSet) {
    budget('split', 15);
    if (dead0[T]) continue;
    const tris = splitFace(T);
    if (tris) { results.set(T, tris); stats.splitFaces++; } else stats.failedFaces++;
  }
  function splitFace(T) {
    const k = KAX[T], c = [F0[T * 3], F0[T * 3 + 1], F0[T * 3 + 2]];
    const ids = [], idx = new Map();
    const addP = (id) => { let i = idx.get(id); if (i === undefined) { i = ids.length; ids.push(id); idx.set(id, i); } return i; };
    c.forEach(addP);
    const cons = [], seen = new Set();
    const addCon = (a, b, interior) => { if (a === b) return; const key = a < b ? a + ',' + b : b + ',' + a; if (seen.has(key)) return; seen.add(key); cons.push([addP(a), addP(b), interior]); };
    const bnd = new Set();
    for (let e = 0; e < 3; e++) {
      const a = c[e], b = c[e === 2 ? 0 : e + 1];
      const set = edgePts.get(edgeKey(a, b));
      const chain = [a, ...(set ? sortAlong(a, b, [...set]) : []), b];
      for (let i = 0; i + 1 < chain.length; i++) { addCon(chain[i], chain[i + 1], false); bnd.add(chain[i] < chain[i + 1] ? chain[i] + ',' + chain[i + 1] : chain[i + 1] + ',' + chain[i]); }
    }
    for (const s of faceSegs.get(T) || []) {
      const a = segs[s * 4], b = segs[s * 4 + 1];
      const chain = [a, ...sortAlong(a, b, [...splits[s]].filter((p) => p !== a && p !== b)), b];
      for (let i = 0; i + 1 < chain.length; i++) {
        const x = chain[i], y = chain[i + 1];
        if (bnd.has(x < y ? x + ',' + y : y + ',' + x)) continue; // lies along the outline
        // a piece whose ends are on the same edge runs along that edge
        let along = false;
        for (let e = 0; e < 3 && !along; e++) { const ea = c[e], eb = c[e === 2 ? 0 : e + 1]; if ((x === ea || x === eb || onSegment(k, ea, eb, x)) && (y === ea || y === eb || onSegment(k, ea, eb, y))) along = true; }
        if (!along) addCon(x, y, true);
      }
    }
    const n = ids.length;
    let tris = null;
    // the greedy triangulation costs n^3: a face crossed by many cuts (a plate under lettering) gets a constrained Delaunay
    // triangulation instead
    if (n > cdtMin) {
      const U = coordU(k), Wd = coordW(k), xy = new Float64Array(n * 2);
      for (let i = 0; i < n; i++) { xy[i * 2] = DA[ids[i] * 3 + U]; xy[i * 2 + 1] = DA[ids[i] * 3 + Wd]; }
      const why = {};
      tris = cdtTriangulate(n, (i, j, l) => orientSign(k, ids[i], ids[j], ids[l]), xy, cons, why);
      if (!tris) failWhy('cdt: ' + why.reason); else stats.cdtFaces = (stats.cdtFaces || 0) + 1;
    }
    if (!tris && n <= Math.max(cdtMin, 150)) tris = exactTriangulate(k, ids, cons);
    if (!tris) return failWhy('triangulation');
    const sg = orientSign(k, c[0], c[1], c[2]);
    const out = [];
    for (let t = 0; t < tris.length; t += 3) {
      let a = ids[tris[t]], b = ids[tris[t + 1]], cc = ids[tris[t + 2]];
      if (orientSign(k, a, b, cc) !== sg) { const x = b; b = cc; cc = x; }
      out.push(a, b, cc);
    }
    for (const [i, j, interior] of cons) if (interior) curve.add(ids[i] < ids[j] ? ids[i] + ',' + ids[j] : ids[j] + ',' + ids[i]);
    if (api._mergeFull) (api._mergeFull.pieces || (api._mergeFull.pieces = [])).push([T, cons.filter((x) => x[2]).map((x) => [ids[x[0]], ids[x[1]]])]);
    return out;
  }
  // greedy constrained triangulation with exact predicates: constraints first, then the shortest edges that cross
  // nothing and pass through no point; the faces of the resulting maximal planar graph are the triangles
  function exactTriangulate(k, ids, cons) {
    const n = ids.length;
    // the same orientations are asked many times: each ordered triple is computed once
    const memo = n <= 160 ? new Int8Array(n * n * n) : null;
    const o = memo ? (i, j, l) => { const key = (i * n + j) * n + l; let r = memo[key]; if (r === 0) { r = orientSign(k, ids[i], ids[j], ids[l]) + 2; memo[key] = r; } return r - 2; } : (i, j, l) => orientSign(k, ids[i], ids[j], ids[l]);
    const accSet = new Set(), acc = [], adj = [];
    for (let i = 0; i < n; i++) adj.push(new Set());
    const add = (i, j) => { const key = i < j ? i * n + j : j * n + i; if (accSet.has(key)) return; accSet.add(key); acc.push(i, j); adj[i].add(j); adj[j].add(i); };
    const crosses = (a, b, c2, d) => {
      if (a === c2 || a === d || b === c2 || b === d) return false;
      const o1 = o(a, b, c2), o2 = o(a, b, d); if (!(o1 * o2 < 0)) return false;
      const o3 = o(c2, d, a), o4 = o(c2, d, b); return o3 * o4 < 0;
    };
    const through = (a, b) => { for (let m = 0; m < n; m++) if (m !== a && m !== b && ids[m] !== ids[a] && ids[m] !== ids[b] && o(a, b, m) === 0 && between(k, ids[a], ids[b], ids[m])) return true; return false; };
    for (const [i, j] of cons) { if (through(i, j)) return null; add(i, j); }
    for (let p = 0; p < acc.length; p += 2) for (let r = p + 2; r < acc.length; r += 2) if (crosses(acc[p], acc[p + 1], acc[r], acc[r + 1])) return null;
    const cand = [];
    for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) {
      if (accSet.has(i * n + j)) continue;
      const dx = DA[ids[j] * 3] - DA[ids[i] * 3], dy = DA[ids[j] * 3 + 1] - DA[ids[i] * 3 + 1], dz = DA[ids[j] * 3 + 2] - DA[ids[i] * 3 + 2];
      cand.push([i, j, dx * dx + dy * dy + dz * dz]);
    }
    cand.sort((a, b) => a[2] - b[2]);
    for (const [i, j] of cand) {
      let ok = true;
      for (let p = 0; p < acc.length && ok; p += 2) if (crosses(i, j, acc[p], acc[p + 1])) ok = false;
      if (ok && through(i, j)) ok = false;
      if (ok) add(i, j);
    }
    const tris = [];
    for (let i = 0; i < n; i++) for (const j of adj[i]) {
      if (j <= i) continue;
      for (const l of adj[j]) {
        if (l <= j || !adj[i].has(l)) continue;
        const s = o(i, j, l); if (!s) continue;
        let empty = true;
        for (let m = 0; m < n && empty; m++) { if (m === i || m === j || m === l) continue; if (o(i, j, m) === s && o(j, l, m) === s && o(l, i, m) === s) empty = false; }
        if (empty) tris.push(i, j, l);
      }
    }
    return tris.length ? tris : null;
  }
  {
    const chains = new Map();
    const chainOf = (a, b) => {
      const ek = edgeKey(a, b); let ch = chains.get(ek); if (ch) return ch;
      const lo = a < b ? a : b, hi = a < b ? b : a, set = edgePts.get(ek);
      ch = [lo, ...(set ? sortAlong(lo, hi, [...set]) : []), hi]; chains.set(ek, ch); return ch;
    };
    const key = (x, y) => x < y ? x + ',' + y : y + ',' + x;
    for (let s = 0; s < nseg; s++) {
      const a = segs[s * 4], b = segs[s * 4 + 1];
      const pts = [a, ...sortAlong(a, b, [...splits[s]].filter((p) => p !== a && p !== b)), b];
      const faces = [segs[s * 4 + 2], segOther[s]].filter((f) => f >= 0);
      for (let i = 0; i + 1 < pts.length; i++) {
        const x = pts[i], y = pts[i + 1];
        curve.add(key(x, y));
        for (const F of faces) for (let e = 0; e < 3; e++) {
          const ch = chainOf(F0[F * 3 + e], F0[F * 3 + (e === 2 ? 0 : e + 1)]);
          const ix = ch.indexOf(x), iy = ch.indexOf(y);
          if (ix < 0 || iy < 0) continue;
          for (let j = Math.min(ix, iy); j < Math.max(ix, iy); j++) curve.add(key(ch[j], ch[j + 1]));
        }
      }
    }
  }
  tm.split = Math.round(now() - T0);
  return classifyAndBuild(results, curve);

  /* ---- 5. keep the pieces on the boundary of the union ---- */
  function classifyAndBuild(results, curveSet) {
    const V = new Float64Array(Math.max(3, np * 3)); for (let i = 0; i < np * 3; i++) V[i] = DA[i] * q;
    const outF = [], outShell = [], outParent = [];
    for (let f = 0; f < nf0; f++) {
      if (dead0[f]) continue;
      const r = results.get(f);
      if (r) { for (let t = 0; t < r.length; t += 3) { outF.push(r[t], r[t + 1], r[t + 2]); outShell.push(comp[f]); outParent.push(f); } }
      else { outF.push(F0[f * 3], F0[f * 3 + 1], F0[f * 3 + 2]); outShell.push(comp[f]); outParent.push(f); }
    }
    const U = { nf: outF.length / 3, F: Uint32Array.from(outF), V, dead: new Uint8Array(outF.length / 3) };
    const topoU = buildTopology(U);
    const par = new Int32Array(U.nf); for (let f = 0; f < U.nf; f++) par[f] = f;
    const fnd = (a) => { while (par[a] !== a) { par[a] = par[par[a]]; a = par[a]; } return a; };
    for (let e = 0; e < topoU.ne; e++) {
      if (topoU.eCnt[e] !== 2) continue;
      const s1 = topoU.eFirst[e], s2 = topoU.sNext[s1], f1 = (s1 / 3) | 0, f2 = (s2 / 3) | 0;
      if (outShell[f1] !== outShell[f2]) continue;
      if (curveSet.has(topoU.eLo[e] + ',' + topoU.eHi[e])) continue;
      const r1 = fnd(f1), r2 = fnd(f2); if (r1 !== r2) par[r2] = r1;
    }
    const regions = new Map();
    const n = [0, 0, 0], area = new Float64Array(U.nf);
    for (let f = 0; f < U.nf; f++) { area[f] = faceNormalInto(V, U.F, f, n); const r = fnd(f); let a = regions.get(r); if (!a) regions.set(r, a = []); a.push(f); }
    const W = windingIndex(V0, F0, nf0, dead0);
    let RC = null;
    const off = Math.max(20 * weldTol, 1e-6 * scale);
    // a piece that lies on a flush face of another part facing the same way is a duplicate: the lower part keeps it
    const duplicateOfFlush = (f) => {
      const p = outParent[f], partners = coplanar.get(p); if (!partners) return false;
      const k = KAX[p], a = U.F[f * 3], b = U.F[f * 3 + 1], c = U.F[f * 3 + 2];
      for (const qf of partners) {
        if (dead0[qf]) continue;
        const same = N[p * 3] * N[qf * 3] + N[p * 3 + 1] * N[qf * 3 + 1] + N[p * 3 + 2] * N[qf * 3 + 2] > 0;
        if (!same || !(comp[qf] < comp[p] || (comp[qf] === comp[p] && qf < p))) continue;
        // the piece lies inside qf when its three corners are inside or on qf and it is not degenerate
        const qa = F0[qf * 3], qb = F0[qf * 3 + 1], qc = F0[qf * 3 + 2], sq = orientSign(k, qa, qb, qc);
        let inside = true;
        for (const v of [a, b, c]) if (orientSign(k, qa, qb, v) * sq < 0 || orientSign(k, qb, qc, v) * sq < 0 || orientSign(k, qc, qa, v) * sq < 0) { inside = false; break; }
        if (inside) return true;
      }
      return false;
    };
    // 1 keep, 0 drop, -1 no opinion; 3 and 2: keep and drop, but weak (see below)
    const verdict0 = (f) => {
      if (!(area[f] > 0)) return -1;
      if (duplicateOfFlush(f)) return 0;
      faceNormalInto(V, U.F, f, n);
      const a = U.F[f * 3] * 3, b = U.F[f * 3 + 1] * 3, c = U.F[f * 3 + 2] * 3;
      const la = Math.hypot(V[b] - V[c], V[b + 1] - V[c + 1], V[b + 2] - V[c + 2]), lb = Math.hypot(V[c] - V[a], V[c + 1] - V[a + 1], V[c + 2] - V[a + 2]), lc = Math.hypot(V[a] - V[b], V[a + 1] - V[b + 1], V[a + 2] - V[b + 2]);
      const per = la + lb + lc; if (!(per > 0)) return -1;
      const r = 2 * area[f] / per; if (r < 4 * weldTol) return -1; // too thin to test reliably: follows its neighbours
      const cx = (la * V[a] + lb * V[b] + lc * V[c]) / per, cy = (la * V[a + 1] + lb * V[b + 1] + lc * V[c + 1]) / per, cz = (la * V[a + 2] + lb * V[b + 2] + lc * V[c + 2]) / per;
      const h = Math.min(off, 0.25 * r);
      // the test points never step across another surface: in a gap (or a sheet) thinner than the step they stay
      // halfway, so both walls of a hairline gap and the pieces crossing it see the same thing
      // (only a roughly parallel surface is the far wall of a gap; one crossing the ray at a slant near the piece's
      // edge is not). A gap too thin to put a test point in gives no opinion.
      if (opts.gapRays === false) { const wo0 = W.at(cx + h * n[0], cy + h * n[1], cz + h * n[2]), wi0 = W.at(cx - h * n[0], cy - h * n[1], cz - h * n[2]); return wo0 === 0 && wi0 >= 1 ? 1 : 0; }
      if (!RC) RC = rayCaster(V0, F0, nf0, dead0);
      const p0 = outParent[f];
      const wall = (t) => { const g = RC.face; return t < h && g >= 0 && Math.abs(N[g * 3] * n[0] + N[g * 3 + 1] * n[1] + N[g * 3 + 2] * n[2]) >= 0.7 * Math.hypot(N[g * 3], N[g * 3 + 1], N[g * 3 + 2]); };
      const to = RC.hit(cx, cy, cz, n[0], n[1], n[2], h, p0, weldTol), ho = wall(to) ? to / 2 : h;
      const ti = RC.hit(cx, cy, cz, -n[0], -n[1], -n[2], h, p0, weldTol), hi = wall(ti) ? ti / 2 : h;
      if (ho < 2 * weldTol || hi < 2 * weldTol) return -1;
      const wo = W.at(cx + ho * n[0], cy + ho * n[1], cz + ho * n[2]);
      const wi = W.at(cx - hi * n[0], cy - hi * n[1], cz - hi * n[2]);
      const v = wo === 0 && wi >= 1 ? 1 : 0;
      // a surface closer than float noise (a wall touching another part's wall at an angle no snap makes exact, faces
      // of two parts lying on each other) is stepped over: the answer is the fused one, not the exact one, and where
      // that changes there is no cut. Such a verdict is weak: see the regions below.
      if (RC.any(cx, cy, cz, n[0], n[1], n[2], weldTol, p0) || RC.any(cx, cy, cz, -n[0], -n[1], -n[2], weldTol, p0)) return v + 2;
      return v;
    };
    // a face's verdict depends on nothing that changes during the classification: each is computed once
    const vmemo = new Int8Array(U.nf).fill(-9);
    const verdict = (f) => { let v = vmemo[f]; if (v === -9) vmemo[f] = v = verdict0(f); return v; };
    const keep = new Uint8Array(U.nf);
    // a region can only leak where a cut is open (an odd number of cut pieces meet at a vertex) or a face could not
    // be cut; everywhere else a region is bounded by closed cuts and is decided as a whole by area-weighted majority
    const leaky = new Set();
    {
      const deg = new Map();
      for (const k of curveSet) { const i = k.indexOf(','); const x = +k.slice(0, i), y = +k.slice(i + 1); deg.set(x, (deg.get(x) || 0) + 1); deg.set(y, (deg.get(y) || 0) + 1); }
      const open = new Set(); for (const [v, d] of deg) if (d % 2) open.add(v);
      for (let f = 0; f < U.nf; f++) {
        const p = outParent[f];
        if ((splitSet.has(p) && !results.has(p)) || open.has(U.F[f * 3]) || open.has(U.F[f * 3 + 1]) || open.has(U.F[f * 3 + 2])) leaky.add(fnd(f));
      }
    }
    const untestable = [];
    for (const [root, faces] of regions) {
      budget('classify', 15);
      const sorted = faces.length <= 25 ? faces : faces.slice().sort((p, r) => area[r] - area[p]);
      const step = Math.max(1, Math.floor(sorted.length / 12));
      const sample = sorted.length <= 25 ? sorted : sorted.filter((_, i) => i < 13 || i % step === 0).slice(0, 25);
      let yes = 0, no = 0, wyes = 0, wno = 0;
      for (const f of (opts.perFaceAll ? faces : sample)) { const v = verdict(f); if (v === 1) yes += area[f]; else if (v === 0) no += area[f]; else if (v === 3) wyes += area[f]; else if (v === 2) wno += area[f]; }
      // a region bounded by closed cuts lies on the union's surface as a whole or not at all: clear views decide (on
      // synthetic panels touching at angles this also did better for leaky regions than letting weak verdicts vote)
      if (!yes && !no) { yes = wyes; no = wno; } else if ((wyes && no) || (wno && yes)) stats.weakOverruled = (stats.weakOverruled || 0) + 1;
      if (api._mergeFull && yes && no) (api._mergeFull.mixed || (api._mergeFull.mixed = [])).push({ root, faces, yes, no, leaky: leaky.has(root), verdicts: faces.map((f) => verdict(f)) });
      if (yes && no && (leaky.has(root) || opts.perFaceMixed)) {
        // this region may leak through an open cut: decide face by face, slivers follow their neighbours
        stats.mixedRegions = (stats.mixedRegions || 0) + 1;
        const v = new Map(), queue = [];
        for (const f of faces) { let x = verdict(f); if (x >= 2) x -= 2; v.set(f, x); if (x >= 0) queue.push(f); }
        for (let qi = 0; qi < queue.length; qi++) {
          const f = queue[qi];
          for (let k2 = 0; k2 < 3; k2++) {
            const o = topoU.opp[f * 3 + k2]; if (o < 0) continue;
            const g = (o / 3) | 0; if (v.get(g) !== -1) continue;
            v.set(g, v.get(f)); queue.push(g);
          }
        }
        let kept = 0;
        for (const f of faces) { let x = v.get(f); if (x === -1) x = yes >= no ? 1 : 0; if (x) { keep[f] = 1; kept++; } }
        if (kept) stats.keptRegions++;
        if (kept < faces.length) { stats.droppedRegions++; stats.droppedFaces += faces.length - kept; }
      } else if (yes > no || (yes === no && yes > 0)) { stats.keptRegions++; for (const f of faces) keep[f] = 1; }
      else {
        // no piece of the region is big enough to test (a sliver between two nearly coincident cuts): dropped,
        // the micro-gap it leaves is closed by the repair that follows
        if (!yes && !no) { stats.untestableRegions = (stats.untestableRegions || 0) + 1; untestable.push(faces); }
        stats.droppedRegions++; stats.droppedFaces += faces.length;
      }
    }
    // an untestable region (a sliver strip, e.g. where a face of one part crosses a hairline gap between two others)
    // is decided by closure: along its border, the kept faces of the other regions must pair up with it or without it
    if (untestable.length) {
      const inR = new Int32Array(U.nf).fill(-1); untestable.forEach((faces, i) => { for (const f of faces) inR[f] = i; });
      for (let round = 0; round < 6; round++) {
        let changed = 0;
        for (let i = 0; i < untestable.length; i++) {
          const faces = untestable[i]; let yes = 0, no = 0;
          for (const f of faces) for (let k = 0; k < 3; k++) {
            const e = topoU.findEdge(U.F[f * 3 + k], U.F[f * 3 + (k + 1) % 3]); if (e < 0) continue;
            let mine = 0, others = 0;
            for (let sl = topoU.eFirst[e], c = 0; c < topoU.eCnt[e]; c++, sl = topoU.sNext[sl]) { const g = (sl / 3) | 0; if (inR[g] === i) mine++; else if (keep[g]) others++; }
            if (mine !== 1) continue;
            if (others & 1) yes++; else no++;
          }
          const want = yes > no ? 1 : 0;
          if (want !== keep[faces[0]]) {
            for (const f of faces) keep[f] = want; changed++;
            if (want) { stats.keptRegions++; stats.droppedRegions--; stats.droppedFaces -= faces.length; stats.closedUntestable = (stats.closedUntestable || 0) + 1; }
            else { stats.keptRegions--; stats.droppedRegions++; stats.droppedFaces += faces.length; stats.closedUntestable--; }
          }
        }
        if (!changed) break;
      }
    }
    if (api._mergeFull) api._mergeFull = { regionOf: Int32Array.from({ length: U.nf }, (_, f) => fnd(f)), verdict, area, leaky, mixed: api._mergeFull.mixed, pieces: api._mergeFull.pieces, U, keep, outParent, outShell, curveSet, results, coplanar, dead0, F0, comp, failed: [...splitSet].filter((f) => !results.has(f) && !dead0[f]), faceSegs, segs, V, nv0 };
    const R = new Mesh(4, 4);
    const kf = [], ks = [], kp = [];
    for (let f = 0; f < U.nf; f++) if (keep[f]) { kf.push(U.F[f * 3], U.F[f * 3 + 1], U.F[f * 3 + 2]); ks.push(outShell[f]); kp.push(outParent[f]); }
    R.V = V; R.nv = np; R.F = Uint32Array.from(kf); R.nf = kf.length / 3;
    R.src = new Int32Array(Math.max(1, R.nf)).fill(-1); R.flags = new Uint8Array(Math.max(1, R.nf)); R.dead = new Uint8Array(Math.max(1, R.nf)); R.ndead = 0;
    tm.total = Math.round(now() - T0);
    return { mesh: R, shellOf: Int32Array.from(ks), parentOf: Int32Array.from(kp), stats, changed: stats.intersectingPairs > 0 || stats.droppedRegions > 0 || stats.coplanarPairs > 0 };
  }
}

/* The exact union is rounded to float32 for the file. In thin, nearly coincident spots that can leave a few faces
   crossing each other. Those faces and their neighbours are removed and the repair refills the small, nearly flat
   holes; each round takes a wider ring. Returns null when there was nothing to do or nothing improved. */
function untangleCrossings(mesh, opts, diag) {
  // the final check counts a crossing when corners go deeper than float32 noise on both sides; aim a little below
  // that (4 float32 steps at the largest coordinate), so what is left is touching, not crossing
  let maxAbs = 0; for (let i = 0; i < mesh.nv * 3; i++) { const a = Math.abs(mesh.V[i]); if (a > maxAbs) maxAbs = a; }
  const fine = 4 * Math.pow(2, Math.floor(Math.log2(maxAbs || 1)) - 23);
  const cross = (m) => {
    const a = findSelfIntersections(m, 200000), b = findSelfIntersections(m, 200000, fine);
    const faces = new Set(a.faces); for (const f of b.faces) faces.add(f);
    return { pairs: a.pairs + b.pairs, faces };
  };
  // worked on exactly what the file will hold: float32 positions, welded by value
  const toSoup = (m, skip) => {
    let n = 0; for (let f = 0; f < m.nf; f++) if (!m.dead[f] && !(skip && skip[f])) n++;
    const soup = new Float32Array(n * 9); let o = 0;
    for (let f = 0; f < m.nf; f++) {
      if (m.dead[f] || (skip && skip[f])) continue;
      for (let c = 0; c < 3; c++) { const v = m.F[f * 3 + c] * 3; soup[o * 9 + c * 3] = m.V[v]; soup[o * 9 + c * 3 + 1] = m.V[v + 1]; soup[o * 9 + c * 3 + 2] = m.V[v + 2]; }
      o++;
    }
    return { soup, n };
  };
  const s0 = toSoup(mesh, null);
  let cur = weldExact(s0.soup, s0.n); cur.dead = new Uint8Array(Math.max(1, cur.src.length)); cur.ndead = 0;
  let found = cross(cur);
  if (!found.faces.size) return null;
  // the holes it refills are small and nearly flat: a round that changes the volume noticeably has eaten into the model
  // (wide rings around many crossings on a small mesh), and it and anything wider are not taken
  const vol0 = signedVolumeOf(cur), volTol = 2e-3 * Math.abs(vol0);
  let best = null, bestPairs = found.pairs, removed = 0, rounds = 0;
  for (let round = 0; round < 8 && found.pairs; round++) {
    const nf = cur.nf, kill = new Uint8Array(nf);
    for (const f of found.faces) kill[f] = 1;
    // first only the crossing faces, then wider rings of their neighbours
    if (round >= 2) {
      const vStart = new Int32Array(cur.nv + 1);
      for (let f = 0; f < nf; f++) if (!cur.dead[f]) for (let c = 0; c < 3; c++) vStart[cur.F[f * 3 + c] + 1]++;
      for (let v = 0; v < cur.nv; v++) vStart[v + 1] += vStart[v];
      const vFaces = new Int32Array(vStart[cur.nv]), at = vStart.slice(0, cur.nv);
      for (let f = 0; f < nf; f++) if (!cur.dead[f]) for (let c = 0; c < 3; c++) vFaces[at[cur.F[f * 3 + c]]++] = f;
      for (let ring = 0; ring < (round >> 1); ring++) {
        const add = [];
        for (let f = 0; f < nf; f++) if (kill[f]) for (let c = 0; c < 3; c++) { const v = cur.F[f * 3 + c]; for (let i = vStart[v]; i < vStart[v + 1]; i++) if (!kill[vFaces[i]]) add.push(vFaces[i]); }
        for (const g of add) kill[g] = 1;
      }
    }
    const { soup, n } = toSoup(cur, kill);
    const inner = repair({ tris: soup, normals: null, count: n, format: 'untangle', header: '' }, Object.assign({}, opts, { fillHollows: 0, mergeParts: false, removeInternalParts: true, solidify: false, trace: null, checkSelfIntersections: false }), null);
    rounds++;
    if (!inner.after.printable) break;
    const snap = inner.repaired, M = new Mesh(Math.max(4, snap.nv), Math.max(4, snap.nf));
    M.V = Float64Array.from(snap.V); M.nv = snap.nv; M.F = Uint32Array.from(snap.F); M.nf = snap.nf;
    M.src = new Int32Array(Math.max(1, snap.nf)).fill(-1); M.flags = new Uint8Array(Math.max(1, snap.nf)); M.dead = new Uint8Array(Math.max(1, snap.nf)); M.ndead = 0;
    removed += nf - n;
    if (!(Math.abs(signedVolumeOf(M) - vol0) <= volTol)) break;
    found = cross(M);
    if (found.pairs < bestPairs) { best = { mesh: M, rounds, removed }; bestPairs = found.pairs; }
    cur = M;
  }
  return best ? { mesh: best.mesh, rounds: best.rounds, removed: best.removed, left: bestPairs } : null;
}

/* Shells that print as nothing: an outward part hidden inside solid material (winding >= 1
   all around it), and, after merging, a sealed void that only exists because several parts
   overlap around it (a designed cavity comes from a single inward-facing shell). */
function hiddenShells(mesh, topo, shellOf, wasCavity) {
  const comps = faceComponents(mesh, topo.opp);
  if (comps.count < 2) return { remove: new Uint8Array(comps.count), comps, parts: 0, voids: 0 };
  const flip0 = new Uint8Array(mesh.nf);
  const co = componentOrientation(mesh, topo.opp, comps.comp, comps.count, flip0, null, false);
  const remove = new Uint8Array(comps.count); let parts = 0, voids = 0;
  const candidates = []; for (let c = 0; c < comps.count; c++) if (co.closed[c] && co.depth[c] >= 1) candidates.push(c);
  if (!candidates.length) return { remove, comps, parts, voids };
  const W = windingIndex(mesh.V, mesh.F, mesh.nf, mesh.dead);
  const bb = bbox(mesh.V, mesh.nv); const off = 1e-5 * (bb.diag || 1);
  const n = [0, 0, 0];
  const byComp = new Map(); for (const c of candidates) byComp.set(c, []);
  for (let f = 0; f < mesh.nf; f++) { if (mesh.dead[f]) continue; const l = byComp.get(comps.comp[f]); if (l) l.push(f); }
  for (const c of candidates) {
    const faces = byComp.get(c);
    if (co.vol[c] > 0) {
      // outward part: hidden if every sample point just outside it is inside other material
      const area = faces.map((f) => [f, faceNormalInto(mesh.V, mesh.F, f, n)]).sort((p, q) => q[1] - p[1]);
      const step = Math.max(1, Math.floor(area.length / 12));
      let all = true, tested = 0;
      for (let i = 0; i < area.length && tested < 12; i += step) {
        const f = area[i][0]; if (!(area[i][1] > 0)) continue; tested++;
        faceNormalInto(mesh.V, mesh.F, f, n);
        const a = mesh.F[f * 3] * 3, b = mesh.F[f * 3 + 1] * 3, cc = mesh.F[f * 3 + 2] * 3;
        const x = (mesh.V[a] + mesh.V[b] + mesh.V[cc]) / 3 + off * n[0], y = (mesh.V[a + 1] + mesh.V[b + 1] + mesh.V[cc + 1]) / 3 + off * n[1], z = (mesh.V[a + 2] + mesh.V[b + 2] + mesh.V[cc + 2]) / 3 + off * n[2];
        if (W.at(x, y, z) < 1) { all = false; break; }
      }
      if (all && tested) { remove[c] = 1; parts++; }
    } else if (shellOf) {
      const src = new Set(); let unknown = 0; for (const f of faces) { const s = shellOf(f); if (s >= 0) src.add(s); else unknown++; }
      if (api._voidDbg) api._voidDbg.push({ faces: faces.length, vol: co.vol[c] / 6, sources: [...src], unknown });
      if (src.size >= 2 || (src.size === 1 && wasCavity && !wasCavity([...src][0]))) { remove[c] = 1; voids++; }
    }
  }
  return { remove, comps, parts, voids };
}

/* ----------------------------------------------------------------- solidify */
/* Rebuild the model as one solid from a voxel classification. Inside/outside comes
   from the winding number along grid lines in all three axes (majority vote), and the
   exact crossing positions on grid edges are kept, so flat faces stay flat. The dual
   surface (surface nets) is then run through the normal repair so it is manifold. */
function solidify(mesh, resolution, prog) {
  const F = mesh.F, V = mesh.V, nf = mesh.nf, dead = mesh.dead;
  const bb = bbox(V, mesh.nv);
  const longest = Math.max(bb.size[0], bb.size[1], bb.size[2]) || 1;
  const N = Math.max(16, Math.min(320, resolution | 0 || 200));
  const h = longest / N, pad = 2;
  const frac = [0.2137, 0.3719, 0.1453];
  const org = [0, 1, 2].map((k) => bb.min[k] - (pad + frac[k]) * h);
  const dims = [0, 1, 2].map((k) => Math.ceil(bb.size[k] / h) + 2 * pad + 2);
  const [nx, ny, nz] = dims; const nn = nx * ny * nz;
  const votes = new Int8Array(nn);
  const tEdge = [new Uint8Array(nn), new Uint8Array(nn), new Uint8Array(nn)];
  const idx = (i, j, k) => (i * ny + j) * nz + k;
  const n = [0, 0, 0];
  for (let axis = 0; axis < 3; axis++) {
    if (prog) prog('Rebuilding as solid (' + 'xyz'[axis] + ' rays)', 0.05 + axis * 0.2);
    const u = (axis + 1) % 3, w = (axis + 2) % 3;
    const nu = dims[u], nw = dims[w], na = dims[axis];
    // bin faces by the node lines they cover in the (u,w) plane
    const cnt = new Int32Array(nu * nw + 1);
    const rng = new Int32Array(nf * 4);
    for (let f = 0; f < nf; f++) {
      if (dead[f]) continue;
      let umin = Infinity, umax = -Infinity, wmin = Infinity, wmax = -Infinity;
      for (let c = 0; c < 3; c++) { const v = F[f * 3 + c] * 3; const a = V[v + u], b = V[v + w]; if (a < umin) umin = a; if (a > umax) umax = a; if (b < wmin) wmin = b; if (b > wmax) wmax = b; }
      const ju0 = Math.max(0, Math.ceil((umin - org[u]) / h)), ju1 = Math.min(nu - 1, Math.floor((umax - org[u]) / h));
      const jw0 = Math.max(0, Math.ceil((wmin - org[w]) / h)), jw1 = Math.min(nw - 1, Math.floor((wmax - org[w]) / h));
      rng[f * 4] = ju0; rng[f * 4 + 1] = ju1; rng[f * 4 + 2] = jw0; rng[f * 4 + 3] = jw1;
      for (let a = ju0; a <= ju1; a++) for (let b = jw0; b <= jw1; b++) cnt[a * nw + b + 1]++;
    }
    for (let c = 0; c < nu * nw; c++) cnt[c + 1] += cnt[c];
    const items = new Int32Array(cnt[nu * nw]); const fill = cnt.slice(0, nu * nw);
    for (let f = 0; f < nf; f++) { if (dead[f]) continue; for (let a = rng[f * 4]; a <= rng[f * 4 + 1]; a++) for (let b = rng[f * 4 + 2]; b <= rng[f * 4 + 3]; b++) items[fill[a * nw + b]++] = f; }
    // sweep every line
    let xs = new Float64Array(64), ss = new Int8Array(64);
    for (let a = 0; a < nu; a++) for (let b = 0; b < nw; b++) {
      const s0 = cnt[a * nw + b], s1 = cnt[a * nw + b + 1];
      const U = org[u] + a * h, W = org[w] + b * h;
      let m = 0;
      for (let p = s0; p < s1; p++) {
        const f = items[p];
        const v0 = F[f * 3] * 3, v1 = F[f * 3 + 1] * 3, v2 = F[f * 3 + 2] * 3;
        const a0 = V[v0 + u] - U, b0 = V[v0 + w] - W, a1 = V[v1 + u] - U, b1 = V[v1 + w] - W, a2 = V[v2 + u] - U, b2 = V[v2 + w] - W;
        const d1 = a0 * b1 - a1 * b0, d2 = a1 * b2 - a2 * b1, d3 = a2 * b0 - a0 * b2;
        if (!((d1 > 0 && d2 > 0 && d3 > 0) || (d1 < 0 && d2 < 0 && d3 < 0))) continue;
        faceNormalInto(V, F, f, n);
        const nA = n[axis]; if (Math.abs(nA) < 1e-12) continue;
        // barycentric position along the axis
        const tot = d1 + d2 + d3;
        const x = (V[v2 + axis] * d1 + V[v0 + axis] * d2 + V[v1 + axis] * d3) / tot;
        if (m === xs.length) { const nx2 = new Float64Array(m * 2); nx2.set(xs); xs = nx2; const ns2 = new Int8Array(m * 2); ns2.set(ss); ss = ns2; }
        xs[m] = x; ss[m] = nA > 0 ? -1 : 1; m++;
      }
      if (!m) continue;
      // sort crossings (insertion sort is fine for typical counts, fallback for many)
      if (m < 40) { for (let i = 1; i < m; i++) { const x = xs[i], s = ss[i]; let j = i - 1; while (j >= 0 && xs[j] > x) { xs[j + 1] = xs[j]; ss[j + 1] = ss[j]; j--; } xs[j + 1] = x; ss[j + 1] = s; } }
      else { const ord = Array.from({ length: m }, (_, i) => i).sort((p, q) => xs[p] - xs[q]); const x2 = new Float64Array(m), s2 = new Int8Array(m); for (let i = 0; i < m; i++) { x2[i] = xs[ord[i]]; s2[i] = ss[ord[i]]; } xs.set(x2); ss.set(s2); }
      let wnd = 0, p = 0, lastInside = false, lastTrans = -1;
      for (let i = 0; i < na; i++) {
        const X = org[axis] + i * h;
        while (p < m && xs[p] <= X) { const wasIn = wnd !== 0; wnd += ss[p]; const nowIn = wnd !== 0; if (wasIn !== nowIn) lastTrans = xs[p]; p++; }
        const inside = wnd !== 0;
        const node = axis === 0 ? idx(i, a, b) : axis === 1 ? idx(b, i, a) : idx(a, b, i);
        if (inside) votes[node]++;
        if (i > 0 && inside !== lastInside && lastTrans >= 0) {
          const prevNode = axis === 0 ? idx(i - 1, a, b) : axis === 1 ? idx(b, i - 1, a) : idx(a, b, i - 1);
          let t = (lastTrans - (X - h)) / h; if (t < 0) t = 0; if (t > 1) t = 1;
          tEdge[axis][prevNode] = 1 + Math.round(t * 254);
        }
        lastInside = inside;
      }
    }
  }
  if (prog) prog('Rebuilding as solid (surface)', 0.7);
  const inside = new Uint8Array(nn); for (let i = 0; i < nn; i++) inside[i] = votes[i] >= 2 ? 1 : 0;
  // surface nets: one vertex per mixed cell
  const cx = nx - 1, cy = ny - 1, cz = nz - 1;
  const cellV = new Int32Array(cx * cy * cz).fill(-1);
  const out = new Mesh(1024, 2048);
  const tOf = (axis, node) => { const q = tEdge[axis][node]; return q ? (q - 1) / 254 : 0.5; };
  const stride = [ny * nz, nz, 1];
  for (let i = 0; i < cx; i++) for (let j = 0; j < cy; j++) for (let k = 0; k < cz; k++) {
    const n0 = idx(i, j, k);
    const c0 = inside[n0], c1 = inside[n0 + stride[0]], c2 = inside[n0 + stride[1]], c3 = inside[n0 + stride[0] + stride[1]];
    const c4 = inside[n0 + 1], c5 = inside[n0 + stride[0] + 1], c6 = inside[n0 + stride[1] + 1], c7 = inside[n0 + stride[0] + stride[1] + 1];
    const sum = c0 + c1 + c2 + c3 + c4 + c5 + c6 + c7;
    if (sum === 0 || sum === 8) continue;
    let px = 0, py = 0, pz = 0, cntp = 0;
    const X = org[0] + i * h, Y = org[1] + j * h, Z = org[2] + k * h;
    // 12 edges: 4 along x, 4 along y, 4 along z
    const ex = [[0, 0, 0, c0, c1], [0, 1, 0, c2, c3], [0, 0, 1, c4, c5], [0, 1, 1, c6, c7]];
    for (const [_, dj, dk, s0, s1] of ex) if (s0 !== s1) { px += X + tOf(0, idx(i, j + dj, k + dk)) * h; py += Y + dj * h; pz += Z + dk * h; cntp++; }
    const ey = [[0, 0, 0, c0, c2], [1, 0, 0, c1, c3], [0, 0, 1, c4, c6], [1, 0, 1, c5, c7]];
    for (const [di, _, dk, s0, s1] of ey) if (s0 !== s1) { px += X + di * h; py += Y + tOf(1, idx(i + di, j, k + dk)) * h; pz += Z + dk * h; cntp++; }
    const ez = [[0, 0, 0, c0, c4], [1, 0, 0, c1, c5], [0, 1, 0, c2, c6], [1, 1, 0, c3, c7]];
    for (const [di, dj, _, s0, s1] of ez) if (s0 !== s1) { px += X + di * h; py += Y + dj * h; pz += Z + tOf(2, idx(i + di, j + dj, k)) * h; cntp++; }
    if (!cntp) continue;
    cellV[(i * cy + j) * cz + k] = out.addVertex(px / cntp, py / cntp, pz / cntp);
  }
  const cell = (i, j, k) => cellV[(i * cy + j) * cz + k];
  const quad = (q0, q1, q2, q3, flipQ) => {
    if (q0 < 0 || q1 < 0 || q2 < 0 || q3 < 0) return;
    if (flipQ) { const t = q1; q1 = q3; q3 = t; }
    const Vo = out.V;
    const d02 = Math.hypot(Vo[q0 * 3] - Vo[q2 * 3], Vo[q0 * 3 + 1] - Vo[q2 * 3 + 1], Vo[q0 * 3 + 2] - Vo[q2 * 3 + 2]);
    const d13 = Math.hypot(Vo[q1 * 3] - Vo[q3 * 3], Vo[q1 * 3 + 1] - Vo[q3 * 3 + 1], Vo[q1 * 3 + 2] - Vo[q3 * 3 + 2]);
    if (d02 <= d13) { out.addFace(q0, q1, q2, -1, 0); out.addFace(q0, q2, q3, -1, 0); } else { out.addFace(q0, q1, q3, -1, 0); out.addFace(q1, q2, q3, -1, 0); }
  };
  for (let i = 0; i < nx; i++) for (let j = 1; j < cy; j++) for (let k = 1; k < cz; k++) {
    // x-edge (i,j,k)-(i+1,j,k)
    if (i < cx) { const s0 = inside[idx(i, j, k)], s1 = inside[idx(i + 1, j, k)]; if (s0 !== s1) quad(cell(i, j - 1, k - 1), cell(i, j, k - 1), cell(i, j, k), cell(i, j - 1, k), s0 === 0); }
  }
  for (let i = 1; i < cx; i++) for (let j = 0; j < cy; j++) for (let k = 1; k < cz; k++) {
    const s0 = inside[idx(i, j, k)], s1 = inside[idx(i, j + 1, k)]; if (s0 !== s1) quad(cell(i - 1, j, k - 1), cell(i - 1, j, k), cell(i, j, k), cell(i, j, k - 1), s0 === 0);
  }
  for (let i = 1; i < cx; i++) for (let j = 1; j < cy; j++) for (let k = 0; k < cz; k++) {
    const s0 = inside[idx(i, j, k)], s1 = inside[idx(i, j, k + 1)]; if (s0 !== s1) quad(cell(i - 1, j - 1, k), cell(i, j - 1, k), cell(i, j, k), cell(i - 1, j, k), s0 === 0);
  }
  out.compact();
  return { mesh: out, resolution: N, voxel: h, dims };
}

/* ------------------------------------------------------------- fill hollows
   Fill every empty space that can only be reached from outside through openings narrower than 2 * radius
   (the hollow grip around a magazine, gaps between assembled parts, sealed pockets). A ball of that radius rolled
   around the outside marks the space it can reach; everything else that is empty becomes solid. The filling is
   built as a voxel solid that overlaps the model by one voxel, and is then merged exactly with it, so every
   surface that is not filled keeps its original triangles. */
function voxelSolid(V, F, nf, dead, org, h, dims) {
  const [nx, ny, nz] = dims, solid = new Uint8Array(nx * ny * nz);
  const lines = new Map();
  for (let f = 0; f < nf; f++) {
    if (dead && dead[f]) continue;
    const a = F[f * 3] * 3, b = F[f * 3 + 1] * 3, c = F[f * 3 + 2] * 3;
    const x0 = Math.min(V[a], V[b], V[c]), x1 = Math.max(V[a], V[b], V[c]), y0 = Math.min(V[a + 1], V[b + 1], V[c + 1]), y1 = Math.max(V[a + 1], V[b + 1], V[c + 1]);
    const i0 = Math.max(0, Math.ceil((x0 - org[0]) / h - 0.5)), i1 = Math.min(nx - 1, Math.floor((x1 - org[0]) / h - 0.5));
    const j0 = Math.max(0, Math.ceil((y0 - org[1]) / h - 0.5)), j1 = Math.min(ny - 1, Math.floor((y1 - org[1]) / h - 0.5));
    for (let i = i0; i <= i1; i++) for (let j = j0; j <= j1; j++) {
      const X = org[0] + (i + 0.5) * h + 1.3e-7 * h, Y = org[1] + (j + 0.5) * h + 2.7e-7 * h;
      const ax = V[a] - X, ay = V[a + 1] - Y, bx = V[b] - X, by = V[b + 1] - Y, cx = V[c] - X, cy = V[c + 1] - Y;
      const d1 = ax * by - ay * bx, d2 = bx * cy - by * cx, d3 = cx * ay - cy * ax;
      if (!((d1 > 0 && d2 > 0 && d3 > 0) || (d1 < 0 && d2 < 0 && d3 < 0))) continue;
      const tot = d1 + d2 + d3, z = (V[a + 2] * d2 + V[b + 2] * d3 + V[c + 2] * d1) / tot;
      const key = i * ny + j; let l = lines.get(key); if (!l) lines.set(key, l = []); l.push(z, tot > 0 ? 1 : -1);
    }
  }
  for (const [key, l] of lines) {
    const n = l.length / 2, ord = Array.from({ length: n }, (_, i) => i).sort((p, q) => l[p * 2] - l[q * 2]);
    const i = Math.floor(key / ny), j = key % ny; let w = 0; for (let q = 0; q < n; q++) w += l[q * 2 + 1];
    let q = 0;
    for (let k = 0; k < nz; k++) {
      const Z = org[2] + (k + 0.5) * h;
      while (q < n && l[ord[q] * 2] < Z) { w -= l[ord[q] * 2 + 1]; q++; }
      if (w >= 1) solid[(i * ny + j) * nz + k] = 1;
    }
  }
  return solid;
}
// squared Euclidean distance transform (Felzenszwalb-Huttenlocher), in voxel units, to the voxels where src is set
function edt(src, dims) {
  const [nx, ny, nz] = dims, INF = 1e20, D = new Float32Array(nx * ny * nz);
  for (let i = 0; i < D.length; i++) D[i] = src[i] ? 0 : INF;
  const n = Math.max(nx, ny, nz), f = new Float64Array(n), d = new Float64Array(n), v = new Int32Array(n), z = new Float64Array(n + 1);
  const FINF = Math.fround(INF);
  // one line of len values from D[b], D[b + st], ...; a line with no finite value stays as it is (each result would
  // be FINF + r * r, and r * r is far below half a float32 step at 1e20, so it rounds back to FINF), and so does a
  // line of zeros (every point is its own nearest source)
  const pass = (b, st, len) => {
    let finite = false, nonzero = false;
    for (let q = 0, o = b; q < len; q++, o += st) { const x = D[o]; f[q] = x; if (x !== FINF) finite = true; if (x !== 0) nonzero = true; }
    if (!finite || !nonzero) return;
    let k = 0; v[0] = 0; z[0] = -INF; z[1] = INF;
    for (let q = 1; q < len; q++) {
      let s = ((f[q] + q * q) - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]);
      while (s <= z[k]) { k--; s = ((f[q] + q * q) - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]); }
      k++; v[k] = q; z[k] = s; z[k + 1] = INF;
    }
    k = 0;
    for (let q = 0; q < len; q++) { while (z[k + 1] < q) k++; const r = q - v[k]; d[q] = r * r + f[v[k]]; }
    for (let q = 0, o = b; q < len; q++, o += st) D[o] = d[q];
  };
  for (let i = 0; i < nx; i++) for (let j = 0; j < ny; j++) pass((i * ny + j) * nz, 1, nz);
  for (let i = 0; i < nx; i++) for (let k = 0; k < nz; k++) pass(i * ny * nz + k, nz, ny);
  for (let j = 0; j < ny; j++) for (let k = 0; k < nz; k++) pass(j * nz + k, ny * nz, nx);
  return D;
}
/* Stable sort of vals[lo..hi) by keys[lo..hi) (both permuted together), ascending. For finite keys this gives exactly
   the order of a stable comparison sort with the comparator (p, q) => key(p) - key(q). tmpV / tmpK: scratch of the
   same length. */
function stableSortByKey(vals, keys, lo, hi, tmpV, tmpK) {
  const n = hi - lo; if (n < 2) return;
  const RUN = 16;
  for (let s = lo; s < hi; s += RUN) {   // insertion sort of short runs (stable: moves past strictly greater keys only)
    const e = Math.min(s + RUN, hi);
    for (let i = s + 1; i < e; i++) {
      const k = keys[i], v = vals[i]; let j = i - 1;
      while (j >= s && keys[j] > k) { keys[j + 1] = keys[j]; vals[j + 1] = vals[j]; j--; }
      keys[j + 1] = k; vals[j + 1] = v;
    }
  }
  let srcK = keys, srcV = vals, dstK = tmpK, dstV = tmpV;
  for (let w = RUN; w < n; w *= 2) {
    for (let s = lo; s < hi; s += 2 * w) {
      const m = Math.min(s + w, hi), e = Math.min(s + 2 * w, hi);
      let i = s, j = m, o = s;
      while (i < m && j < e) { if (srcK[j] < srcK[i]) { dstK[o] = srcK[j]; dstV[o++] = srcV[j++]; } else { dstK[o] = srcK[i]; dstV[o++] = srcV[i++]; } }
      while (i < m) { dstK[o] = srcK[i]; dstV[o++] = srcV[i++]; }
      while (j < e) { dstK[o] = srcK[j]; dstV[o++] = srcV[j++]; }
    }
    let t = srcK; srcK = dstK; dstK = t; const tv = srcV; srcV = dstV; dstV = tv;
  }
  if (srcK !== keys) { for (let i = lo; i < hi; i++) { keys[i] = srcK[i]; vals[i] = srcV[i]; } }
}
/* Ray caster over the faces of a mesh (bounding volume hierarchy, median splits). hit(o, d, tmax, skip, tmin) returns
   the distance (beyond tmin) to the nearest face the ray from o along the unit vector d crosses, ignoring face skip,
   or tmax / Infinity when there is none. */
function rayCaster(V, F, nf, dead) {
  const ids = []; for (let f = 0; f < nf; f++) if (!dead || !dead[f]) ids.push(f);
  const n = ids.length, order = Int32Array.from(ids), cen = new Float64Array(nf * 3), fb = new Float64Array(nf * 6);
  for (const f of ids) {
    for (let k = 0; k < 3; k++) { const a = V[F[f * 3] * 3 + k], b = V[F[f * 3 + 1] * 3 + k], c = V[F[f * 3 + 2] * 3 + k]; fb[f * 6 + k] = Math.min(a, b, c); fb[f * 6 + 3 + k] = Math.max(a, b, c); cen[f * 3 + k] = (a + b + c) / 3; }
  }
  // node boxes (6 per node), left child or -1-start, right child or count; nodes are numbered in preorder
  let cap = 64, nn = 0, B = new Float64Array(cap * 6), L = new Int32Array(cap), Rr = new Int32Array(cap);
  const keys = new Float64Array(n), tmpK = new Float64Array(n), tmpV = new Int32Array(n);
  const build = (lo, hi) => {
    if (nn === cap) { cap *= 2; const b2 = new Float64Array(cap * 6); b2.set(B); B = b2; const l2 = new Int32Array(cap); l2.set(L); L = l2; const r2 = new Int32Array(cap); r2.set(Rr); Rr = r2; }
    const id = nn++;
    let b0 = Infinity, b1 = Infinity, b2 = Infinity, b3 = -Infinity, b4 = -Infinity, b5 = -Infinity;
    for (let i = lo; i < hi; i++) {
      const o = order[i] * 6;
      if (fb[o] < b0) b0 = fb[o]; if (fb[o + 3] > b3) b3 = fb[o + 3];
      if (fb[o + 1] < b1) b1 = fb[o + 1]; if (fb[o + 4] > b4) b4 = fb[o + 4];
      if (fb[o + 2] < b2) b2 = fb[o + 2]; if (fb[o + 5] > b5) b5 = fb[o + 5];
    }
    B[id * 6] = b0; B[id * 6 + 1] = b1; B[id * 6 + 2] = b2; B[id * 6 + 3] = b3; B[id * 6 + 4] = b4; B[id * 6 + 5] = b5;
    if (hi - lo <= 4) { L[id] = -1 - lo; Rr[id] = hi - lo; return id; }
    let ax = 0; const e0 = b3 - b0, e1 = b4 - b1, e2 = b5 - b2; let em = e0; if (e1 > em) { em = e1; ax = 1; } if (e2 > em) ax = 2;
    // stable sort of the faces by centroid along the axis (the same order as a stable comparison sort)
    for (let i = lo; i < hi; i++) keys[i] = cen[order[i] * 3 + ax];
    stableSortByKey(order, keys, lo, hi, tmpV, tmpK);
    const mid = (lo + hi) >> 1;
    const l = build(lo, mid), r = build(mid, hi); L[id] = l; Rr[id] = r; return id;
  };
  if (n) build(0, n);
  const stack = new Int32Array(128);
  // any(...) is true when hit(...) with the same arguments would return less than tmax (it stops at the first face
  // found; it does not set face). Both walk the tree in the same order with the same arithmetic.
  const walk = (ox, oy, oz, dx, dy, dz, tmax, skip, tmin, any) => {
    const lo = tmin > 0 ? tmin : 0;
    if (!n) return any ? false : Infinity;
    let best = tmax === undefined ? Infinity : tmax, bestF = -1, sp = 0; stack[sp++] = 0;
    const ix = 1 / dx, iy = 1 / dy, iz = 1 / dz;
    const xa = ix >= 0 ? 0 : 3, xb = 3 - xa, ya = iy >= 0 ? 1 : 4, yb = 5 - ya, za = iz >= 0 ? 2 : 5, zb = 7 - za;
    while (sp) {
      const nd = stack[--sp], o = nd * 6;
      let t0 = (B[o + xa] - ox) * ix, t1 = (B[o + xb] - ox) * ix;
      const ty0 = (B[o + ya] - oy) * iy, ty1 = (B[o + yb] - oy) * iy;
      if (ty0 > t0) t0 = ty0; if (ty1 < t1) t1 = ty1;
      const tz0 = (B[o + za] - oz) * iz, tz1 = (B[o + zb] - oz) * iz;
      if (tz0 > t0) t0 = tz0; if (tz1 < t1) t1 = tz1;
      if (!(t0 <= t1) || t1 < 0 || t0 > best) continue;
      const ln = L[nd];
      if (ln < 0) {
        for (let i = -1 - ln, e = i + Rr[nd]; i < e; i++) {
          const f = order[i]; if (f === skip) continue;
          const a = F[f * 3] * 3, b = F[f * 3 + 1] * 3, c = F[f * 3 + 2] * 3;
          const ax = V[a], ay = V[a + 1], az = V[a + 2];
          const e1x = V[b] - ax, e1y = V[b + 1] - ay, e1z = V[b + 2] - az, e2x = V[c] - ax, e2y = V[c + 1] - ay, e2z = V[c + 2] - az;
          const px = dy * e2z - dz * e2y, py = dz * e2x - dx * e2z, pz = dx * e2y - dy * e2x, det = e1x * px + e1y * py + e1z * pz;
          if (det === 0) continue;
          const inv = 1 / det, sx = ox - ax, sy = oy - ay, sz = oz - az, u = (sx * px + sy * py + sz * pz) * inv;
          if (u < 0 || u > 1) continue;
          const qx = sy * e1z - sz * e1y, qy = sz * e1x - sx * e1z, qz = sx * e1y - sy * e1x, v = (dx * qx + dy * qy + dz * qz) * inv;
          if (v < 0 || u + v > 1) continue;
          const t = (e2x * qx + e2y * qy + e2z * qz) * inv;
          if (t > lo && t < best) { if (any) return true; best = t; bestF = f; }
        }
      } else { stack[sp++] = ln; stack[sp++] = Rr[nd]; }
    }
    if (any) return false;
    api_.face = bestF;
    return best;
  };
  /* Short rays (the merge asks hundreds of thousands of them) are answered without walking the tree from the top:
     a uniform grid over the leaf boxes yields every leaf the walk could reach (a leaf the walk visits passes its box
     test, so its box lies within float noise of the ray segment, far inside the padding below), the faces of those
     leaves are tested with the walk's arithmetic, and the walk itself is then replayed on just the faces that would
     be hits: in the walk's visiting order, a face counts only if every box on its path passes the walk's test with
     the distance found before that box is reached. The answer is the walk's, bit for bit. */
  let G = null;
  const short = (ox, oy, oz, dx, dy, dz, tmax, skip, tmin, any) => {
    if (G === null) G = gridOfLeaves();
    if (!G || !(tmax < Infinity)) return walk(ox, oy, oz, dx, dy, dz, tmax, skip, tmin, any);
    const lo = tmin > 0 ? tmin : 0;
    const ex = ox + tmax * dx, ey = oy + tmax * dy, ez = oz + tmax * dz;
    const pad = 1e-9 * (G.scale + Math.max(Math.abs(ox), Math.abs(oy), Math.abs(oz)) + tmax);
    if (!(pad < Infinity) || !(ex === ex && ey === ey && ez === ez)) return walk(ox, oy, oz, dx, dy, dz, tmax, skip, tmin, any);
    const i0 = G.cell(Math.min(ox, ex) - pad, 0), i1 = G.cell(Math.max(ox, ex) + pad, 0);
    const j0 = G.cell(Math.min(oy, ey) - pad, 1), j1 = G.cell(Math.max(oy, ey) + pad, 1);
    const k0 = G.cell(Math.min(oz, ez) - pad, 2), k1 = G.cell(Math.max(oz, ez) + pad, 2);
    if ((i1 - i0 + 1) * (j1 - j0 + 1) * (k1 - k0 + 1) > 64) return walk(ox, oy, oz, dx, dy, dz, tmax, skip, tmin, any);
    if (++G.mark === 0x7fffffff) { G.stamp.fill(0); G.mark = 1; }
    const mark = G.mark, stamp = G.stamp, start = G.start, items = G.items, ry = G.res[1], rz = G.res[2];
    let nc = 0;
    for (let i = i0; i <= i1; i++) for (let j = j0; j <= j1; j++) for (let k = k0; k <= k1; k++) {
      const c = (i * ry + j) * rz + k;
      for (let it = start[c], ie = start[c + 1]; it < ie; it++) {
        const nd = items[it]; if (stamp[nd] === mark) continue; stamp[nd] = mark;
        for (let ii = -1 - L[nd], e = ii + Rr[nd]; ii < e; ii++) {
          const f = order[ii]; if (f === skip) continue;
          const a = F[f * 3] * 3, b = F[f * 3 + 1] * 3, c2 = F[f * 3 + 2] * 3;
          const ax = V[a], ay = V[a + 1], az = V[a + 2];
          const e1x = V[b] - ax, e1y = V[b + 1] - ay, e1z = V[b + 2] - az, e2x = V[c2] - ax, e2y = V[c2 + 1] - ay, e2z = V[c2 + 2] - az;
          const px = dy * e2z - dz * e2y, py = dz * e2x - dx * e2z, pz = dx * e2y - dy * e2x, det = e1x * px + e1y * py + e1z * pz;
          if (det === 0) continue;
          const inv = 1 / det, sx = ox - ax, sy = oy - ay, sz = oz - az, u = (sx * px + sy * py + sz * pz) * inv;
          if (u < 0 || u > 1) continue;
          const qx = sy * e1z - sz * e1y, qy = sz * e1x - sx * e1z, qz = sx * e1y - sy * e1x, v = (dx * qx + dy * qy + dz * qz) * inv;
          if (v < 0 || u + v > 1) continue;
          const t = (e2x * qx + e2y * qy + e2z * qz) * inv;
          if (t > lo && t < tmax) {
            if (nc === G.cr.length) { const r2 = new Int32Array(nc * 2); r2.set(G.cr); G.cr = r2; const t2 = new Float64Array(nc * 2); t2.set(G.ct); G.ct = t2; const f2 = new Int32Array(nc * 2); f2.set(G.cf); G.cf = f2; }
            // in the walk's visiting order (insertion sort: a handful at most)
            const r = rank[f]; let m = nc++;
            while (m > 0 && G.cr[m - 1] > r) { G.cr[m] = G.cr[m - 1]; G.ct[m] = G.ct[m - 1]; G.cf[m] = G.cf[m - 1]; m--; }
            G.cr[m] = r; G.ct[m] = t; G.cf[m] = f;
          }
        }
      }
    }
    // replay: accepted faces in visiting order, each nearer than the one before
    const ix = 1 / dx, iy = 1 / dy, iz = 1 / dz;
    const xa = ix >= 0 ? 0 : 3, xb = 3 - xa, ya = iy >= 0 ? 1 : 4, yb = 5 - ya, za = iz >= 0 ? 2 : 5, zb = 7 - za;
    let best = tmax, bestF = -1, na = 0;
    const accR = G.ar, accT = G.at;
    for (let ci = 0; ci < nc; ci++) {
      const f = G.cf[ci], t = G.ct[ci];
      let ok = true;
      for (let nd = leafOf[f]; nd >= 0 && ok; nd = parent[nd]) {
        const o = nd * 6;
        let t0 = (B[o + xa] - ox) * ix, t1 = (B[o + xb] - ox) * ix;
        const ty0 = (B[o + ya] - oy) * iy, ty1 = (B[o + yb] - oy) * iy;
        if (ty0 > t0) t0 = ty0; if (ty1 < t1) t1 = ty1;
        const tz0 = (B[o + za] - oz) * iz, tz1 = (B[o + zb] - oz) * iz;
        if (tz0 > t0) t0 = tz0; if (tz1 < t1) t1 = tz1;
        // the distance known when the walk reaches this box: that of the last face accepted before it
        const fr = firstRank[nd]; let bb = tmax;
        for (let q = na - 1; q >= 0; q--) if (accR[q] < fr) { bb = accT[q]; break; }
        if (!(t0 <= t1) || t1 < 0 || t0 > bb) ok = false;
      }
      if (!ok || !(t > lo && t < best)) continue;
      if (any) return true;
      if (na === accR.length) { const r2 = new Int32Array(na * 2); r2.set(accR); G.ar = r2; const t2 = new Float64Array(na * 2); t2.set(accT); G.at = t2; return short(ox, oy, oz, dx, dy, dz, tmax, skip, tmin, any); }
      accR[na] = G.cr[ci]; accT[na] = t; na++;
      best = t; bestF = f;
    }
    if (any) return false;
    api_.face = bestF;
    return best;
  };
  // visiting order of the walk (a node, then its right subtree, then its left one), parents, and the grid of leaves
  let rank = null, firstRank = null, leafOf = null, parent = null;
  const gridOfLeaves = () => {
    if (!n) return false;
    rank = new Int32Array(nf); leafOf = new Int32Array(nf); firstRank = new Int32Array(nn); parent = new Int32Array(nn);
    parent[0] = -1;
    const st = new Int32Array(256); let sp = 0, cnt = 0, nleaf = 0; st[sp++] = 0;
    while (sp) {
      const nd = st[--sp]; firstRank[nd] = cnt;
      if (L[nd] < 0) { nleaf++; for (let i = -1 - L[nd], e = i + Rr[nd]; i < e; i++) { rank[order[i]] = cnt++; leafOf[order[i]] = nd; } }
      else { parent[L[nd]] = nd; parent[Rr[nd]] = nd; st[sp++] = L[nd]; st[sp++] = Rr[nd]; }
    }
    const mn = [B[0], B[1], B[2]], ext = [B[3] - B[0], B[4] - B[1], B[5] - B[2]];
    const scale = Math.max(Math.abs(B[0]), Math.abs(B[1]), Math.abs(B[2]), Math.abs(B[3]), Math.abs(B[4]), Math.abs(B[5]));
    if (!(scale < Infinity)) return false;
    for (let k = 0; k < 3; k++) if (!(ext[k] > 0)) ext[k] = Math.max(1e-30, scale * 1e-12);
    const target = Math.min(8 * nleaf, 1 << 22), base = Math.cbrt(target / (ext[0] * ext[1] * ext[2]));
    const res = [0, 1, 2].map((k) => Math.max(1, Math.min(256, Math.ceil(ext[k] * base) || 1)));
    const hs = [ext[0] / res[0], ext[1] / res[1], ext[2] / res[2]];
    const cell = (x, k) => { const c = Math.floor((x - mn[k]) / hs[k]); return c < 0 ? 0 : c >= res[k] ? res[k] - 1 : c; };
    const ncell = res[0] * res[1] * res[2], start = new Int32Array(ncell + 1);
    let total = 0;
    for (let pass = 0; pass < 2; pass++) {
      const items = pass ? new Int32Array(total) : null, fill = pass ? start.slice(0, ncell) : null;
      for (let nd = 0; nd < nn; nd++) {
        if (L[nd] >= 0) continue;
        const o = nd * 6, i0 = cell(B[o], 0), i1 = cell(B[o + 3], 0), j0 = cell(B[o + 1], 1), j1 = cell(B[o + 4], 1), k0 = cell(B[o + 2], 2), k1 = cell(B[o + 5], 2);
        if (!pass) { total += (i1 - i0 + 1) * (j1 - j0 + 1) * (k1 - k0 + 1); if (total > 6e7) return false; }
        for (let i = i0; i <= i1; i++) for (let j = j0; j <= j1; j++) for (let k = k0; k <= k1; k++) {
          const c = (i * res[1] + j) * res[2] + k;
          if (pass) items[fill[c]++] = nd; else start[c + 1]++;
        }
      }
      if (!pass) for (let c = 0; c < ncell; c++) start[c + 1] += start[c];
      else return { cell, res, start, items, scale, stamp: new Int32Array(nn), mark: 0, cr: new Int32Array(16), ct: new Float64Array(16), cf: new Int32Array(16), ar: new Int32Array(16), at: new Float64Array(16) };
    }
    return false;
  };
  const hit = (ox, oy, oz, dx, dy, dz, tmax, skip, tmin) => short(ox, oy, oz, dx, dy, dz, tmax, skip, tmin, false);
  const any = (ox, oy, oz, dx, dy, dz, tmax, skip, tmin) => short(ox, oy, oz, dx, dy, dz, tmax, skip, tmin, true);
  const api_ = { hit, any, face: -1 };   // face: the face the last hit() found (-1 for none)
  return api_;
}
// rotation by angle a (radians) about axis n, row-major 3x3
function rotationMatrix(n, a) {
  const l = Math.hypot(n[0], n[1], n[2]), x = n[0] / l, y = n[1] / l, z = n[2] / l, c = Math.cos(a), s = Math.sin(a), t = 1 - c;
  return [t * x * x + c, t * x * y - s * z, t * x * z + s * y, t * x * y + s * z, t * y * y + c, t * y * z - s * x, t * x * z - s * y, t * y * z + s * x, t * z * z + c];
}
/* returns { soup, count, volume, hollows } : the filling as a triangle soup (to be merged with the model) */
function hollowFill(mesh, radius, voxel, variant) {
  // the voxel lattice is turned a few degrees against the model axes, so no face of the filling lies in (or a hair
  // away from) the plane of a flat model face; flat faces are usually axis-aligned. Variants turn it differently.
  const turns = [[[0.57, 0.71, 0.41], 0.13], [[-0.33, 0.52, 0.79], 0.11], [[0.68, -0.25, 0.69], 0.15]];
  const tv = turns[(variant | 0) % turns.length];
  const Q = rotationMatrix(tv[0], tv[1]);
  const VR = new Float64Array(mesh.nv * 3);
  for (let v = 0; v < mesh.nv; v++) { const x = mesh.V[v * 3], y = mesh.V[v * 3 + 1], z = mesh.V[v * 3 + 2]; for (let r = 0; r < 3; r++) VR[v * 3 + r] = Q[r * 3] * x + Q[r * 3 + 1] * y + Q[r * 3 + 2] * z; }
  const bb = bbox(VR, mesh.nv);
  const h = voxel, R = radius / h;                       // radius in voxels
  const pad = Math.ceil(R) + 3;
  const shift = [[0.2371, 0.3119, 0.1731], [0.4127, 0.1583, 0.3361], [0.0917, 0.4453, 0.2647]][(variant | 0) % 3];
  const org = [0, 1, 2].map((k) => bb.min[k] - (pad + shift[k]) * h), dims = [0, 1, 2].map((k) => Math.ceil(bb.size[k] / h) + 2 * pad + 2);
  const [nx, ny, nz] = dims, N = nx * ny * nz;
  const solid = voxelSolid(VR, mesh.F, mesh.nf, mesh.dead, org, h, dims);
  // ball centres: empty voxels at least R away from the solid, connected to the grid border
  const D = edt(solid, dims), R2 = R * R;
  const reach = new Uint8Array(N), queue = new Int32Array(N); let qn = 0;
  const sxy = ny * nz;
  for (let i = 0; i < nx; i++) for (let j = 0; j < ny; j++) for (let k = 0; k < nz; k++) if (i === 0 || j === 0 || k === 0 || i === nx - 1 || j === ny - 1 || k === nz - 1) {
    const v = (i * ny + j) * nz + k; if (!reach[v] && D[v] >= R2) { reach[v] = 1; queue[qn++] = v; }
  }
  for (let qi = 0; qi < qn; qi++) {
    const v = queue[qi], k = v % nz, j = ((v / nz) | 0) % ny, i = (v / sxy) | 0;
    let u;
    if (i > 0) { u = v - sxy; if (!reach[u] && D[u] >= R2) { reach[u] = 1; queue[qn++] = u; } }
    if (i < nx - 1) { u = v + sxy; if (!reach[u] && D[u] >= R2) { reach[u] = 1; queue[qn++] = u; } }
    if (j > 0) { u = v - nz; if (!reach[u] && D[u] >= R2) { reach[u] = 1; queue[qn++] = u; } }
    if (j < ny - 1) { u = v + nz; if (!reach[u] && D[u] >= R2) { reach[u] = 1; queue[qn++] = u; } }
    if (k > 0) { u = v - 1; if (!reach[u] && D[u] >= R2) { reach[u] = 1; queue[qn++] = u; } }
    if (k < nz - 1) { u = v + 1; if (!reach[u] && D[u] >= R2) { reach[u] = 1; queue[qn++] = u; } }
  }
  // space the ball reaches: within R of a reachable centre
  const Dc = edt(reach, dims);
  const fill = new Uint8Array(N); let filled = 0;
  for (let v = 0; v < N; v++) if (!solid[v] && Dc[v] > R2) { fill[v] = 1; filled++; }
  if (!filled) return null;
  // group into hollows and drop specks (a few voxels in a crevice)
  const comp = new Int32Array(N).fill(-1), sizes = []; let nc = 0;
  for (let s = 0; s < N; s++) {
    if (!fill[s] || comp[s] >= 0) continue;
    let head = 0, tail = 0; queue[tail++] = s; comp[s] = nc;
    while (head < tail) {
      const v = queue[head++], k = v % nz, j = ((v / nz) | 0) % ny, i = (v / sxy) | 0;
      let u;
      if (i > 0 && fill[u = v - sxy] && comp[u] < 0) { comp[u] = nc; queue[tail++] = u; }
      if (i < nx - 1 && fill[u = v + sxy] && comp[u] < 0) { comp[u] = nc; queue[tail++] = u; }
      if (j > 0 && fill[u = v - nz] && comp[u] < 0) { comp[u] = nc; queue[tail++] = u; }
      if (j < ny - 1 && fill[u = v + nz] && comp[u] < 0) { comp[u] = nc; queue[tail++] = u; }
      if (k > 0 && fill[u = v - 1] && comp[u] < 0) { comp[u] = nc; queue[tail++] = u; }
      if (k < nz - 1 && fill[u = v + 1] && comp[u] < 0) { comp[u] = nc; queue[tail++] = u; }
    }
    sizes.push(tail); nc++;
  }
  // how deep each hollow reaches in from its opening (voxel steps from a fill voxel next to space the ball reaches);
  // shallow ones are surface detail (grooves, engraving, serrations) and stay open
  const dist = new Int32Array(N).fill(-1); let qh = 0, qt = 0;
  const open = (u) => !solid[u] && !fill[u];
  for (let v = 0; v < N; v++) {
    if (!fill[v]) continue;
    const k = v % nz, j = ((v / nz) | 0) % ny, i = (v / (ny * nz)) | 0;
    if ((i > 0 && open(v - ny * nz)) || (i < nx - 1 && open(v + ny * nz)) || (j > 0 && open(v - nz)) || (j < ny - 1 && open(v + nz)) || (k > 0 && open(v - 1)) || (k < nz - 1 && open(v + 1))) { dist[v] = 0; queue[qt++] = v; }
  }
  while (qh < qt) {
    const v = queue[qh++], k = v % nz, j = ((v / nz) | 0) % ny, i = (v / sxy) | 0, d = dist[v] + 1;
    let u;
    if (i > 0 && fill[u = v - sxy] && dist[u] < 0) { dist[u] = d; queue[qt++] = u; }
    if (i < nx - 1 && fill[u = v + sxy] && dist[u] < 0) { dist[u] = d; queue[qt++] = u; }
    if (j > 0 && fill[u = v - nz] && dist[u] < 0) { dist[u] = d; queue[qt++] = u; }
    if (j < ny - 1 && fill[u = v + nz] && dist[u] < 0) { dist[u] = d; queue[qt++] = u; }
    if (k > 0 && fill[u = v - 1] && dist[u] < 0) { dist[u] = d; queue[qt++] = u; }
    if (k < nz - 1 && fill[u = v + 1] && dist[u] < 0) { dist[u] = d; queue[qt++] = u; }
  }
  const depth = new Int32Array(nc).fill(-1);             // -1: no opening at this voxel size
  for (let v = 0; v < N; v++) if (fill[v] && dist[v] > depth[comp[v]]) depth[comp[v]] = dist[v];
  const minVox = Math.max(8, Math.round(R * R * R)), minDepth = Math.max(6, Math.ceil(4 * R));
  let hollows = 0, vol = 0;
  const keep = new Uint8Array(nc);
  for (let c = 0; c < nc; c++) if (sizes[c] >= minVox && (depth[c] < 0 || depth[c] >= minDepth)) { keep[c] = 1; hollows++; vol += sizes[c]; }
  if (!hollows) return null;
  if (api._hollowDbg) Object.assign(api._hollowDbg, { Dc, R2, Q, org, h, dims, comp, dist, keep, depth, sizes, solid, fill });
  // every kept hollow is filled whole (sealing only its opening is not enough: a slit thinner than a voxel would
  // leave it open). The filling overlaps the model by two voxels so the exact merge meets solid material, not a
  // touching face, and hairline gaps next to the hollow are covered too.
  const inside = new Uint8Array(N);
  for (let v = 0; v < N; v++) if (fill[v] && keep[comp[v]]) inside[v] = 1;
  // each layer adds the solid voxels among the 26 neighbours of the grown ones: a 3x3x3 dilation, done one axis at a
  // time (the same set)
  let grown = inside;
  {
    const da = new Uint8Array(N), db = new Uint8Array(N);
    for (let layer = 0; layer < 2; layer++) {
      for (let r = 0; r < nx * ny; r++) {   // along k: grown -> da
        const b = r * nz;
        for (let k = 0; k < nz; k++) da[b + k] = grown[b + k] | (k > 0 ? grown[b + k - 1] : 0) | (k < nz - 1 ? grown[b + k + 1] : 0);
      }
      for (let i = 0; i < nx; i++) for (let j = 0; j < ny; j++) {   // along j: da -> db
        const b = (i * ny + j) * nz;
        for (let k = 0; k < nz; k++) db[b + k] = da[b + k] | (j > 0 ? da[b + k - nz] : 0) | (j < ny - 1 ? da[b + k + nz] : 0);
      }
      const next = new Uint8Array(N);
      for (let i = 0; i < nx; i++) {   // along i: db -> da, then the new layer
        const b0 = i * sxy;
        for (let t = 0; t < sxy; t++) {
          const v = b0 + t, d = db[v] | (i > 0 ? db[v - sxy] : 0) | (i < nx - 1 ? db[v + sxy] : 0);
          next[v] = grown[v] || (d && solid[v]) ? 1 : 0;
        }
      }
      grown = next;
    }
  }
  // the boundary of the voxels, made a 2-manifold first: no two voxels may touch only along an edge or at a
  // corner (inside or outside), so every edge of the surface has two faces and every vertex one fan
  const blockBad = new Uint8Array(256);
  for (let mask = 0; mask < 256; mask++) {
    const parts = (want) => { let seen = 0, n = 0; for (let s0 = 0; s0 < 8; s0++) { if (((mask >> s0) & 1) !== want || (seen >> s0) & 1) continue; n++; const st = [s0]; seen |= 1 << s0; while (st.length) { const x = st.pop(); for (const bit of [1, 2, 4]) { const y = x ^ bit; if (((mask >> y) & 1) === want && !((seen >> y) & 1)) { seen |= 1 << y; st.push(y); } } } } return n; };
    blockBad[mask] = parts(1) > 1 || parts(0) > 1 ? 1 : 0;
  }
  const sx = ny * nz, sy = nz;
  // The blocks are scanned in order and fixed in place. A row of blocks (fixed i, j) is scanned again only when one
  // of its voxels was set since its last scan began: otherwise every block of it has the mask it had then, and none
  // was bad (a bad block sets its voxels). Each scanned row reads the 2 x 2 columns at k and at k + 1; the k + 1 half
  // of one block is the k half of the next unless the block was set.
  {
    const rows = (nx - 1) * (ny - 1);
    let need = new Uint8Array(Math.max(1, rows)).fill(1), needNext = new Uint8Array(Math.max(1, rows));
    const touch = (i, j) => {   // the voxels of block row (i, j) were set: rows (i-1..i+1, j-1..j+1) may change
      for (let a = Math.max(0, i - 1); a <= Math.min(nx - 2, i + 1); a++) for (let b = Math.max(0, j - 1); b <= Math.min(ny - 2, j + 1); b++) {
        if (a < i || (a === i && b <= j)) needNext[a * (ny - 1) + b] = 1; else need[a * (ny - 1) + b] = 1;
      }
    };
    for (let round = 0; round < 50; round++) {
      let changed = 0;
      for (let i = 0; i < nx - 1; i++) for (let j = 0; j < ny - 1; j++) {
        if (!need[i * (ny - 1) + j]) continue;
        const v0 = (i * ny + j) * nz;
        let set = false;
        let low = (grown[v0] ? 1 : 0) | (grown[v0 + sx] ? 2 : 0) | (grown[v0 + sy] ? 4 : 0) | (grown[v0 + sx + sy] ? 8 : 0);
        for (let k = 0; k < nz - 1; k++) {
          const v = v0 + k + 1;
          const high = (grown[v] ? 1 : 0) | (grown[v + sx] ? 2 : 0) | (grown[v + sy] ? 4 : 0) | (grown[v + sx + sy] ? 8 : 0);
          if (!blockBad[low | (high << 4)]) { low = high; continue; }
          const w = v - 1;
          grown[w] = 1; grown[w + sx] = 1; grown[w + sy] = 1; grown[w + sx + sy] = 1; grown[v] = 1; grown[v + sx] = 1; grown[v + sy] = 1; grown[v + sx + sy] = 1;
          changed++; set = true; low = 15;
        }
        if (set) touch(i, j);
      }
      if (!changed) break;
      const t = need; need = needNext; needNext = t; needNext.fill(0);
    }
  }
  // close pockets the voxels enclose (after the fix no pocket touches the outside at an edge or corner), so the
  // filling has no cavities
  {
    const outside = new Uint8Array(N); let qh2 = 0, qt2 = 0;
    for (let i = 0; i < nx; i++) for (let j = 0; j < ny; j++) for (let k = 0; k < nz; k++) if (i === 0 || j === 0 || k === 0 || i === nx - 1 || j === ny - 1 || k === nz - 1) {
      const v = (i * ny + j) * nz + k; if (!grown[v] && !outside[v]) { outside[v] = 1; queue[qt2++] = v; }
    }
    while (qh2 < qt2) {
      const v = queue[qh2++], k = v % nz, j = ((v / nz) | 0) % ny, i = (v / sxy) | 0;
      let u;
      if (i > 0 && !grown[u = v - sxy] && !outside[u]) { outside[u] = 1; queue[qt2++] = u; }
      if (i < nx - 1 && !grown[u = v + sxy] && !outside[u]) { outside[u] = 1; queue[qt2++] = u; }
      if (j > 0 && !grown[u = v - nz] && !outside[u]) { outside[u] = 1; queue[qt2++] = u; }
      if (j < ny - 1 && !grown[u = v + nz] && !outside[u]) { outside[u] = 1; queue[qt2++] = u; }
      if (k > 0 && !grown[u = v - 1] && !outside[u]) { outside[u] = 1; queue[qt2++] = u; }
      if (k < nz - 1 && !grown[u = v + 1] && !outside[u]) { outside[u] = 1; queue[qt2++] = u; }
    }
    for (let v = 0; v < N; v++) if (!outside[v]) grown[v] = 1;
  }
  const verts = [], tris = [], vmap = new Map();
  const vid = (i, j, k) => { const key = (i * (ny + 1) + j) * (nz + 1) + k; let id = vmap.get(key); if (id === undefined) { id = verts.length / 3; vmap.set(key, id); const x = org[0] + i * h, y = org[1] + j * h, z = org[2] + k * h; verts.push(Q[0] * x + Q[3] * y + Q[6] * z, Q[1] * x + Q[4] * y + Q[7] * z, Q[2] * x + Q[5] * y + Q[8] * z); } return id; };
  for (let i = 0; i < nx; i++) for (let j = 0; j < ny; j++) for (let k = 0; k < nz; k++) {
    const v = (i * ny + j) * nz + k; if (!grown[v]) continue;
    // corners of the voxel [i,i+1]x[j,j+1]x[k,k+1]; each face wound counter-clockwise seen from outside
    if (i === 0 || !grown[v - sx]) { const a0 = vid(i, j, k), a1 = vid(i, j, k + 1), a2 = vid(i, j + 1, k + 1), a3 = vid(i, j + 1, k); tris.push(a0, a1, a2, a0, a2, a3); }
    if (i === nx - 1 || !grown[v + sx]) { const a0 = vid(i + 1, j, k), a1 = vid(i + 1, j + 1, k), a2 = vid(i + 1, j + 1, k + 1), a3 = vid(i + 1, j, k + 1); tris.push(a0, a1, a2, a0, a2, a3); }
    if (j === 0 || !grown[v - sy]) { const a0 = vid(i, j, k), a1 = vid(i + 1, j, k), a2 = vid(i + 1, j, k + 1), a3 = vid(i, j, k + 1); tris.push(a0, a1, a2, a0, a2, a3); }
    if (j === ny - 1 || !grown[v + sy]) { const a0 = vid(i, j + 1, k), a1 = vid(i, j + 1, k + 1), a2 = vid(i + 1, j + 1, k + 1), a3 = vid(i + 1, j + 1, k); tris.push(a0, a1, a2, a0, a2, a3); }
    if (k === 0 || !grown[v - 1]) { const a0 = vid(i, j, k), a1 = vid(i, j + 1, k), a2 = vid(i + 1, j + 1, k), a3 = vid(i + 1, j, k); tris.push(a0, a1, a2, a0, a2, a3); }
    if (k === nz - 1 || !grown[v + 1]) { const a0 = vid(i, j, k + 1), a1 = vid(i + 1, j, k + 1), a2 = vid(i + 1, j + 1, k + 1), a3 = vid(i, j + 1, k + 1); tris.push(a0, a1, a2, a0, a2, a3); }
  }
  const soup = new Float32Array(tris.length * 3);
  for (let t = 0; t < tris.length; t++) { const v = tris[t]; soup[t * 3] = verts[v * 3]; soup[t * 3 + 1] = verts[v * 3 + 1]; soup[t * 3 + 2] = verts[v * 3 + 2]; }
  return { soup, count: tris.length / 3, volume: vol * h * h * h, hollows };
}

/* ------------------------------------------------------------------ export */
function exportBinarySTL(V, F, nf, name) {
  const buf = new ArrayBuffer(84 + nf * 50); const dv = new DataView(buf); const u8 = new Uint8Array(buf);
  const header = ('STL Repair (local) ' + (name || '')).slice(0, 80);
  for (let i = 0; i < header.length; i++) u8[i] = header.charCodeAt(i) & 0x7f;
  dv.setUint32(80, nf, true);
  let o = 84; const n = [0, 0, 0];
  for (let f = 0; f < nf; f++) {
    faceNormalInto(V, F, f, n);
    dv.setFloat32(o, n[0], true); dv.setFloat32(o + 4, n[1], true); dv.setFloat32(o + 8, n[2], true);
    for (let k = 0; k < 3; k++) { const v = F[f * 3 + k] * 3; dv.setFloat32(o + 12 + k * 12, V[v], true); dv.setFloat32(o + 16 + k * 12, V[v + 1], true); dv.setFloat32(o + 20 + k * 12, V[v + 2], true); }
    dv.setUint16(o + 48, 0, true); o += 50;
  }
  return buf;
}
function exportAsciiSTL(V, F, nf, name) {
  const parts = ['solid ' + (name || 'repaired').replace(/\s+/g, '_') + '\n']; const n = [0, 0, 0];
  const g = (x) => Number.isFinite(x) ? (Math.round(x * 1e6) / 1e6).toString() : '0';
  for (let f = 0; f < nf; f++) {
    faceNormalInto(V, F, f, n);
    parts.push(`facet normal ${g(n[0])} ${g(n[1])} ${g(n[2])}\n  outer loop\n`);
    for (let k = 0; k < 3; k++) { const v = F[f * 3 + k] * 3; parts.push(`    vertex ${g(V[v])} ${g(V[v + 1])} ${g(V[v + 2])}\n`); }
    parts.push('  endloop\nendfacet\n');
  }
  parts.push('endsolid ' + (name || 'repaired').replace(/\s+/g, '_') + '\n');
  return parts.join('');
}

/* --------------------------------------------------------------- zip (store) */
const CRC_TABLE = (() => { const t = new Uint32Array(256); for (let i = 0; i < 256; i++) { let c = i; for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1); t[i] = c >>> 0; } return t; })();
function crc32(u8) { let c = 0xFFFFFFFF; for (let i = 0; i < u8.length; i++) c = CRC_TABLE[(c ^ u8[i]) & 0xFF] ^ (c >>> 8); return (c ^ 0xFFFFFFFF) >>> 0; }
function makeZip(entries) { // [{name, data: Uint8Array}]
  const enc = new TextEncoder(); const locals = [], centrals = []; let offset = 0;
  const d = new Date(); const dosTime = ((d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1)) & 0xffff; const dosDate = (((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate()) & 0xffff;
  for (const e of entries) {
    const name = enc.encode(e.name); const data = e.data; const crc = crc32(data);
    const lh = new Uint8Array(30 + name.length); const dv = new DataView(lh.buffer);
    dv.setUint32(0, 0x04034b50, true); dv.setUint16(4, 20, true); dv.setUint16(6, 0x0800, true); dv.setUint16(8, 0, true); dv.setUint16(10, dosTime, true); dv.setUint16(12, dosDate, true);
    dv.setUint32(14, crc, true); dv.setUint32(18, data.length, true); dv.setUint32(22, data.length, true); dv.setUint16(26, name.length, true); dv.setUint16(28, 0, true); lh.set(name, 30);
    const ch = new Uint8Array(46 + name.length); const cv = new DataView(ch.buffer);
    cv.setUint32(0, 0x02014b50, true); cv.setUint16(4, 20, true); cv.setUint16(6, 20, true); cv.setUint16(8, 0x0800, true); cv.setUint16(10, 0, true); cv.setUint16(12, dosTime, true); cv.setUint16(14, dosDate, true);
    cv.setUint32(16, crc, true); cv.setUint32(20, data.length, true); cv.setUint32(24, data.length, true); cv.setUint16(28, name.length, true); cv.setUint16(30, 0, true); cv.setUint16(32, 0, true); cv.setUint16(34, 0, true); cv.setUint16(36, 0, true); cv.setUint32(38, 0, true); cv.setUint32(42, offset, true); ch.set(name, 46);
    locals.push(lh, data); centrals.push(ch); offset += lh.length + data.length;
  }
  const cdSize = centrals.reduce((s, c) => s + c.length, 0);
  const end = new Uint8Array(22); const ev = new DataView(end.buffer);
  ev.setUint32(0, 0x06054b50, true); ev.setUint16(4, 0, true); ev.setUint16(6, 0, true); ev.setUint16(8, entries.length, true); ev.setUint16(10, entries.length, true); ev.setUint32(12, cdSize, true); ev.setUint32(16, offset, true); ev.setUint16(20, 0, true);
  const total = offset + cdSize + 22; const out = new Uint8Array(total); let p = 0;
  for (const part of locals) { out.set(part, p); p += part.length; } for (const c of centrals) { out.set(c, p); p += c.length; } out.set(end, p);
  return out;
}

/* ------------------------------------------------------ synthetic test meshes */
const synth = (() => {
  function soup() { const t = []; return { t, tri(a, b, c) { t.push(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2]); }, quad(a, b, c, d) { this.tri(a, b, c); this.tri(a, c, d); }, done() { return { tris: Float32Array.from(t), normals: null, count: t.length / 9, format: 'synthetic', header: 'synthetic' }; } }; }
  function box(s, x0, y0, z0, x1, y1, z1) {
    const p = (x, y, z) => [x, y, z];
    const a = p(x0, y0, z0), b = p(x1, y0, z0), c = p(x1, y1, z0), d = p(x0, y1, z0), e = p(x0, y0, z1), f = p(x1, y0, z1), g = p(x1, y1, z1), h = p(x0, y1, z1);
    s.quad(a, d, c, b); s.quad(e, f, g, h); s.quad(a, b, f, e); s.quad(b, c, g, f); s.quad(c, d, h, g); s.quad(d, a, e, h);
  }
  function cylinder(s, cx, cy, z0, z1, r, n, opts) {
    opts = opts || {}; const ring = (z) => { const o = []; for (let i = 0; i < n; i++) { const a = i / n * Math.PI * 2; o.push([cx + r * Math.cos(a), cy + r * Math.sin(a), z]); } return o; };
    const lo = ring(z0), hi = ring(z1);
    for (let i = 0; i < n; i++) { const j = (i + 1) % n; if (opts.skipSide && opts.skipSide.includes(i)) continue; s.quad(lo[i], lo[j], hi[j], hi[i]); }
    const cb = [cx, cy, z0], ct = [cx, cy, z1];
    for (let i = 0; i < n; i++) { const j = (i + 1) % n; if (!opts.noBottom) s.tri(cb, lo[j], lo[i]); if (!opts.noTop) { if (opts.flipTop && opts.flipTop.includes(i)) s.tri(ct, hi[j], hi[i]); else s.tri(ct, hi[i], hi[j]); } }
  }
  return {
    soup, box, cylinder,
    cube(size) { const s = soup(); box(s, 0, 0, 0, size, size, size); return s.done(); },
    demoPart() {
      const s = soup();
      // base plate with a missing quad on top (planar hole)
      const p = (x, y, z) => [x, y, z];
      const x0 = -30, x1 = 30, y0 = -20, y1 = 20, z0 = 0, z1 = 6;
      const a = p(x0, y0, z0), b = p(x1, y0, z0), c = p(x1, y1, z0), d = p(x0, y1, z0), e = p(x0, y0, z1), f = p(x1, y0, z1), g = p(x1, y1, z1), h = p(x0, y1, z1);
      s.quad(a, d, c, b); s.quad(a, b, f, e); s.quad(b, c, g, f); s.quad(c, d, h, g); s.quad(d, a, e, h);
      // top face tessellated as a grid so we can punch a hole in it
      const nx = 6, ny = 4;
      for (let i = 0; i < nx; i++) for (let j = 0; j < ny; j++) {
        if (i === 1 && j === 1) continue; // planar hole (quad)
        const xa = x0 + (x1 - x0) * i / nx, xb = x0 + (x1 - x0) * (i + 1) / nx, ya = y0 + (y1 - y0) * j / ny, yb = y0 + (y1 - y0) * (j + 1) / ny;
        if (i === 4 && j === 2) { s.quad(p(xa, ya, z1), p(xb, ya, z1), p(xb, yb, z1), p(xa, yb, z1)); s.quad(p(xa, ya, z1), p(xb, ya, z1), p(xb, yb, z1), p(xa, yb, z1)); continue; } // duplicate faces
        if (i === 3 && j === 0) { s.quad(p(xa, yb, z1), p(xb, yb, z1), p(xb, ya, z1), p(xa, ya, z1)); continue; } // inverted quad
        s.quad(p(xa, ya, z1), p(xb, ya, z1), p(xb, yb, z1), p(xa, yb, z1));
      }
      // boss cylinder overlapping the plate (separate shell) with a strip missing (non-planar hole) and flipped cap facets
      cylinder(s, 12, 0, 3, 22, 9, 36, { skipSide: [5, 6, 7], flipTop: [20, 21, 22] });
      // degenerate sliver on the plate edge
      s.tri(p(x0, y0, z0), p(x0 + 10, y0, z0), p(x0 + 5, y0, z0));
      // dangling fin attached to the front bottom edge (non-manifold edge)
      s.tri(p(-10, y0, z0), p(0, y0, z0), p(-5, y0 - 8, z0 - 2));
      // tiny floating shell far away (two coincident triangles, opposite windings)
      s.tri(p(45, 30, 20), p(46, 30, 20), p(45.5, 31, 20)); s.tri(p(45, 30, 20), p(45.5, 31, 20), p(46, 30, 20));
      return s.done();
    },
  };
})();

var api; api = { parseSTL, weldExact, buildTopology, analyze, repair, exportBinarySTL, exportAsciiSTL, makeZip, synth, DEFAULTS, FLAG_FLIPPED, FLAG_FILL, FLAG_SPLIT, fmtInt, Mesh, bbox,
  _boundaryLoops: boundaryLoops, _loopGeometry: loopGeometry, _classifyDegenerate: classifyDegenerate, _faceComponents: faceComponents, _orientationFlips: orientationFlips,
  findSelfIntersections, solidify, removeSlivers, mergeShells, _cdt: cdtTriangulate, windingIndex, hiddenShells, triTriIntersect, hollowFill, rayCaster, _fixTJunctions: fixTJunctions, _fillHoles: fillHoles, _componentOrientation: componentOrientation };
if (typeof module !== 'undefined' && module.exports) module.exports = api;
return api;
})();
