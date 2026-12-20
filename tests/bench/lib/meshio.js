/* Mesh file I/O for the benchmark. Shares no code with src/engine.js on purpose: the benchmark is a referee.

   readSTL(buf)              -> { tris: Float64Array (9 per triangle), count, format }
   writeBinarySTL(tris, n)   -> Buffer (float32, normals from winding)
   readOFF/readOBJ/readPLY   -> { V: Float64Array, faces: [[i,j,k,...], ...] }
   polysToTris(V, faces)     -> Float64Array (polygons fan-triangulated from their first corner)
*/
'use strict';

function readSTL(buf) {
  if (!Buffer.isBuffer(buf)) buf = Buffer.from(buf);
  if (buf.length >= 84) {
    const n = buf.readUInt32LE(80);
    if (84 + 50 * n === buf.length) return readBinary(buf, n);
  }
  const head = buf.subarray(0, Math.min(buf.length, 512)).toString('latin1');
  if (/^\s*solid/i.test(head) && /facet|endsolid/i.test(buf.subarray(0, Math.min(buf.length, 4096)).toString('latin1'))) {
    const r = readAscii(buf);
    if (r.count > 0 || buf.length < 84) return r;
  }
  if (buf.length >= 84) {
    // binary with a wrong length: read the whole records that are there (same as most slicers)
    const n = Math.min(buf.readUInt32LE(80), Math.floor((buf.length - 84) / 50));
    const r = readBinary(buf, n); r.format = 'binary(truncated/padded)'; return r;
  }
  return { tris: new Float64Array(0), count: 0, format: 'empty' };
}

function readBinary(buf, n) {
  const tris = new Float64Array(n * 9);
  for (let i = 0; i < n; i++) {
    const o = 84 + 50 * i + 12;
    for (let k = 0; k < 9; k++) tris[i * 9 + k] = buf.readFloatLE(o + 4 * k);
  }
  return { tris, count: n, format: 'binary' };
}

function readAscii(buf) {
  const s = buf.toString('latin1');
  const re = /vertex\s+([^\s]+)\s+([^\s]+)\s+([^\s]+)/gi;
  const out = []; let m;
  while ((m = re.exec(s))) out.push(Math.fround(+m[1]), Math.fround(+m[2]), Math.fround(+m[3]));
  const n = Math.floor(out.length / 9);
  return { tris: Float64Array.from(out.slice(0, n * 9)), count: n, format: 'ascii' };
}

function writeBinarySTL(tris, n, header) {
  n = n === undefined ? tris.length / 9 : n;
  const buf = Buffer.alloc(84 + 50 * n);
  buf.write((header || 'watertight bench').slice(0, 79), 0, 'latin1');
  buf.writeUInt32LE(n, 80);
  for (let i = 0; i < n; i++) {
    const t = i * 9, o = 84 + 50 * i;
    // normals from the float32-rounded corners
    const p = []; for (let k = 0; k < 9; k++) p.push(Math.fround(tris[t + k]));
    const ux = p[3] - p[0], uy = p[4] - p[1], uz = p[5] - p[2], vx = p[6] - p[0], vy = p[7] - p[1], vz = p[8] - p[2];
    let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const l = Math.hypot(nx, ny, nz); if (l > 0) { nx /= l; ny /= l; nz /= l; }
    buf.writeFloatLE(nx, o); buf.writeFloatLE(ny, o + 4); buf.writeFloatLE(nz, o + 8);
    for (let k = 0; k < 9; k++) buf.writeFloatLE(p[k], o + 12 + 4 * k);
  }
  return buf;
}

/* ---- polygon formats ---- */
function tokensNoComments(text) {
  return text.split(/\r?\n/).map((l) => l.replace(/#.*/, '').trim()).filter((l) => l.length);
}

function readOFF(buf) {
  // line based: header ("OFF", "COFF", "NOFF", "STCNOFF"... optionally followed by the counts), counts, nv vertex lines,
  // nf face lines "k i0 ... ik-1 [colour]". Falls back to a token stream when the lines do not have that shape.
  const lines = tokensNoComments(buf.toString('latin1'));
  const m = /^(ST)?(C)?(N)?OFF(?:\s+(.*))?$/.exec(lines[0] || '');
  if (!m) throw new Error('not an OFF file');
  let li = 1, counts;
  if (m[4] && m[4].trim().split(/\s+/).length >= 2) counts = m[4].trim().split(/\s+/).map(Number);
  else counts = lines[li++].split(/\s+/).map(Number);
  const nv = counts[0], nf = counts[1];
  const V = new Float64Array(nv * 3); const faces = [];
  const vl = lines.slice(li, li + nv).map((l) => l.split(/\s+/).map(Number));
  const fl = lines.slice(li + nv, li + nv + nf).map((l) => l.split(/\s+/).map(Number));
  const lineOk = vl.length === nv && vl.every((t) => t.length >= 3) && fl.length === nf && fl.every((t) => t.length >= 1 + t[0]);
  if (lineOk) {
    for (let i = 0; i < nv; i++) { V[i * 3] = vl[i][0]; V[i * 3 + 1] = vl[i][1]; V[i * 3 + 2] = vl[i][2]; }
    for (const t of fl) faces.push(t.slice(1, 1 + t[0]));
    return { V, faces };
  }
  // token stream (no per-vertex or per-face extras possible here)
  const toks = lines.slice(li).join(' ').split(/\s+/).map(Number);
  let p = 0;
  for (let i = 0; i < nv * 3; i++) V[i] = toks[p++];
  for (let f = 0; f < nf; f++) { const k = toks[p++]; faces.push(toks.slice(p, p + k)); p += k; }
  return { V, faces };
}

function readOBJ(buf) {
  // a line ending in a backslash continues on the next line
  const lines = buf.toString('latin1').replace(/\\\r?\n/g, ' ').split(/\r?\n/);
  const v = []; const faces = [];
  for (const raw of lines) {
    const l = raw.trim();
    if (l.startsWith('v ') || l.startsWith('v\t')) { const t = l.split(/\s+/); v.push(+t[1], +t[2], +t[3]); }
    else if (l.startsWith('f ') || l.startsWith('f\t')) {
      const t = l.split(/\s+/).slice(1).filter((x) => x.length);
      const nvNow = v.length / 3;
      faces.push(t.map((x) => { const i = parseInt(x.split('/')[0], 10); return i < 0 ? nvNow + i : i - 1; }));
    }
  }
  return { V: Float64Array.from(v), faces };
}

function readPLY(buf) {
  const end = buf.indexOf('end_header');
  if (end < 0) throw new Error('not a PLY file');
  const nl = buf.indexOf('\n', end);
  const header = buf.subarray(0, nl).toString('latin1').split(/\r?\n/).map((s) => s.trim());
  const fmt = (header.find((l) => l.startsWith('format')) || '').split(/\s+/)[1];
  const elements = []; let cur = null;
  for (const l of header) {
    const t = l.split(/\s+/);
    if (t[0] === 'element') { cur = { name: t[1], count: +t[2], props: [] }; elements.push(cur); }
    else if (t[0] === 'property' && cur) {
      if (t[1] === 'list') cur.props.push({ list: true, ct: t[2], it: t[3], name: t[4] });
      else cur.props.push({ type: t[1], name: t[2] });
    }
  }
  const V = []; const faces = [];
  const isVertex = (e) => e.name === 'vertex';
  const isFace = (e) => e.name === 'face';
  if (fmt === 'ascii') {
    const toks = buf.subarray(nl + 1).toString('latin1').split(/\s+/).filter((x) => x.length).map(Number);
    let p = 0;
    for (const e of elements) for (let i = 0; i < e.count; i++) {
      const rec = {};
      for (const pr of e.props) {
        if (pr.list) { const k = toks[p++]; rec[pr.name] = toks.slice(p, p + k); p += k; } else rec[pr.name] = toks[p++];
      }
      if (isVertex(e)) V.push(rec.x, rec.y, rec.z);
      else if (isFace(e)) faces.push(rec.vertex_indices || rec.vertex_index);
    }
  } else {
    const le = fmt === 'binary_little_endian'; if (!le && fmt !== 'binary_big_endian') throw new Error('unknown PLY format ' + fmt);
    const size = { char: 1, uchar: 1, int8: 1, uint8: 1, short: 2, ushort: 2, int16: 2, uint16: 2, int: 4, uint: 4, int32: 4, uint32: 4, float: 4, float32: 4, double: 8, float64: 8 };
    const rd = (type, o) => {
      switch (type) {
        case 'char': case 'int8': return buf.readInt8(o);
        case 'uchar': case 'uint8': return buf.readUInt8(o);
        case 'short': case 'int16': return le ? buf.readInt16LE(o) : buf.readInt16BE(o);
        case 'ushort': case 'uint16': return le ? buf.readUInt16LE(o) : buf.readUInt16BE(o);
        case 'int': case 'int32': return le ? buf.readInt32LE(o) : buf.readInt32BE(o);
        case 'uint': case 'uint32': return le ? buf.readUInt32LE(o) : buf.readUInt32BE(o);
        case 'float': case 'float32': return le ? buf.readFloatLE(o) : buf.readFloatBE(o);
        case 'double': case 'float64': return le ? buf.readDoubleLE(o) : buf.readDoubleBE(o);
        default: throw new Error('PLY type ' + type);
      }
    };
    let o = nl + 1;
    for (const e of elements) for (let i = 0; i < e.count; i++) {
      const rec = {};
      for (const pr of e.props) {
        if (pr.list) { const k = rd(pr.ct, o); o += size[pr.ct]; const a = []; for (let j = 0; j < k; j++) { a.push(rd(pr.it, o)); o += size[pr.it]; } rec[pr.name] = a; }
        else { rec[pr.name] = rd(pr.type, o); o += size[pr.type]; }
      }
      if (isVertex(e)) V.push(rec.x, rec.y, rec.z);
      else if (isFace(e)) faces.push(rec.vertex_indices || rec.vertex_index);
    }
  }
  return { V: Float64Array.from(V), faces };
}

function polysToTris(V, faces) {
  let n = 0; for (const f of faces) if (f.length >= 3) n += f.length - 2;
  const out = new Float64Array(n * 9); let p = 0;
  const nv = V.length / 3;
  for (const f of faces) {
    if (f.length < 3) continue;
    for (let k = 1; k + 1 < f.length; k++) {
      for (const idx of [f[0], f[k], f[k + 1]]) {
        if (!(idx >= 0 && idx < nv)) throw new Error('face index out of range: ' + idx);
        out[p++] = V[idx * 3]; out[p++] = V[idx * 3 + 1]; out[p++] = V[idx * 3 + 2];
      }
    }
  }
  return out;
}

function readAny(buf, name) {
  const ext = (name.match(/\.([a-z0-9]+)$/i) || [, ''])[1].toLowerCase();
  if (ext === 'stl') { const r = readSTL(buf); return { tris: r.tris, count: r.count, format: 'stl-' + r.format }; }
  let m;
  if (ext === 'off') m = readOFF(buf);
  else if (ext === 'obj') m = readOBJ(buf);
  else if (ext === 'ply') m = readPLY(buf);
  else throw new Error('unsupported format: ' + name);
  const tris = polysToTris(m.V, m.faces);
  return { tris, count: tris.length / 9, format: ext };
}

module.exports = { readSTL, writeBinarySTL, readOFF, readOBJ, readPLY, polysToTris, readAny };
