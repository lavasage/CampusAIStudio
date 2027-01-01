const imageTypes = ['image/png', 'image/jpeg', 'image/webp'] as const;
type ImageType = (typeof imageTypes)[number];
const ceiling = 20 * 1024 * 1024;

export function referenceLimit(env = process.env) {
  const value = Number(env.CAS_REFERENCE_MAX_BYTES ?? 5 * 1024 * 1024);
  if (!Number.isSafeInteger(value) || value < 1 || value > ceiling)
    throw new Error('Invalid CAS_REFERENCE_MAX_BYTES');
  return value;
}
export function imageType(contentType: string): ImageType | undefined {
  const mime = contentType.split(';')[0]?.trim().toLowerCase();
  return imageTypes.find((type) => type === mime);
}

// Check the envelope in addition to the immutable storage digest, without decoding pixels.
export function matchesImage(type: ImageType, bytes: Buffer) {
  switch (type) {
    case 'image/png':
      return (
        bytes.length >= 45 &&
        bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a' &&
        bytes.toString('ascii', 12, 16) === 'IHDR' &&
        bytes.toString('ascii', bytes.length - 8, bytes.length - 4) === 'IEND'
      );
    case 'image/jpeg':
      return (
        bytes.length >= 6 &&
        bytes.readUIntBE(0, 3) === 0xffd8ff &&
        bytes.readUInt16BE(bytes.length - 2) === 0xffd9
      );
    case 'image/webp':
      return (
        bytes.length >= 20 &&
        bytes.toString('ascii', 0, 4) === 'RIFF' &&
        bytes.readUInt32LE(4) === bytes.length - 8 &&
        bytes.toString('ascii', 8, 12) === 'WEBP' &&
        ['VP8 ', 'VP8L', 'VP8X'].includes(bytes.toString('ascii', 12, 16))
      );
  }
}

export function validInlineImage(value: string) {
  const prefix = /^data:(image\/(?:png|jpeg|webp));base64,/.exec(value);
  if (!prefix) return false;
  const encoded = value.slice(prefix[0].length);
  if (encoded.length > Math.ceil(ceiling / 3) * 4) return false;
  const bytes = Buffer.from(encoded, 'base64');
  return (
    bytes.length <= ceiling &&
    bytes.toString('base64') === encoded &&
    matchesImage(prefix[1] as ImageType, bytes)
  );
}
