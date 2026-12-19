const table8 = new Uint8Array(256);
const table16 = new Uint16Array(256);
const tableOgg = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c8 = i;
  let c16 = i << 8;
  let c32 = i << 24;
  for (let b = 0; b < 8; b++) {
    c8 = c8 & 0x80 ? ((c8 << 1) ^ 0x07) & 0xff : (c8 << 1) & 0xff;
    c16 = c16 & 0x8000 ? ((c16 << 1) ^ 0x8005) & 0xffff : (c16 << 1) & 0xffff;
    c32 = c32 & 0x80000000 ? (c32 << 1) ^ 0x04c11db7 : c32 << 1;
  }
  table8[i] = c8;
  table16[i] = c16;
  tableOgg[i] = c32 >>> 0;
}

/** FLAC frame-header CRC-8 (polynomial x^8 + x^2 + x + 1). */
export function crc8(data: Uint8Array): number {
  let crc = 0;
  for (const byte of data) crc = table8[crc ^ byte]!;
  return crc;
}

/** FLAC frame CRC-16 (polynomial x^16 + x^15 + x^2 + 1). */
export function crc16(data: Uint8Array): number {
  let crc = 0;
  for (const byte of data) crc = ((crc << 8) ^ table16[(crc >> 8) ^ byte]!) & 0xffff;
  return crc;
}

/** Ogg page CRC-32 (polynomial 0x04C11DB7, no reflection, initial value 0). */
export function crc32Ogg(data: Uint8Array): number {
  let crc = 0;
  for (const byte of data) crc = ((crc << 8) ^ tableOgg[((crc >>> 24) ^ byte) & 0xff]!) >>> 0;
  return crc >>> 0;
}
