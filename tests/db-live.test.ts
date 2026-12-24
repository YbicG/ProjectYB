import { describe, it, expect, beforeAll } from 'vitest';
import { useDatabaseStore } from '../src/renderer/src/stores/useDatabaseStore';
import { DatabaseService, type DatabaseConnection, type DatabaseEngine } from '../src/main/services/database.service';

/**
 * Runs against real servers. Each block is skipped unless its URL is set. Use an
 * empty throwaway database, because these tests create and drop their own tables:
 *   TEST_POSTGRES_URL, TEST_MYSQL_URL, TEST_MONGO_URL, TEST_REDIS_URL
 */
const db = new DatabaseService();
const { TEST_POSTGRES_URL, TEST_MYSQL_URL, TEST_MONGO_URL, TEST_REDIS_URL } = process.env;
const conn = (engine: DatabaseEngine, connectionString?: string): DatabaseConnection => ({
  id: engine, name: engine, engine, connectionString, source: 'manual', createdAt: 0
});
const ok = async (c: DatabaseConnection, q: string) => {
  const r = await db.executeQuery(c, q);
  expect(r.error, q).toBeUndefined();
  return r;
};

describe('nothing listening', () => {
  const urls = { postgres: 'postgres://u:p@127.0.0.1:1/x', mysql: 'mysql://u:p@127.0.0.1:1/x', mongodb: 'mongodb://127.0.0.1:1/x', redis: 'redis://127.0.0.1:1' };
  it.concurrent.each(Object.entries(urls))('%s reports an error and invents nothing', async (engine, url) => {
    const c = conn(engine as DatabaseEngine, url);
    const q = engine === 'mongodb' ? 'db.users.find()' : engine === 'redis' ? 'GET a' : 'SELECT 1';
    const [test, result, listing] = await Promise.all([
      db.testConnection(c),
      db.executeQuery(c, q),
      (engine === 'redis' ? db.getRedisKeys(c) : db.getSchema(c)).then(() => 'answered', (e) => e)
    ]);
    expect(test.success).toBe(false);
    expect(test.message).toBeTruthy();
    expect(result.error).toBeTruthy();
    expect(listing).toBeInstanceOf(Error);
  });
});

describe.skipIf(!TEST_POSTGRES_URL)('PostgreSQL', () => {
  const c = conn('postgres', TEST_POSTGRES_URL);
  beforeAll(async () => {
    await ok(c, `DROP SCHEMA IF EXISTS shop CASCADE; DROP TABLE IF EXISTS people CASCADE; CREATE SCHEMA shop;
      CREATE TABLE people (id serial PRIMARY KEY, name text NOT NULL, big bigint, info jsonb);
      CREATE TABLE shop.orders (a int, b int, note varchar(20), PRIMARY KEY (a, b));
      CREATE VIEW names AS SELECT name FROM people;
      INSERT INTO people (name, big, info) VALUES ('Ada', 9007199254740993, '{"x":1}'), ('Bo', NULL, NULL); ANALYZE people`);
  });
  it('connects and names the server', async () => {
    expect(await db.testConnection(c)).toMatchObject({ success: true, message: expect.stringMatching(/PostgreSQL \d+/) });
  });
  it('returns real rows', async () => {
    const r = await ok(c, 'SELECT id, name, big, info FROM people ORDER BY id');
    expect(r).toMatchObject({ columns: ['id', 'name', 'big', 'info'], rowCount: 2 });
    expect(r.rows[0]).toEqual({ id: 1, name: 'Ada', big: '9007199254740993', info: { x: 1 } });
  });
  it('shows columns even with no rows, and counts changes', async () => {
    expect(await ok(c, 'SELECT id FROM people WHERE false')).toMatchObject({ columns: ['id'], rowCount: 0 });
    expect(await ok(c, `UPDATE people SET name = 'Bea' WHERE name = 'Bo'`)).toMatchObject({ rowCount: 1 });
  });
  it('reports SQL mistakes', async () => {
    expect((await db.executeQuery(c, 'SELECT * FROM nope')).error).toContain('nope');
  });
  it('lists real tables, views and keys', async () => {
    const s = await db.getSchema(c);
    expect(s.map((t) => t.schema + '.' + t.name + ':' + t.type)).toEqual(['public.names:view', 'public.people:table', 'shop.orders:table']);
    expect(s[1]).toMatchObject({ rowCount: 2, rowCountIsEstimate: true });
    expect(s[1].columns[0]).toEqual({ name: 'id', type: 'integer', nullable: false, isPrimary: true });
    expect(s[2].columns.map((x) => x.isPrimary)).toEqual([true, true, false]);
    expect(s[2].rowCount).toBeUndefined();
  });
});

describe.skipIf(!TEST_MYSQL_URL)('MySQL / MariaDB', () => {
  const c = conn('mysql', TEST_MYSQL_URL);
  beforeAll(async () => {
    await ok(c, 'DROP VIEW IF EXISTS pyb_names');
    await ok(c, 'DROP TABLE IF EXISTS pyb_people');
    await ok(c, 'CREATE TABLE pyb_people (id BIGINT PRIMARY KEY, name VARCHAR(50) NOT NULL, born DATE)');
    await ok(c, 'CREATE VIEW pyb_names AS SELECT name FROM pyb_people');
    expect((await ok(c, `INSERT INTO pyb_people VALUES (9007199254740993, 'Ada', '1815-12-10'), (2, 'Bo', NULL)`)).rowCount).toBe(2);
  });
  it('connects, queries and lists tables', async () => {
    expect((await db.testConnection(c)).message).toMatch(/(MySQL|MariaDB) \d+/);
    const r = await ok(c, 'SELECT * FROM `pyb_people` ORDER BY id DESC');
    expect(r.rows[0]).toEqual({ id: '9007199254740993', name: 'Ada', born: '1815-12-10' });
    expect((await db.executeQuery(c, 'SELECT * FROM nope')).error).toContain('nope');
    const s = await db.getSchema(c);
    expect(s.map((t) => t.name + ':' + t.type)).toEqual(['pyb_names:view', 'pyb_people:table']);
    expect(s[1].columns[0]).toMatchObject({ name: 'id', nullable: false, isPrimary: true });
  });
});

describe.skipIf(!TEST_MONGO_URL)('MongoDB', () => {
  const c = conn('mongodb', TEST_MONGO_URL);
  beforeAll(async () => {
    await ok(c, 'db.pyb_people.deleteMany({})');
    await ok(c, `db.pyb_people.insertMany([{ name: 'Ada', age: 36, tags: ['x'] }, { name: 'Bo', age: 20 }])`);
  });
  it('connects, queries and reads fields', async () => {
    expect((await db.testConnection(c)).message).toMatch(/MongoDB \d+/);
    const r = await ok(c, 'db.pyb_people.find({ age: { $gt: 30 } }, { _id: 0 }).sort({ age: 1 }).limit(5)');
    expect(r).toMatchObject({ rowCount: 1, rows: [{ name: 'Ada', age: 36, tags: ['x'] }] });
    expect((await ok(c, 'db.pyb_people.countDocuments({})')).rows).toEqual([{ value: 2 }]);
    expect((await ok(c, 'show collections')).rows.some((x) => x.name === 'pyb_people')).toBe(true);
    expect((await ok(c, 'db.pyb_people.updateOne({ name: "Bo" }, { $set: { age: 21 } })')).rowCount).toBe(1);
    const t = (await db.getSchema(c)).find((x) => x.name === 'pyb_people')!;
    expect(t.rowCount).toBe(2);
    expect(t.columns.find((x) => x.name === 'tags')).toEqual({ name: 'tags', type: 'array', nullable: true, isPrimary: false });
  });
  it('opens a collection when it is clicked', async () => {
    (window as any).api = { database: db };
    useDatabaseStore.setState({ activeConnection: c });
    const table = (await db.getSchema(c)).find((x) => x.name === 'pyb_people')!;
    useDatabaseStore.getState().selectTable(table);
    await expect.poll(() => useDatabaseStore.getState().queryResult?.rowCount).toBe(2);
  });
  it('will not delete everything from an empty call', async () => {
    expect((await db.executeQuery(c, 'db.pyb_people.deleteMany()')).error).toMatch(/needs a filter/);
  });
});

describe.skipIf(!TEST_REDIS_URL)('Redis', () => {
  const c = conn('redis', TEST_REDIS_URL);
  it('runs commands and reads real types and expiry times', async () => {
    await ok(c, 'SET pyb:text "two words" EX 500');
    await ok(c, 'DEL pyb:hash');
    await ok(c, 'HSET pyb:hash a 1');
    expect((await db.testConnection(c)).message).toMatch(/Redis/);
    expect((await ok(c, 'GET pyb:text')).rows[0].response).toBe('two words');
    expect((await ok(c, 'GET pyb:none')).rows[0].response).toBe('(nil)');
    const keys = await db.getRedisKeys(c, 'pyb:*');
    expect(keys.find((k) => k.key === 'pyb:hash')).toMatchObject({ type: 'hash', ttl: -1 });
    expect(keys.find((k) => k.key === 'pyb:text')!.ttl).toBeGreaterThan(400);
    expect((await db.executeQuery(c, 'GET pyb:hash')).error).toMatch(/WRONGTYPE/);
  });
  it('shows the value of every kind of key when it is clicked', async () => {
    const odd = 'pyb:odd "key" \\ x';
    await ok(c, 'DEL pyb:hash pyb:list pyb:set pyb:zset pyb:stream');
    await ok(c, 'HSET pyb:hash a 1');
    await ok(c, 'RPUSH pyb:list x y');
    await ok(c, 'SADD pyb:set m');
    await ok(c, 'ZADD pyb:zset 5 z');
    await ok(c, 'XADD pyb:stream * f v');
    await ok(c, 'SET "' + odd.replace(/[\\"]/g, '\\$&') + '" found');
    (window as any).api = { database: db };
    useDatabaseStore.setState({ activeConnection: c });
    await useDatabaseStore.getState().loadRedisKeys('pyb:*');
    const show = async (key: string) => {
      await useDatabaseStore.getState().inspectRedisKey(key);
      return useDatabaseStore.getState().selectedRedisValue!;
    };
    expect(JSON.parse(await show('pyb:hash'))).toEqual(['a', '1']);
    expect(JSON.parse(await show('pyb:list'))).toEqual(['x', 'y']);
    expect(JSON.parse(await show('pyb:set'))).toEqual(['m']);
    expect(JSON.parse(await show('pyb:zset'))).toEqual(['z', '5']);
    expect(await show('pyb:stream')).toContain('"f"');
    expect(await show(odd)).toBe('found');
  });
});
