import { crc32, deflateSync } from 'node:zlib';

// Small original storyboard studies, rendered locally without a generation provider.
function integer(n: number) {
  const data = Buffer.alloc(4);
  data.writeUInt32BE(n);
  return data;
}
function chunk(type: string, bytes: Buffer) {
  const data = Buffer.concat([Buffer.from(type), bytes]);
  return Buffer.concat([integer(bytes.length), data, integer(crc32(data))]);
}
function pixel(x: number, y: number, index: number) {
  const sun = 90 + ((index * 73) % 320);
  const ridge = 145 + 32 * Math.sin(x / 56 + index) + 16 * Math.sin(x / 21);
  const foreground = 195 + 29 * Math.cos(x / 63 + index);
  if (y > foreground) return [32, 27, 23];
  if (y > ridge) return [88, 68 + (index % 32), 59];
  if (Math.hypot(x - sun, y - 86) < 36) return [197, 38, 32];
  const haze = y / 270;
  return [197 + haze * 54, 177 + haze * 61, 149 + haze * 73];
}
export function frame(index: number) {
  const width = 480,
    height = 270;
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) raw.set(pixel(x, y, index), y * (width * 3 + 1) + 1 + 3 * x);
  }
  const header = Buffer.concat([integer(width), integer(height), Buffer.from([8, 2, 0, 0, 0])]);
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}
