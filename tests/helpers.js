import fs from 'node:fs';
import zlib from 'node:zlib';

const CRC_TABLE = Array.from({ length: 256 }, (_, value) => {
  let crc = value;
  for (let bit = 0; bit < 8; bit += 1) crc = (crc & 1) ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
  return crc >>> 0;
});

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
}

export { chunk as pngChunk };

export function createInterlacedPng(filePath) {
  const width = 5;
  const height = 5;
  const pixels = Buffer.alloc(width * height * 4);
  for (let index = 0; index < width * height; index += 1) {
    pixels[index * 4] = 20 + index;
    pixels[index * 4 + 1] = 80 + index;
    pixels[index * 4 + 2] = 140 + index;
    pixels[index * 4 + 3] = 255;
  }
  const rows = [];
  const passes = [
    [0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4],
    [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2],
  ];
  for (const [startX, startY, stepX, stepY] of passes) {
    for (let y = startY; y < height; y += stepY) {
      const row = [0];
      for (let x = startX; x < width; x += stepX) {
        const offset = (y * width + x) * 4;
        row.push(...pixels.subarray(offset, offset + 4));
      }
      if (row.length > 1) rows.push(Buffer.from(row));
    }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 6;
  header[12] = 1;
  fs.writeFileSync(filePath, Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', header),
    chunk('IDAT', zlib.deflateSync(Buffer.concat(rows))),
    chunk('IEND', Buffer.alloc(0)),
  ]));
}

export function createShirtPng(filePath, color = [76, 102, 132]) {
  const width = 400;
  const height = 400;
  const pixels = Buffer.alloc(width * height * 4);
  for (let index = 0; index < width * height; index += 1) {
    pixels[index * 4] = 242;
    pixels[index * 4 + 1] = 241;
    pixels[index * 4 + 2] = 237;
    pixels[index * 4 + 3] = 255;
  }
  const polygon = [[170, 82], [138, 91], [94, 113], [40, 183], [93, 225], [120, 194], [120, 330], [280, 330], [280, 194], [307, 225], [360, 183], [306, 113], [262, 91], [230, 82], [218, 120], [182, 120]];
  function inside(x, y) {
    let result = false;
    for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i, i += 1) {
      const [xi, yi] = polygon[i];
      const [xj, yj] = polygon[j];
      if (((yi > y) !== (yj > y)) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) result = !result;
    }
    return result;
  }
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const index = (y * width + x) * 4;
      if (inside(x, y)) {
        const shade = Math.round((x - 120) / 40);
        pixels[index] = Math.max(0, color[0] - shade);
        pixels[index + 1] = Math.max(0, color[1] - shade);
        pixels[index + 2] = Math.max(0, color[2] - shade);
      }
      if ((x - 200) ** 2 / 36 ** 2 + (y - 91) ** 2 / 25 ** 2 < 1) {
        pixels[index] = 242; pixels[index + 1] = 241; pixels[index + 2] = 237;
      }
      if ((x === 200 && y > 130 && y < 320) || (y === 326 && x > 124 && x < 276)) {
        pixels[index] = color[0] * .65; pixels[index + 1] = color[1] * .65; pixels[index + 2] = color[2] * .65;
      }
    }
  }
  const scanlines = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y += 1) {
    scanlines[y * (width * 4 + 1)] = 0;
    pixels.copy(scanlines, y * (width * 4 + 1) + 1, y * width * 4, (y + 1) * width * 4);
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 6;
  const png = Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', header),
    chunk('IDAT', zlib.deflateSync(scanlines, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
  fs.writeFileSync(filePath, png);
}
