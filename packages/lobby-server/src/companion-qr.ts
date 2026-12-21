// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Offline byte-mode QR for companion links. Use one fixed symbol (version 20-L,
 * mask 0) to keep the encoder and its matrix regression vector small. Long links
 * fall back to Copy Link. Never send pairing material to a QR service.
 */
export function renderCompanionQr(text: string, pixels = 420): string {
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.length > 858) return '';
  const data: number[] = [0x40 | (bytes.length >>> 12), (bytes.length >>> 4) & 255];
  let last = (bytes.length & 15) << 4;
  for (const byte of bytes) {
    data.push(last | (byte >>> 4));
    last = (byte & 15) << 4;
  }
  data.push(last);
  for (let k = 0; data.length < 861; k++) data.push(k % 2 ? 0x11 : 0xec);

  // QR error correction uses 28 parity bytes per block, interleaved after data.
  function multiply(x: number, y: number) {
    let result = 0;
    while (y) {
      if (y & 1) result ^= x;
      y >>>= 1;
      x = (x << 1) ^ (x & 128 ? 0x11d : 0);
    }
    return result;
  }
  const generator = [1];
  for (let i = 0, root = 1; i < 28; i++, root = multiply(root, 2)) {
    generator.push(0);
    for (let j = i + 1; j > 0; j--) generator[j] ^= multiply(root, generator[j - 1]);
  }
  const blocks = Array.from({ length: 8 }, (_, i) => data.splice(0, i < 3 ? 107 : 108));
  const parity = blocks.map(block => {
    const rem = new Uint8Array(28);
    for (const value of block) {
      const lead = value ^ rem[0];
      rem.copyWithin(0, 1);
      rem[27] = 0;
      for (let i = 0; i < 28; i++) rem[i] ^= multiply(lead, generator[i + 1]);
    }
    return rem;
  });
  const code: number[] = [];
  for (let i = 0; i < 108; i++) for (const b of blocks) if (i < b.length) code.push(b[i]);
  for (let i = 0; i < 28; i++) for (const b of parity) code.push(b[i]);

  const n = 97;
  const rows = Array.from({ length: n }, () => new Int8Array(n).fill(-1));
  function target(x: number, y: number, radius: number) {
    for (let a = -radius; a <= radius; a++) for (let b = -radius; b <= radius; b++) {
      if (x+a < 0 || x+a >= n || y+b < 0 || y+b >= n) continue;
      const r = Math.max(Math.abs(a), Math.abs(b));
      rows[y+b][x+a] = Number(radius === 2 ? r !== 1 : r !== 2 && r !== 4);
    }
  }
  target(3, 3, 4);
  target(93, 3, 4);
  target(3, 93, 4);
  const centers = [6, 34, 62, 90];
  for (const x of centers) for (const y of centers) if (rows[y][x] < 0) target(x, y, 2);
  for (let i = 8; i < n - 8; i++) {
    if (rows[i][6] < 0) rows[i][6] = rows[6][i] = 1 - i % 2;
  }
  // Version and format words for the fixed symbol.
  const word = (value: number, width: number, poly: number) => {
    let remainder = value << width;
    for (let i = 31 - Math.clz32(remainder); i >= width; --i) {
      if ((remainder >>> i) & 1) remainder ^= poly << (i - width);
    }
    return (value << width) | remainder;
  };
  const version = word(20, 12, 0x1f25);
  for (let i = 0; i < 18; i++) {
    const x = n - 11 + i % 3, y = Math.floor(i / 3);
    rows[x][y] = rows[y][x] = (version >>> i) & 1;
  }
  const format = word(8, 10, 0x537) ^ 0x5412;
  for (let i = 0; i < 15; i++) {
    const bit = (format >>> i) & 1;
    rows[i < 6 ? i : i < 8 ? i + 1 : n - 15 + i][8] = bit;
    rows[8][i < 8 ? n - 1 - i : i === 8 ? 7 : 14 - i] = bit;
  }
  rows[n - 8][8] = 1;
  let cursor = 0, up = true;
  for (let right = n - 1; right > 0; right -= 2, up = !up) {
    if (right === 6) right--;
    for (let k = 0; k < n; k++) {
      const y = up ? n - 1 - k : k;
      for (let x = right; x >= right - 1; x--) {
        if (rows[y][x] >= 0) continue;
        const bit = (code[cursor >>> 3] >>> (7 - cursor % 8)) & 1;
        rows[y][x] = bit ^ Number((x + y) % 2 === 0);
        cursor++;
      }
    }
  }
  const paths: string[] = [];
  rows.forEach((row, y) => row.forEach((dark, x) => {
    if (dark) paths.push('M' + (x + 4) + ' ' + (y + 4) + 'h1v1h-1z');
  }));
  return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 105 105" width="' + pixels +
    '" height="' + pixels + '" role="img" aria-label="Mobile Companion Pairing QR" shape-rendering="crispEdges">' +
    '<rect width="105" height="105" fill="white"/><path d="' + paths.join('') + '"/></svg>';
}
