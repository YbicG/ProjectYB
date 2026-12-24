import { describe, it, expect } from 'vitest';
import { ObjectId } from 'mongodb';
import { parseMongoQuery } from '../src/main/services/mongo-query';
import { splitCommand } from '../src/main/services/db-drivers';
import { rowsToRecords, toPlain } from '../src/main/services/db-values';

describe('parseMongoQuery', () => {
  it('reads filters, projections and chained calls', () => {
    expect(parseMongoQuery(`db.users.find({ age: { $gt: 30 }, 'a.b': [1, -2.5, null], }, { _id: 0 }).sort({ age: -1 }).limit(10);`)).toEqual({
      kind: 'collection',
      collection: 'users',
      calls: [
        { name: 'find', args: [{ age: { $gt: 30 }, 'a.b': [1, -2.5, null] }, { _id: 0 }] },
        { name: 'sort', args: [{ age: -1 }] },
        { name: 'limit', args: [10] }
      ]
    });
  });

  it('reads names with dots, brackets and getCollection', () => {
    for (const q of ['db.app.logs.find()', 'db["app.logs"].find()', 'db.getCollection("app.logs").find()']) {
      expect(parseMongoQuery(q)).toMatchObject({ collection: 'app.logs', calls: [{ name: 'find', args: [] }] });
    }
  });

  it('reads ids, dates and patterns', () => {
    const cmd: any = parseMongoQuery('db.x.find({ _id: ObjectId("507f1f77bcf86cd799439011"), at: new Date("2026-01-01"), n: /^a[/]b/i })');
    const f = cmd.calls[0].args[0];
    expect(f._id).toBeInstanceOf(ObjectId);
    expect(f.at.toISOString()).toBe('2026-01-01T00:00:00.000Z');
    expect(f.n).toEqual(/^a[/]b/i);
  });

  it('rejects anything that would need running code', () => {
    for (const q of ['db.x.find(process.exit())', 'db.x.find({ a: 1 + 1 })', 'db.x.find(() => 1)', 'require("fs")', 'db.x', 'db.x.find({ a: "oops })', '']) {
      expect(() => parseMongoQuery(q), q).toThrow();
    }
  });

  it('treats __proto__ as data', () => {
    const cmd: any = parseMongoQuery('db.x.find({ "__proto__": { bad: true } })');
    expect(cmd.calls[0].args[0].bad).toBeUndefined();
  });
});

describe('result values', () => {
  it('keeps both columns when a join repeats a name', () => {
    expect(rowsToRecords(['id', 'id'], [[1, 2]])).toEqual({ columns: ['id', 'id_2'], rows: [{ id: 1, id_2: 2 }] });
  });

  it('makes every value safe to send to the screen', () => {
    expect(toPlain({ a: Buffer.from([1, 255]), b: 5n, c: new Date(0), d: [undefined], e: new ObjectId('507f1f77bcf86cd799439011') })).toEqual({
      a: '0x01ff', b: '5', c: '1970-01-01T00:00:00.000Z', d: [null], e: '507f1f77bcf86cd799439011'
    });
  });

  it('splits Redis commands with quotes and empty values', () => {
    expect(splitCommand(`SET "my key" 'a "b"' "" "x\\"y"`)).toEqual(['SET', 'my key', 'a "b"', '', 'x"y']);
  });
});
