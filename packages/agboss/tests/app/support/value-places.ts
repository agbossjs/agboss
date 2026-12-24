import { existsSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

/**
 * Where a SQLite file holds a value (#1471): the table and column of a row, else the file whose bytes do. The connection that
 * writes the file stays open meanwhile.
 */

const textOf = (cell: unknown): string =>
  cell instanceof Uint8Array ? Buffer.from(cell).toString("latin1") : String(cell);

/** The columns, as `table.column`, in which a row holds `value`. */
function columnsWith(path: string, value: string): readonly string[] {
  const database = new DatabaseSync(path, { readOnly: true });
  try {
    const tables = database
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .all()
      .map(({ name }) => String(name));
    const columns = new Set<string>();
    for (const table of tables)
      for (const row of database.prepare(`SELECT * FROM "${table}"`).all())
        for (const [column, cell] of Object.entries(row))
          if (textOf(cell).includes(value)) columns.add(`${table}.${column}`);
    return [...columns];
  } finally {
    database.close();
  }
}

const isIn = (path: string, value: string): boolean =>
  existsSync(path) && readFileSync(path).includes(value);

/** Whether the bytes of the file or of its log hold `value`. */
export const isInFile = (path: string, value: string): boolean =>
  isIn(path, value) || isIn(`${path}-wal`, value);

/** The places of `value`: the columns of the rows that hold it, else the file whose bytes do; none when nothing does. */
export function placesOf(path: string, value: string): readonly string[] {
  const inBytes = [
    ...(isIn(path, value) ? ["main file, no row"] : []),
    ...(isIn(`${path}-wal`, value) ? ["-wal, no row"] : []),
  ];
  const columns = columnsWith(path, value);
  return columns.length > 0 ? columns : inBytes;
}
