import { describe, expect, it } from "vitest";
import { CSV_COLUMNS, UTF8_BOM, csvCell, writeCsv } from "../src/csv.js";
import { writeJsonLines } from "../src/jsonl.js";
import { makeEntries } from "./support/fake-audit.js";
import type { Entry } from "./support/fake-audit.js";

/** Reads CSV back by the rules of RFC 4180, so the writer is checked against the format and not against itself. */
function readCsv(text: string): string[][] {
  const records: string[][] = [];
  let record: string[] = [];
  let field = "";
  let at = 0;
  while (at < text.length) {
    if (text[at] === '"') {
      // A quoted field runs to the next single quote; two quotes in a row stand for one.
      for (at += 1; ; at += 1) {
        const close = text.indexOf('"', at);
        if (close === -1) throw new Error("a quoted field never ends");
        field += text.slice(at, close);
        at = close + 1;
        if (text[at] !== '"') break;
        field += '"';
      }
    } else if (text[at] === ",") {
      record.push(field);
      field = "";
      at += 1;
    } else if (text.startsWith("\r\n", at)) {
      records.push([...record, field]);
      record = [];
      field = "";
      at += 2;
    } else {
      field += text[at];
      at += 1;
    }
  }
  if (field !== "" || record.length > 0) throw new Error("the last record has no line end");
  return records;
}

/**
 * The cells a spreadsheet makes of the file when it splits at semicolons, as Excel does with Slovenian settings. Only a
 * quote at the start of a cell counts as one, and what follows the closing quote still belongs to the cell.
 */
function cellsAtSemicolons(text: string): string[] {
  const cells: string[] = [];
  for (let at = 0; at < text.length; at += 1) {
    let cell = "";
    if (text[at] === '"') {
      for (at += 1; at < text.length && (text[at] !== '"' || text[at + 1] === '"'); at += 1) {
        if (text[at] === '"') at += 1;
        cell += text[at];
      }
      at += 1;
    }
    for (; at < text.length && !/[;\r\n]/.test(text[at] ?? ""); at += 1) cell += text[at];
    cells.push(cell);
  }
  return cells;
}

const column = (name: (typeof CSV_COLUMNS)[number]): number => CSV_COLUMNS.indexOf(name);
const oneEntry = (overrides: Entry = {}): Entry => ({ ...makeEntries(1)[0], ...overrides });
/** The only data record of a file written for one entry. */
const recordOf = (entry: Entry): string[] => readCsv(writeCsv([entry], { bom: false }))[1] ?? [];

describe("a CSV cell", () => {
  it("is the text as it is, and empty for null", () => {
    expect(csvCell("plain text")).toBe("plain text");
    expect(csvCell("")).toBe("");
    expect(csvCell(null)).toBe("");
    expect(csvCell(undefined)).toBe("");
  });

  it("writes numbers, booleans and nested values as text", () => {
    expect(csvCell(42)).toBe("42");
    expect(csvCell(0.5)).toBe("0.5");
    expect(csvCell(false)).toBe("false");
    expect(csvCell(12345678901234567890n)).toBe("12345678901234567890");
    expect(csvCell({ a: 1 })).toBe('"{""a"":1}"');
    expect(csvCell(() => 1)).toBe("");
  });

  it("is quoted when it holds a comma, a quote or a line break, with its quotes doubled", () => {
    expect(csvCell("a,b")).toBe('"a,b"');
    expect(csvCell('say "hi"')).toBe('"say ""hi"""');
    expect(csvCell("one\ntwo")).toBe('"one\ntwo"');
    expect(csvCell("one\r\ntwo")).toBe('"one\r\ntwo"');
  });

  it.each(["=", "+", "-", "@", "\t", "\r"])("gets an apostrophe in front when it starts with %j, so no spreadsheet runs it", (start) => {
    const hostile = `${start}HYPERLINK("http://evil.example","x")`;
    expect(readCsv(`${csvCell(hostile)}\r\n`)).toEqual([[`'${hostile}`]]);
  });

  it("is left alone when such a character comes later in it", () => {
    expect(csvCell("a=b")).toBe("a=b");
    expect(csvCell("user-1")).toBe("user-1");
    expect(csvCell("x@example")).toBe("x@example");
    expect(csvCell("'quoted already")).toBe("'quoted already");
  });

  it("keeps text outside ASCII", () => {
    expect(csvCell("Črna žaba, šola")).toBe('"Črna žaba, šola"');
  });
});

describe("a CSV file", () => {
  it("has a header with the columns in a fixed order, the payload last", () => {
    expect(CSV_COLUMNS).toHaveLength(13);
    expect(CSV_COLUMNS.at(-1)).toBe("payload");
    expect(writeCsv([], { bom: false })).toBe(`${CSV_COLUMNS.join(",")}\r\n`);
  });

  it("holds one record per entry, in the order given, each ended by CRLF", () => {
    const entries = makeEntries(3);
    const file = writeCsv(entries, { bom: false });
    const records = readCsv(file);

    expect(records).toHaveLength(4);
    expect(records.every((record) => record.length === CSV_COLUMNS.length)).toBe(true);
    expect(records.slice(1).map((record) => record[column("seq")])).toEqual(["3", "2", "1"]);
    expect(file.endsWith("\r\n")).toBe(true);
    expect(file.replaceAll("\r\n", "")).not.toMatch(/[\r\n]/);
  });

  it("starts with a byte order mark only when asked to", () => {
    expect(writeCsv([], { bom: true })).toBe(`${UTF8_BOM}${CSV_COLUMNS.join(",")}\r\n`);
    expect(writeCsv(makeEntries(1), { bom: false }).startsWith("seq,")).toBe(true);
  });

  it("writes every field of an entry into its column, the payload as JSON text", () => {
    const entry = oneEntry();
    const record = recordOf(entry);

    for (const name of CSV_COLUMNS.filter((name) => name !== "payload" && name !== "causationId")) {
      expect(record[column(name)]).toBe(String(entry[name]));
    }
    expect(JSON.parse(record[column("payload")] ?? "")).toEqual(entry["payload"]);
  });

  it("leaves the cell empty for a null actor, correlation id or causation id", () => {
    const record = recordOf(oneEntry({ actor: null, correlationId: null, causationId: null }));
    expect([record[column("actor")], record[column("correlationId")], record[column("causationId")]]).toEqual(["", "", ""]);
  });

  it("makes no formula either where a semicolon separates the cells and the quotes count for nothing", () => {
    const question = "Will it snow;=1+41;in Ljubljana?";
    const entry = oneEntry({
      payload: { question, ";=1+2": ["a;@SUM(1)", '\\;"=1+3'] },
      actor: "ana;=1+4",
      subject: 'x";"=1+5',
      source: "s; =1+6",
      eventType: "t;;+7",
      eventId: "e\r\n=1+8",
      correlationId: "c\n-9",
      causationId: ";\t=1+10",
    });
    const file = writeCsv([entry], { bom: false });

    expect(cellsAtSemicolons(file).filter((cell) => /^[\s"]*[=+\-@]/.test(cell))).toEqual([]);
    const record = recordOf(entry);
    expect(record).toHaveLength(CSV_COLUMNS.length);
    expect(record[column("payload")]).toContain("Will it snow\\u003b=1+41\\u003bin Ljubljana?");
    expect(JSON.parse(record[column("payload")] ?? "")).toEqual(entry["payload"]);
    expect(record[column("actor")]).toBe("ana;'=1+4");
    expect(record[column("eventId")]).toBe("e\r\n'=1+8");
  });

  it("leaves a semicolon alone that no formula follows", () => {
    expect(csvCell("a;b; c")).toBe("a;b; c");
    expect(recordOf(oneEntry({ actor: "a;b" }))[column("actor")]).toBe("a;b");
  });

  it.each([{ nested: [1, 2, { text: 'x,y\n"z"' }] }, [1, 2], "text", 7, true, null])("brings a payload of any JSON shape through: %j", (payload) => {
    expect(JSON.parse(recordOf(oneEntry({ payload }))[column("payload")] ?? "")).toEqual(payload);
  });

  it("neutralises a payload that would be a formula, and writes nothing for a missing one", () => {
    expect(recordOf(oneEntry({ payload: -5 }))[column("payload")]).toBe("'-5");
    expect(recordOf(oneEntry({ payload: undefined }))[column("payload")]).toBe("");
  });

  it("neutralises a hostile actor and subject and keeps the hashes exact", () => {
    const entry = oneEntry({ actor: "=cmd|' /C calc'!A0", subject: "@SUM(1+1)" });
    const record = recordOf(entry);
    expect(record[column("actor")]).toBe("'=cmd|' /C calc'!A0");
    expect(record[column("subject")]).toBe("'@SUM(1+1)");
    expect(record[column("hash")]).toBe(entry["hash"]);
    expect(record[column("prevHash")]).toBe(entry["prevHash"]);
  });
});

describe("a JSON Lines file", () => {
  it("holds one entry per line with every field, also one this code does not know", () => {
    const entries = makeEntries(2).map((entry) => ({ ...entry, extra: { kept: true } }));
    const file = writeJsonLines(entries);

    expect(file.endsWith("\n")).toBe(true);
    const lines = file.split("\n").slice(0, -1);
    expect(lines.map((line) => JSON.parse(line))).toEqual(entries);
  });

  it("never breaks a line inside a value", () => {
    const note = "line one\nline two\r\nthree  ";
    const file = writeJsonLines([oneEntry({ payload: { note } })]);
    expect(file.slice(0, -1)).not.toMatch(/[\r\n]/);
    expect(JSON.parse(file).payload.note).toBe(note);
  });

  it("is empty for an empty log", () => {
    expect(writeJsonLines([])).toBe("");
  });
});
