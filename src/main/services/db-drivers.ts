import type { Db } from 'mongodb';
import type { DatabaseConnection, QueryResult, RedisKeyItem, TableColumn, TableSchema } from './database.service';
import { rowsToRecords, toPlain } from './db-values';
import { parseMongoQuery, type MongoCall } from './mongo-query';

const CONNECT_MS = 5000;
const QUERY_MS = 30000;

/** One engine. Every call opens its own connection and closes it again. */
export interface Driver {
  ping(conn: DatabaseConnection): Promise<string>;
  query(conn: DatabaseConnection, text: string): Promise<Omit<QueryResult, 'durationMs'>>;
  schema(conn: DatabaseConnection): Promise<TableSchema[]>;
}

const changed = (message: string, count: number) => ({
  columns: ['status', 'message'],
  rows: [{ status: 'SUCCESS', message }],
  rowCount: count
});

/** Groups one row per column into one entry per table. */
function groupColumns(rows: any[]): TableSchema[] {
  const tables = new Map<string, TableSchema>();
  for (const r of rows) {
    const id = JSON.stringify([r.table_schema, r.table_name]);
    let table = tables.get(id);
    if (!table) {
      table = {
        name: r.table_name,
        schema: r.table_schema ?? undefined,
        type: r.is_view ? 'view' : 'table',
        columns: [],
        rowCount: r.estimate === null || Number(r.estimate) < 0 ? undefined : Number(r.estimate),
        rowCountIsEstimate: true
      };
      tables.set(id, table);
    }
    table.columns.push({
      name: r.column_name,
      type: String(r.column_type),
      nullable: Boolean(r.is_nullable),
      isPrimary: Boolean(r.is_primary)
    });
  }
  return [...tables.values()];
}

// ── PostgreSQL ──────────────────────────────────────────────────────────────

async function withPostgres<T>(conn: DatabaseConnection, fn: (c: import('pg').Client) => Promise<T>): Promise<T> {
  const { default: pg } = await import('pg');
  const client = new pg.Client({
    ...(conn.connectionString
      ? { connectionString: conn.connectionString }
      : { host: conn.host, port: conn.port, database: conn.database, user: conn.username, password: conn.password }),
    connectionTimeoutMillis: CONNECT_MS,
    query_timeout: QUERY_MS,
    application_name: 'ProjectYB'
  });
  // A dropped connection also rejects the running query, so this only stops it crashing the app.
  client.on('error', () => {});
  try {
    await client.connect();
    return await fn(client);
  } finally {
    await client.end().catch(() => {});
  }
}

const postgres: Driver = {
  ping: (conn) =>
    withPostgres(conn, async (c) => 'PostgreSQL ' + (await c.query('SHOW server_version')).rows[0].server_version),

  query: (conn, text) =>
    withPostgres(conn, async (c) => {
      const out: any = await c.query({ text, rowMode: 'array' } as any);
      // Several statements give several results. Show the last one, like psql does.
      const res = Array.isArray(out) ? out[out.length - 1] : out;
      if (!res.fields?.length) return changed([res.command, res.rowCount].filter((x) => x != null).join(' ') || 'Done', res.rowCount ?? 0);
      const table = rowsToRecords(res.fields.map((f: any) => f.name), res.rows);
      return { ...table, rowCount: table.rows.length };
    }),

  schema: (conn) =>
    withPostgres(conn, async (c) => {
      const { rows } = await c.query(`
        SELECT n.nspname AS table_schema, t.relname AS table_name, t.relkind IN ('v', 'm') AS is_view,
               CASE WHEN t.relkind = 'v' THEN NULL ELSE t.reltuples::float8 END AS estimate,
               a.attname AS column_name, format_type(a.atttypid, a.atttypmod) AS column_type,
               NOT a.attnotnull AS is_nullable,
               EXISTS (SELECT 1 FROM pg_index i WHERE i.indrelid = t.oid AND i.indisprimary AND a.attnum = ANY (i.indkey)) AS is_primary
        FROM pg_class t
        JOIN pg_namespace n ON n.oid = t.relnamespace
        JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum > 0 AND NOT a.attisdropped
        WHERE t.relkind IN ('r', 'p', 'v', 'm', 'f')
          AND n.nspname <> 'information_schema' AND n.nspname NOT LIKE 'pg\\_%'
        ORDER BY n.nspname <> 'public', n.nspname, t.relname, a.attnum`);
      return groupColumns(rows);
    })
};

// ── MySQL / MariaDB ─────────────────────────────────────────────────────────

async function withMysql<T>(conn: DatabaseConnection, fn: (c: import('mysql2/promise').Connection) => Promise<T>): Promise<T> {
  const mysql = await import('mysql2/promise');
  const client = await mysql.createConnection({
    ...(conn.connectionString
      ? { uri: conn.connectionString }
      : { host: conn.host, port: conn.port, database: conn.database, user: conn.username, password: conn.password }),
    connectTimeout: CONNECT_MS,
    supportBigNumbers: true,
    bigNumberStrings: false,
    dateStrings: true
  });
  client.on('error', () => {});
  try {
    return await fn(client);
  } finally {
    await client.end().catch(() => {});
  }
}

const mysql: Driver = {
  ping: (conn) =>
    withMysql(conn, async (c) => {
      const [rows]: any = await c.query('SELECT VERSION() AS v');
      return (/mariadb/i.test(rows[0].v) ? 'MariaDB ' : 'MySQL ') + rows[0].v;
    }),

  query: (conn, text) =>
    withMysql(conn, async (c) => {
      const [res, fields]: any = await c.query({ sql: text, rowsAsArray: true, timeout: QUERY_MS });
      if (!Array.isArray(res)) return changed(res.info || res.affectedRows + ' row(s) affected', res.affectedRows ?? 0);
      const table = rowsToRecords(fields.map((f: any) => f.name), res);
      return { ...table, rowCount: table.rows.length };
    }),

  schema: (conn) =>
    withMysql(conn, async (c) => {
      const [rows]: any = await c.query(`
        SELECT NULL AS table_schema, t.TABLE_NAME AS table_name, t.TABLE_TYPE LIKE '%VIEW' AS is_view,
               t.TABLE_ROWS AS estimate, c.COLUMN_NAME AS column_name, c.COLUMN_TYPE AS column_type,
               c.IS_NULLABLE = 'YES' AS is_nullable, c.COLUMN_KEY = 'PRI' AS is_primary
        FROM information_schema.TABLES t
        JOIN information_schema.COLUMNS c ON c.TABLE_SCHEMA = t.TABLE_SCHEMA AND c.TABLE_NAME = t.TABLE_NAME
        WHERE t.TABLE_SCHEMA = DATABASE()
        ORDER BY t.TABLE_NAME, c.ORDINAL_POSITION`);
      return groupColumns(rows);
    })
};

// ── MongoDB ─────────────────────────────────────────────────────────────────

async function withMongo<T>(conn: DatabaseConnection, fn: (db: Db) => Promise<T>): Promise<T> {
  const { MongoClient } = await import('mongodb');
  const client = new MongoClient(conn.connectionString || 'mongodb://' + (conn.host || 'localhost') + ':' + (conn.port || 27017), {
    ...(!conn.connectionString && conn.username ? { auth: { username: conn.username, password: conn.password } } : {}),
    serverSelectionTimeoutMS: CONNECT_MS,
    connectTimeoutMS: CONNECT_MS,
    maxPoolSize: 1,
    appName: 'ProjectYB'
  });
  try {
    await client.connect();
    return await fn(client.db(conn.connectionString ? undefined : conn.database || undefined));
  } finally {
    await client.close().catch(() => {});
  }
}

function documents(docs: any[]): Omit<QueryResult, 'durationMs'> {
  const rows = docs.map((d) => (d !== null && typeof d === 'object' && !d._bsontype && !(d instanceof Date) ? toPlain(d) : { value: toPlain(d) }));
  const columns = [...new Set(rows.flatMap((r) => Object.keys(r)))];
  return { columns, rows, rowCount: rows.length };
}

async function runMongo(db: Db, collection: string, calls: MongoCall[]): Promise<Omit<QueryResult, 'durationMs'>> {
  const col = db.collection(collection);
  const [{ name, args }, ...chain] = calls;
  const maxTimeMS = QUERY_MS;

  if (name === 'find' || name === 'aggregate') {
    let cursor: any =
      name === 'find'
        ? col.find(args[0] ?? {}, { projection: args[1], maxTimeMS })
        : col.aggregate(Array.isArray(args[0]) ? args[0] : args, { maxTimeMS });
    for (const step of chain) {
      if (step.name === 'toArray' || step.name === 'pretty') continue;
      if (name === 'find' && step.name === 'count') return documents([await col.countDocuments(args[0] ?? {}, { maxTimeMS })]);
      if (!['sort', 'limit', 'skip', 'project'].includes(step.name)) throw new Error('.' + step.name + '() isn’t supported after ' + name);
      cursor = cursor[step.name](step.args[0]);
    }
    return documents(await cursor.toArray());
  }
  if (chain.length) throw new Error('.' + chain[0].name + '() isn’t supported after ' + name);

  // An empty call must never mean "every document".
  const need = (count: number) => {
    if (args.length < count || args.slice(0, count).some((a) => a === null || typeof a !== 'object')) {
      throw new Error(name + ' needs ' + (count === 1 ? 'a filter or document, like { _id: 1 }' : 'a filter and an update'));
    }
  };

  switch (name) {
    case 'findOne': {
      const doc = await col.findOne(args[0] ?? {}, { projection: args[1], maxTimeMS });
      return documents(doc ? [doc] : []);
    }
    case 'count':
    case 'countDocuments':
      return documents([await col.countDocuments(args[0] ?? {}, { maxTimeMS })]);
    case 'estimatedDocumentCount':
      return documents([await col.estimatedDocumentCount({ maxTimeMS })]);
    case 'distinct':
      return documents(await col.distinct(String(args[0]), args[1] ?? {}, { maxTimeMS }));
    case 'insertOne':
      need(1);
      return changed('Inserted ' + toPlain((await col.insertOne(args[0])).insertedId), 1);
    case 'insertMany': {
      need(1);
      const n = (await col.insertMany(args[0])).insertedCount;
      return changed('Inserted ' + n + ' document(s)', n);
    }
    case 'updateOne':
    case 'updateMany': {
      need(2);
      const r = await col[name](args[0], args[1], args[2]);
      return changed('Matched ' + r.matchedCount + ', changed ' + r.modifiedCount, r.modifiedCount);
    }
    case 'deleteOne':
    case 'deleteMany': {
      need(1);
      const n = (await col[name](args[0])).deletedCount;
      return changed('Deleted ' + n + ' document(s)', n);
    }
    default:
      throw new Error(name + '() isn’t supported here');
  }
}

const typeName = (v: any): string => {
  if (v === null || v === undefined) return 'null';
  if (Array.isArray(v)) return 'array';
  if (v instanceof Date) return 'date';
  if (v._bsontype) return v._bsontype;
  return typeof v;
};

const mongodb: Driver = {
  ping: (conn) => withMongo(conn, async (db) => 'MongoDB ' + (await db.command({ buildInfo: 1 })).version),

  query: (conn, text) => {
    const cmd = parseMongoQuery(text);
    return withMongo(conn, async (db) => {
      if (cmd.kind === 'collection') return runMongo(db, cmd.collection, cmd.calls);
      const list =
        cmd.what === 'dbs'
          ? (await db.admin().listDatabases()).databases.map((d) => ({ name: d.name, sizeOnDisk: d.sizeOnDisk }))
          : (await db.listCollections().toArray()).map((c) => ({ name: c.name, type: c.type }));
      return documents(list);
    });
  },

  /** Mongo has no fixed columns, so these are read from the first 50 documents. */
  schema: (conn) =>
    withMongo(conn, async (db) => {
      const infos = (await db.listCollections().toArray()).filter((c) => !c.name.startsWith('system.'));
      const out: TableSchema[] = [];
      for (const info of infos.sort((a, b) => a.name.localeCompare(b.name))) {
        const col = db.collection(info.name);
        const sample = await col.find({}, { limit: 50, maxTimeMS: QUERY_MS }).toArray();
        const fields = new Map<string, { types: Set<string>; seen: number }>();
        for (const doc of sample) {
          for (const [key, value] of Object.entries(doc)) {
            const f = fields.get(key) ?? { types: new Set<string>(), seen: 0 };
            const t = typeName(value);
            if (t !== 'null') {
              f.types.add(t);
              f.seen++;
            }
            fields.set(key, f);
          }
        }
        const columns: TableColumn[] = [...fields].map(([name, f]) => ({
          name,
          type: [...f.types].join(' | ') || 'null',
          nullable: f.seen < sample.length,
          isPrimary: name === '_id'
        }));
        const view = info.type === 'view';
        out.push({
          name: info.name,
          type: view ? 'view' : 'collection',
          columns,
          rowCount: view ? undefined : await col.estimatedDocumentCount({ maxTimeMS: QUERY_MS }),
          rowCountIsEstimate: true
        });
      }
      return out;
    })
};

// ── Redis ───────────────────────────────────────────────────────────────────

async function withRedis<T>(conn: DatabaseConnection, fn: (c: import('ioredis').Redis) => Promise<T>): Promise<T> {
  const { Redis } = await import('ioredis');
  const options = { lazyConnect: true, connectTimeout: CONNECT_MS, commandTimeout: QUERY_MS, retryStrategy: () => null, maxRetriesPerRequest: 0 };
  const client = conn.connectionString
    ? new Redis(conn.connectionString, options)
    : new Redis({ ...options, host: conn.host || '127.0.0.1', port: conn.port || 6379, username: conn.username, password: conn.password });
  let reason: Error | null = null;
  client.on('error', (err) => (reason = err));
  try {
    await client.connect();
    return await fn(client);
  } catch (err) {
    throw reason ?? err;
  } finally {
    client.disconnect();
  }
}

export function splitCommand(text: string): string[] {
  const parts: string[] = [];
  const re = /"((?:\\.|[^"\\])*)"|'([^']*)'|(\S+)/g;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    parts.push(m[1] !== undefined ? m[1].replace(/\\(.)/g, '$1') : (m[2] ?? m[3]));
  }
  return parts;
}

const redisText = (v: any): string => (v === null ? '(nil)' : typeof v === 'object' ? JSON.stringify(toPlain(v), null, 2) : String(v));

const redis: Driver & { keys(conn: DatabaseConnection, pattern: string): Promise<RedisKeyItem[]> } = {
  ping: (conn) =>
    withRedis(conn, async (c) => {
      const version = /redis_version:(\S+)/.exec(await c.info('server').catch(() => ''))?.[1];
      if (!version) await c.ping();
      return 'Redis' + (version ? ' ' + version : '');
    }),

  query: (conn, text) => {
    const [name, ...args] = splitCommand(text.trim());
    if (!name) throw new Error('Type a Redis command, like GET mykey');
    return withRedis(conn, async (c) => ({
      columns: ['command', 'response'],
      rows: [{ command: text.trim(), response: redisText(await c.call(name, ...args)) }],
      rowCount: 1
    }));
  },

  schema: async () => [],

  /** SCAN instead of KEYS, because KEYS freezes a busy server while it runs. */
  keys: (conn, pattern) =>
    withRedis(conn, async (c) => {
      const found = new Set<string>();
      let cursor = '0';
      do {
        const [next, batch] = await c.scan(cursor, 'MATCH', pattern, 'COUNT', 500);
        cursor = next;
        batch.forEach((k) => found.add(k));
      } while (cursor !== '0' && found.size < 100);
      const keys = [...found].slice(0, 100);
      return Promise.all(keys.map(async (key) => ({ key, type: await c.type(key), ttl: await c.ttl(key) })));
    })
};

export const drivers = { postgres, mysql, mongodb, redis };
