/** Turns driver values into plain data that survives IPC and can be shown in a table cell. */
export function toPlain(value: any): any {
  if (value === undefined || value === null) return null;
  if (typeof value === 'bigint') return value.toString();
  if (typeof value !== 'object') return value;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  if (value instanceof RegExp) return value.toString();
  if (value instanceof Uint8Array) return '0x' + Buffer.from(value).toString('hex');
  if (Array.isArray(value)) return value.map(toPlain);
  if (value._bsontype) {
    if (value._bsontype === 'ObjectId') return value.toHexString();
    if (value._bsontype === 'Binary') return '0x' + Buffer.from(value.buffer).toString('hex');
    return value.toString();
  }
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, toPlain(v)]));
}

/** Rows come back as arrays, so a join with two "id" columns keeps both: id, id_2. */
export function rowsToRecords(names: string[], rows: any[][]): { columns: string[]; rows: Record<string, any>[] } {
  const used = new Set<string>();
  const columns = names.map((name) => {
    let unique = name;
    for (let n = 2; used.has(unique); n++) unique = name + '_' + n;
    used.add(unique);
    return unique;
  });
  return {
    columns,
    rows: rows.map((row) => Object.fromEntries(columns.map((c, i) => [c, toPlain(row[i])])))
  };
}
