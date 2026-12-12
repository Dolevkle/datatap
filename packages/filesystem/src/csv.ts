type State = "start" | "plain" | "quoted" | "quote";

export type CsvRecord = ReadonlyArray<string>;

export interface CsvParser {
  readonly write: (text: string) => ReadonlyArray<CsvRecord>;
  readonly end: () => {
    readonly records: ReadonlyArray<CsvRecord>;
    readonly unterminated: boolean;
  };
}

const QUOTE = '"';
const CR = "\r";
const LF = "\n";

export const csvParser = (delimiter: string): CsvParser => {
  let state: State = "start";
  let field = "";
  let fields: Array<string> = [];
  let content = false;
  let skipLf = false;
  let records: Array<CsvRecord> = [];

  const endField = () => {
    fields.push(field);
    field = "";
    state = "start";
  };

  const endRecord = () => {
    if (content) {
      endField();
      records.push(fields);
    }

    field = "";
    fields = [];
    content = false;
    state = "start";
  };

  const take = () => {
    const taken = records;
    records = [];

    return taken;
  };

  const step = (char: string) => {
    if (skipLf) {
      skipLf = false;

      if (char === LF) {
        return;
      }
    }

    if (state === "quoted") {
      if (char === QUOTE) {
        state = "quote";
      } else {
        field += char;
      }

      return;
    }

    if (state === "quote" && char === QUOTE) {
      field += QUOTE;
      state = "quoted";

      return;
    }

    if (char === CR || char === LF) {
      skipLf = char === CR;
      endRecord();

      return;
    }

    content = true;

    if (char === delimiter) {
      endField();
    } else if (char === QUOTE && state === "start") {
      state = "quoted";
    } else {
      field += char;
      state = "plain";
    }
  };

  return {
    write: (text) => {
      for (const char of text) {
        step(char);
      }

      return take();
    },
    end: () => {
      const unterminated = state === "quoted";
      endRecord();

      return { records: take(), unterminated };
    },
  };
};

const INTEGER = /^(?:0|-?[1-9]\d*)$/;

export const cellValue = (cell: string | undefined, asNumber: boolean) => {
  if (cell === undefined || cell === "") {
    return null;
  }

  if (!asNumber) {
    return cell;
  }

  const parsed = Number(cell);

  if (Number.isFinite(parsed) && String(parsed) === cell) {
    return parsed;
  }

  return INTEGER.test(cell) ? BigInt(cell) : cell;
};
