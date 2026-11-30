const MAX_IDENTIFIER_BYTES = 63;

const FNV_OFFSET = 0x81_1c_9d_c5;

const FNV_PRIME = 0x01_00_01_93;

const hash32 = (text: string) => {
  let hash = FNV_OFFSET;

  for (const character of text) {
    hash = Math.imul(hash ^ (character.codePointAt(0) ?? 0), FNV_PRIME);
  }

  return (hash >>> 0).toString(16).padStart(8, "0");
};

const encoder = new TextEncoder();

const byteLength = (text: string) => encoder.encode(text).length;

const prefixWithinBytes = (text: string, limit: number) => {
  let prefix = "";

  for (const character of text) {
    if (byteLength(prefix + character) > limit) {
      return prefix;
    }

    prefix += character;
  }

  return prefix;
};

export const identifier = (name: string) =>
  byteLength(name) <= MAX_IDENTIFIER_BYTES
    ? name
    : `${prefixWithinBytes(name, MAX_IDENTIFIER_BYTES - 9)}_${hash32(name)}`;

export const quote = (name: string) => `"${identifier(name).replaceAll('"', '""')}"`;
