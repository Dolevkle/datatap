const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

const isIdentifier = (name: string) => IDENTIFIER.test(name);

export const literal = (value: string) => JSON.stringify(value);

export const propertyKey = (name: string) => (isIdentifier(name) ? name : literal(name));

export const propertyAccess = (target: string, name: string) =>
  isIdentifier(name) ? `${target}.${name}` : `${target}[${literal(name)}]`;
