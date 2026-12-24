import { ObjectId } from 'mongodb';

export interface MongoCall {
  name: string;
  args: any[];
}

export type MongoCommand =
  | { kind: 'show'; what: 'collections' | 'dbs' }
  | { kind: 'collection'; collection: string; calls: MongoCall[] };

/**
 * Reads mongo shell style queries such as db.users.find({ age: { $gt: 30 } }).limit(10).
 * It's a parser, not an eval: nothing the user types is ever run as JavaScript.
 */
export function parseMongoQuery(input: string): MongoCommand {
  const text = input.trim().replace(/;\s*$/, '');
  const show = /^show\s+(collections|tables|dbs|databases)$/i.exec(text);
  if (show) return { kind: 'show', what: /^(dbs|databases)$/i.test(show[1]) ? 'dbs' : 'collections' };

  const p = new Parser(text);
  if (p.word() !== 'db') throw p.error('Start with db, like db.users.find({})');

  const path: string[] = [];
  const calls: MongoCall[] = [];
  let collection: string | null = null;

  while (!p.done()) {
    if (p.eat('[')) {
      path.push(String(p.value()));
      p.expect(']');
      continue;
    }
    p.expect('.');
    const name = p.word();
    if (!p.eat('(')) {
      if (calls.length) throw p.error('Expected ( after ' + name);
      path.push(name);
      continue;
    }
    const args: any[] = [];
    while (!p.eat(')')) {
      args.push(p.value());
      if (!p.eat(',')) {
        p.expect(')');
        break;
      }
    }
    if (name === 'getCollection' && !path.length && collection === null) {
      collection = String(args[0] ?? '');
      continue;
    }
    if (!calls.length && collection === null) collection = path.join('.');
    calls.push({ name, args });
  }

  if (!collection) throw new Error('Name a collection, like db.users.find({})');
  if (!calls.length) throw new Error('Add a command, like db.' + collection + '.find({})');
  return { kind: 'collection', collection, calls };
}

class Parser {
  private i = 0;
  constructor(private readonly s: string) {}

  error(message: string) {
    return new Error(message + ' (at character ' + (this.i + 1) + ')');
  }

  private space() {
    while (this.i < this.s.length && /\s/.test(this.s[this.i])) this.i++;
  }

  done() {
    this.space();
    return this.i >= this.s.length;
  }

  eat(ch: string) {
    this.space();
    if (this.s[this.i] !== ch) return false;
    this.i++;
    return true;
  }

  expect(ch: string) {
    if (!this.eat(ch)) throw this.error('Expected ' + ch);
  }

  private match(re: RegExp): RegExpExecArray | null {
    re.lastIndex = this.i;
    const m = re.exec(this.s);
    if (m) this.i = re.lastIndex;
    return m;
  }

  word() {
    this.space();
    const m = this.match(/[A-Za-z_$][\w$]*/y);
    if (!m) throw this.error('Expected a name');
    return m[0];
  }

  private string(): string {
    const quote = this.s[this.i++];
    let out = '';
    while (this.i < this.s.length) {
      const ch = this.s[this.i++];
      if (ch === quote) return out;
      if (ch !== '\\') {
        out += ch;
        continue;
      }
      const next = this.s[this.i++];
      if (next === 'u') {
        const hex = this.match(/[0-9a-fA-F]{4}/y);
        if (!hex) throw this.error('Bad \\u escape');
        out += String.fromCharCode(parseInt(hex[0], 16));
      } else {
        out += ({ n: '\n', t: '\t', r: '\r', b: '\b', f: '\f' } as Record<string, string>)[next] ?? next;
      }
    }
    throw this.error('This text is missing its closing quote');
  }

  value(): any {
    this.space();
    const ch = this.s[this.i];
    if (ch === '{') return this.object();
    if (ch === '[') return this.array();
    if (ch === '"' || ch === "'") return this.string();
    if (ch === '/') {
      const re = this.match(/\/((?:\\.|\[(?:\\.|[^\]\\])*\]|[^/\\[])+)\/([a-z]*)/y);
      if (!re) throw this.error('Bad regular expression');
      return new RegExp(re[1], re[2]);
    }
    const num = this.match(/-?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/y);
    if (num) return Number(num[0]);

    let name = this.word();
    if (name === 'true') return true;
    if (name === 'false') return false;
    if (name === 'null') return null;
    if (name === 'new') name = this.word();
    if (!['ObjectId', 'ISODate', 'Date'].includes(name)) throw this.error('Not sure what ' + name + ' means here');

    this.expect('(');
    const arg = this.eat(')') ? undefined : this.value();
    if (arg !== undefined) this.expect(')');
    if (name === 'ObjectId') return arg === undefined ? new ObjectId() : new ObjectId(String(arg));
    const date = arg === undefined ? new Date() : new Date(arg);
    if (Number.isNaN(date.getTime())) throw this.error('That is not a valid date');
    return date;
  }

  private object() {
    this.expect('{');
    const out: Record<string, any> = {};
    while (!this.eat('}')) {
      this.space();
      const quoted = this.s[this.i] === '"' || this.s[this.i] === "'";
      const key = quoted ? this.string() : (this.match(/\d+/y)?.[0] ?? this.word());
      this.expect(':');
      // defineProperty keeps a "__proto__" key as plain data.
      Object.defineProperty(out, key, { value: this.value(), enumerable: true, configurable: true, writable: true });
      if (!this.eat(',')) {
        this.expect('}');
        break;
      }
    }
    return out;
  }

  private array() {
    this.expect('[');
    const out: any[] = [];
    while (!this.eat(']')) {
      out.push(this.value());
      if (!this.eat(',')) {
        this.expect(']');
        break;
      }
    }
    return out;
  }
}
