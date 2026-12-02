/**
 * Zero-dependency ISO/IEC 18004 QR Code (Byte mode, ECC Level L, Versions 1..10) -> SVG string.
 * Supports up to 271 UTF-8 bytes — plenty for LAN/Tailscale pairing URLs with session tokens.
 */

const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255];
})();

function gfMul(a, b) {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function rsGenerator(degree) {
  let poly = [1];
  for (let i = 0; i < degree; i++) {
    const next = new Array(poly.length + 1).fill(0);
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], GF_EXP[i]);
    }
    poly = next;
  }
  return poly;
}

function rsRemainder(data, ecLen) {
  const gen = rsGenerator(ecLen);
  const res = new Uint8Array(ecLen);
  for (const b of data) {
    const factor = b ^ res[0];
    res.copyWithin(0, 1);
    res[ecLen - 1] = 0;
    if (factor !== 0) {
      for (let i = 0; i < ecLen; i++) res[i] ^= gfMul(gen[i + 1], factor);
    }
  }
  return Array.from(res);
}

// Version 1..10, ECC Level L: [totalCodewords, ecPerBlock, blocksG1, dataG1, blocksG2, dataG2, alignCenters]
const VERSIONS_L = [
  null,
  [26, 7, 1, 19, 0, 0, []],
  [44, 10, 1, 34, 0, 0, [6, 18]],
  [70, 15, 1, 55, 0, 0, [6, 22]],
  [100, 20, 1, 80, 0, 0, [6, 26]],
  [134, 26, 1, 108, 0, 0, [6, 30]],
  [172, 18, 2, 68, 0, 0, [6, 34]],
  [196, 20, 2, 78, 0, 0, [6, 22, 38]],
  [242, 24, 2, 97, 0, 0, [6, 24, 42]],
  [292, 30, 2, 116, 0, 0, [6, 26, 46]],
  [346, 18, 2, 68, 2, 69, [6, 28, 50]],
];

function chooseVersion(byteLen) {
  for (let v = 1; v < VERSIONS_L.length; v++) {
    const [, , b1, d1, b2, d2] = VERSIONS_L[v];
    const capBytes = b1 * d1 + b2 * d2;
    const headerBits = v >= 10 ? 20 : 12; // 4 mode + 8/16 count
    if (headerBits + byteLen * 8 <= capBytes * 8) return v;
  }
  throw new Error('QR payload exceeds max supported length (271 bytes)');
}

function encodeCodewords(bytes, version) {
  const [, ecLen, b1, d1, b2, d2] = VERSIONS_L[version];
  const totalData = b1 * d1 + b2 * d2;
  const bits = [];
  const pushBits = (val, len) => {
    for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1);
  };

  pushBits(0b0100, 4); // Byte mode
  pushBits(bytes.length, version >= 10 ? 16 : 8);
  for (const b of bytes) pushBits(b, 8);
  const term = Math.min(4, totalData * 8 - bits.length);
  pushBits(0, term);
  while (bits.length % 8 !== 0) bits.push(0);

  const data = [];
  for (let i = 0; i < bits.length; i += 8) {
    let byte = 0;
    for (let j = 0; j < 8; j++) byte = (byte << 1) | bits[i + j];
    data.push(byte);
  }
  const padBytes = [0xec, 0x11];
  let pi = 0;
  while (data.length < totalData) {
    data.push(padBytes[pi % 2]);
    pi += 1;
  }

  // Split into blocks & interleave
  const blocks = [];
  let offset = 0;
  for (let i = 0; i < b1; i++) {
    const blk = data.slice(offset, offset + d1);
    offset += d1;
    blocks.push({ d: blk, e: rsRemainder(blk, ecLen) });
  }
  for (let i = 0; i < b2; i++) {
    const blk = data.slice(offset, offset + d2);
    offset += d2;
    blocks.push({ d: blk, e: rsRemainder(blk, ecLen) });
  }

  const out = [];
  const maxD = Math.max(d1, d2);
  for (let i = 0; i < maxD; i++) {
    for (const b of blocks) if (i < b.d.length) out.push(b.d[i]);
  }
  for (let i = 0; i < ecLen; i++) {
    for (const b of blocks) out.push(b.e[i]);
  }
  return out;
}

function formatBits(mask) {
  // ECC Level L = 01
  const data = (0b01 << 3) | mask;
  let rem = data << 10;
  for (let i = 14; i >= 10; i--) {
    if ((rem >>> i) & 1) rem ^= 0x537 << (i - 10);
  }
  return ((data << 10) | rem) ^ 0x5412;
}

function versionBits(version) {
  let rem = version << 12;
  for (let i = 17; i >= 12; i--) {
    if ((rem >>> i) & 1) rem ^= 0x1f25 << (i - 12);
  }
  return (version << 12) | rem;
}

export function generateQrMatrix(text) {
  const bytes = Buffer.from(String(text || ''), 'utf8');
  const version = chooseVersion(bytes.length);
  const size = version * 4 + 17;
  const grid = Array.from({ length: size }, () => new Int8Array(size)); // 0=empty, 1=white, 2=black
  const isFunc = Array.from({ length: size }, () => new Uint8Array(size));

  const setFunc = (r, c, dark) => {
    if (r < 0 || r >= size || c < 0 || c >= size) return;
    grid[r][c] = dark ? 2 : 1;
    isFunc[r][c] = 1;
  };

  const drawFinder = (r0, c0) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
        const dark =
          inOuter &&
          (dr === 0 || dr === 6 || dc === 0 || dc === 6 || (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4));
        setFunc(r0 + dr, c0 + dc, dark);
      }
    }
  };

  drawFinder(0, 0);
  drawFinder(0, size - 7);
  drawFinder(size - 7, 0);

  // Timing patterns
  for (let i = 8; i < size - 8; i++) {
    setFunc(6, i, i % 2 === 0);
    setFunc(i, 6, i % 2 === 0);
  }

  // Alignment patterns
  const centers = VERSIONS_L[version][6];
  for (const r of centers) {
    for (const c of centers) {
      if ((r <= 8 && c <= 8) || (r <= 8 && c >= size - 9) || (r >= size - 9 && c <= 8)) continue;
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const dark = Math.max(Math.abs(dr), Math.abs(dc)) !== 1;
          setFunc(r + dr, c + dc, dark);
        }
      }
    }
  }

  // Reserve format info + dark module
  for (let i = 0; i <= 8; i++) {
    if (!isFunc[8][i]) setFunc(8, i, false);
    if (!isFunc[i][8]) setFunc(i, 8, false);
  }
  for (let i = 0; i < 8; i++) {
    if (!isFunc[8][size - 1 - i]) setFunc(8, size - 1 - i, false);
    if (!isFunc[size - 1 - i][8]) setFunc(size - 1 - i, 8, false);
  }
  setFunc(size - 8, 8, true);

  // Version info for v >= 7
  if (version >= 7) {
    const vb = versionBits(version);
    for (let i = 0; i < 18; i++) {
      const bit = Boolean((vb >>> i) & 1);
      const a = Math.floor(i / 3);
      const b = size - 11 + (i % 3);
      setFunc(a, b, bit);
      setFunc(b, a, bit);
    }
  }

  // Place data bits (mask 0: (r + c) % 2 === 0)
  const codewords = encodeCodewords(bytes, version);
  const mask = 0;
  let bitIdx = 0;
  const totalBits = codewords.length * 8;
  let upward = true;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let step = 0; step < size; step++) {
      const r = upward ? size - 1 - step : step;
      for (let j = 0; j < 2; j++) {
        const c = right - j;
        if (isFunc[r][c]) continue;
        let bit = false;
        if (bitIdx < totalBits) {
          bit = Boolean((codewords[bitIdx >> 3] >>> (7 - (bitIdx & 7))) & 1);
          bitIdx += 1;
        }
        if ((r + c) % 2 === 0) bit = !bit;
        grid[r][c] = bit ? 2 : 1;
      }
    }
    upward = !upward;
  }

  // Write format info for mask 0 (ISO/IEC 18004: MSB bit 14 -> LSB bit 0)
  const fb = formatBits(mask);
  const fBit = idx => Boolean((fb >>> idx) & 1);
  // Top-left copy: row 8 left-to-right (bits 14..7), col 8 bottom-to-top (bits 6..0)
  for (let i = 0; i <= 5; i++) setFunc(8, i, fBit(14 - i));
  setFunc(8, 7, fBit(8));
  setFunc(8, 8, fBit(7));
  setFunc(7, 8, fBit(6));
  for (let i = 0; i <= 5; i++) setFunc(5 - i, 8, fBit(5 - i));
  // Bottom-left (bits 14..8; keep (size - 8, 8) as fixed dark module) & top-right (bits 7..0)
  for (let i = 0; i < 7; i++) setFunc(size - 1 - i, 8, fBit(14 - i));
  setFunc(size - 8, 8, true);
  for (let i = 0; i < 8; i++) setFunc(8, size - 8 + i, fBit(7 - i));

  return grid.map(row => Array.from(row, v => v === 2));
}

export function generateQrSvg(text, quietZone = 3) {
  const mat = generateQrMatrix(text);
  const n = mat.length;
  const total = n + quietZone * 2;
  const rects = [];
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (mat[r][c]) rects.push(`M${c + quietZone},${r + quietZone}h1v1h-1z`);
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" shape-rendering="crispEdges"><rect width="${total}" height="${total}" fill="#fff"/><path d="${rects.join('')}" fill="#18181b"/></svg>`;
}
