// Minimal QR encoder (byte mode, ECC level M, versions 1-15) + PNG/SVG output. No dependencies.
const zlib = require("node:zlib");

// [ecPerBlock, blocks1, data1, blocks2, data2]
const BLOCKS = [null,[10,1,16],[16,1,28],[26,1,44],[18,2,32],[24,2,43],[16,4,27],[18,4,31],[22,2,38,2,39],
  [22,3,36,2,37],[26,4,43,1,44],[30,1,50,4,51],[22,6,36,2,37],[22,8,37,1,38],[24,4,40,5,41],[24,5,41,5,42]];
const ALIGN = [null,[],[6,18],[6,22],[6,26],[6,30],[6,34],[6,22,38],[6,24,42],[6,26,46],[6,28,50],[6,30,54],[6,32,58],[6,34,62],[6,26,46,66],[6,26,48,70]];

const EXP = new Array(512), LOG = new Array(256);
for (let i = 0, x = 1; i < 255; i++) { EXP[i] = x; LOG[x] = i; x <<= 1; if (x & 256) x ^= 0x11d; }
for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255];
const mul = (a, b) => (a && b ? EXP[LOG[a] + LOG[b]] : 0);

function rsEncode(data, n) {
  let gen = [1];
  for (let i = 0; i < n; i++) {
    const next = new Array(gen.length + 1).fill(0);
    gen.forEach((g, j) => { next[j] ^= g; next[j + 1] ^= mul(g, EXP[i]); });
    gen = next;
  }
  const res = new Array(n).fill(0);
  for (const d of data) {
    const f = d ^ res.shift();
    res.push(0);
    for (let i = 0; i < n; i++) res[i] ^= mul(gen[i + 1], f);
  }
  return res;
}

function bch(value, poly, bits) {
  let r = value << bits;
  const deg = 31 - Math.clz32(poly);
  while (r && 31 - Math.clz32(r) >= deg) r ^= poly << (31 - Math.clz32(r) - deg);
  return (value << bits) | r;
}

function encode(text) {
  const bytes = Buffer.from(String(text), "utf8");
  let ver = 0, cap = 0;
  for (let v = 1; v <= 15; v++) {
    const [, b1, d1, b2 = 0, d2 = 0] = BLOCKS[v];
    cap = b1 * d1 + b2 * d2;
    if (4 + (v < 10 ? 8 : 16) + bytes.length * 8 <= cap * 8) { ver = v; break; }
  }
  if (!ver) throw new Error("Text too long for QR");
  const bits = [];
  const put = (val, len) => { for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1); };
  put(4, 4); put(bytes.length, ver < 10 ? 8 : 16);
  for (const b of bytes) put(b, 8);
  put(0, Math.min(4, cap * 8 - bits.length));
  while (bits.length % 8) bits.push(0);
  const data = [];
  for (let i = 0; i < bits.length; i += 8) data.push(parseInt(bits.slice(i, i + 8).join(""), 2));
  for (let p = 0; data.length < cap; p ^= 1) data.push(p ? 0x11 : 0xec);

  const [ec, b1, d1, b2 = 0, d2 = 0] = BLOCKS[ver];
  const blocks = [], ecs = [];
  let off = 0;
  for (let i = 0; i < b1 + b2; i++) {
    const len = i < b1 ? d1 : d2;
    const blk = data.slice(off, off + len); off += len;
    blocks.push(blk); ecs.push(rsEncode(blk, ec));
  }
  const out = [];
  for (let i = 0; i < Math.max(d1, d2); i++) for (const b of blocks) if (i < b.length) out.push(b[i]);
  for (let i = 0; i < ec; i++) for (const b of ecs) out.push(b[i]);

  const size = ver * 4 + 17;
  const m = Array.from({ length: size }, () => new Array(size).fill(0));
  const fixed = Array.from({ length: size }, () => new Array(size).fill(false));
  const set = (r, c, v) => { if (r >= 0 && c >= 0 && r < size && c < size) { m[r][c] = v ? 1 : 0; fixed[r][c] = true; } };
  for (const [r0, c0] of [[0, 0], [0, size - 7], [size - 7, 0]])
    for (let r = -1; r <= 7; r++) for (let c = -1; c <= 7; c++) {
      const d = Math.max(Math.abs(r - 3), Math.abs(c - 3));
      set(r0 + r, c0 + c, d !== 2 && d !== 4);
    }
  for (let i = 8; i < size - 8; i++) { set(6, i, i % 2 === 0); set(i, 6, i % 2 === 0); }
  const al = ALIGN[ver];
  for (const r of al) for (const c of al) {
    if ((r === 6 && c === 6) || (r === 6 && c === al[al.length - 1]) || (c === 6 && r === al[al.length - 1])) continue;
    for (let y = -2; y <= 2; y++) for (let x = -2; x <= 2; x++) set(r + y, c + x, Math.max(Math.abs(x), Math.abs(y)) !== 1);
  }
  const drawFormat = (mask) => {
    const f = bch(mask, 0x537, 10) ^ 0x5412; // ECC M = 00
    const g = (i) => (f >> i) & 1;
    for (let i = 0; i <= 5; i++) set(i, 8, g(i));
    set(7, 8, g(6)); set(8, 8, g(7)); set(8, 7, g(8));
    for (let i = 9; i < 15; i++) set(8, 14 - i, g(i));
    for (let i = 0; i < 8; i++) set(8, size - 1 - i, g(i));
    for (let i = 8; i < 15; i++) set(size - 15 + i, 8, g(i));
    set(size - 8, 8, 1);
  };
  drawFormat(0);
  if (ver >= 7) {
    const v = bch(ver, 0x1f25, 12);
    for (let i = 0; i < 18; i++) {
      const bit = (v >> i) & 1, a = size - 11 + (i % 3), b = Math.floor(i / 3);
      set(b, a, bit); set(a, b, bit);
    }
  }
  let idx = 0;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let i = 0; i < size; i++) for (let j = 0; j < 2; j++) {
      const c = right - j, r = ((right + 1) & 2) === 0 ? size - 1 - i : i;
      if (!fixed[r][c] && idx < out.length * 8) { m[r][c] = (out[idx >> 3] >> (7 - (idx & 7))) & 1; idx++; }
    }
  }
  const MASKS = [(r,c)=>(r+c)%2===0,(r)=>r%2===0,(r,c)=>c%3===0,(r,c)=>(r+c)%3===0,
    (r,c)=>(Math.floor(r/2)+Math.floor(c/3))%2===0,(r,c)=>(r*c)%2+(r*c)%3===0,
    (r,c)=>((r*c)%2+(r*c)%3)%2===0,(r,c)=>((r+c)%2+(r*c)%3)%2===0];
  const apply = (k) => { for (let r = 0; r < size; r++) for (let c = 0; c < size; c++) if (!fixed[r][c] && MASKS[k](r, c)) m[r][c] ^= 1; };
  const penalty = () => {
    let p = 0, dark = 0;
    for (let dir = 0; dir < 2; dir++) for (let a = 0; a < size; a++) {
      let run = 0, prev = -1, line = "";
      for (let b = 0; b < size; b++) {
        const v = dir ? m[b][a] : m[a][b];
        line += v;
        if (v === prev) { run++; if (run === 5) p += 3; else if (run > 5) p++; } else { run = 1; prev = v; }
      }
      p += 40 * (line.split("10111010000").length - 1 + line.split("00001011101").length - 1);
    }
    for (let r = 0; r < size; r++) for (let c = 0; c < size; c++) {
      dark += m[r][c];
      if (r < size - 1 && c < size - 1 && m[r][c] === m[r][c+1] && m[r][c] === m[r+1][c] && m[r][c] === m[r+1][c+1]) p += 3;
    }
    return p + Math.floor(Math.abs((dark * 100) / (size * size) - 50) / 5) * 10;
  };
  let best = 0, bestP = Infinity;
  for (let k = 0; k < 8; k++) { apply(k); drawFormat(k); const p = penalty(); if (p < bestP) { bestP = p; best = k; } apply(k); }
  apply(best); drawFormat(best);
  return m;
}

function svg(text) {
  const m = encode(text), n = m.length + 8;
  let d = "";
  m.forEach((row, r) => row.forEach((v, c) => { if (v) d += `M${c + 4} ${r + 4}h1v1h-1z`; }));
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${n} ${n}" width="480" height="480" shape-rendering="crispEdges"><rect width="${n}" height="${n}" fill="#fff"/><path d="${d}" fill="#0b1224"/></svg>`;
}

const CRC = Array.from({ length: 256 }, (_, n) => { for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1; return n >>> 0; });
function chunk(type, data) {
  const body = Buffer.concat([Buffer.from(type), data]);
  let c = 0xffffffff;
  for (const b of body) c = CRC[(c ^ b) & 255] ^ (c >>> 8);
  const len = Buffer.alloc(4), crc = Buffer.alloc(4);
  len.writeUInt32BE(data.length); crc.writeUInt32BE((c ^ 0xffffffff) >>> 0);
  return Buffer.concat([len, body, crc]);
}
function png(text, scale = 8) {
  const m = encode(text), n = (m.length + 8) * scale;
  const raw = Buffer.alloc((n + 1) * n, 255);
  for (let y = 0; y < n; y++) {
    raw[y * (n + 1)] = 0;
    for (let x = 0; x < n; x++) if (m[Math.floor(y / scale) - 4]?.[Math.floor(x / scale) - 4]) raw[y * (n + 1) + 1 + x] = 0;
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(n, 0); ihdr.writeUInt32BE(n, 4); ihdr[8] = 8; ihdr[9] = 0;
  return Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]), chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}
module.exports = { encode, svg, png };
