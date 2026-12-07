export const quoteIdentifier = (name: string) =>
  `\`${name.replaceAll("\\", String.raw`\\`).replaceAll("`", "\\`")}\``;

export const quoteString = (text: string) =>
  `'${text.replaceAll("\\", String.raw`\\`).replaceAll("'", String.raw`\'`)}'`;
