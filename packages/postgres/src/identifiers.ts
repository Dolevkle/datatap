const MAX_IDENTIFIER_LENGTH = 63;

const FNV_OFFSET = 0x81_1c_9d_c5;

const FNV_PRIME = 0x01_00_01_93;

const hash32 = (text: string) => {
  let hash = FNV_OFFSET;

  for (const character of text) {
    hash = Math.imul(hash ^ (character.codePointAt(0) ?? 0), FNV_PRIME);
  }

  return (hash >>> 0).toString(16).padStart(8, "0");
};

export const identifier = (name: string) =>
  name.length <= MAX_IDENTIFIER_LENGTH
    ? name
    : `${name.slice(0, MAX_IDENTIFIER_LENGTH - 9)}_${hash32(name)}`;

export const quote = (name: string) => `"${identifier(name).replaceAll('"', '""')}"`;
