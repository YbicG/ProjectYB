import * as fs from 'fs';
import * as path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { BrowserWindow } from 'electron';
import { logger } from '../utils/logger';
import { drivers } from './db-drivers';

// execFile, not exec: a query or file name must never be read as a shell command.
const run = promisify(execFile);
const MAX_OUTPUT = { maxBuffer: 10 * 1024 * 1024, windowsHide: true };

export type DatabaseEngine = 'sqlite' | 'postgres' | 'mysql' | 'redis' | 'mongodb';

export interface DatabaseConnection {
  id: string;
  name: string;
  engine: DatabaseEngine;
  connectionString?: string;
  filePath?: string;
  maskedUri?: string;
  host?: string;
  port?: number;
  database?: string;
  username?: string;
  password?: string;
  projectId?: string;
  projectName?: string;
  envSource?: string;
  source: 'auto-discovered' | 'manual' | 'docker';
  createdAt: number;
}

export interface QueryResult {
  columns: string[];
  rows: Record<string, any>[];
  rowCount: number;
  durationMs: number;
  error?: string;
}

export interface TableColumn {
  name: string;
  type: string;
  nullable: boolean;
  isPrimary: boolean;
}

export interface TableSchema {
  name: string;
  type: 'table' | 'view' | 'collection';
  schema?: string;
  columns: TableColumn[];
  rowCount?: number;
  rowCountIsEstimate?: boolean;
}

export interface RedisKeyItem {
  key: string;
  type: string;
  ttl: number;
  value?: any;
}

function sanitizeConnectionString(uri: string): string {
  try {
    return uri.replace(/:([^:@]+)@/, ':••••@');
  } catch {
    return uri;
  }
}

function parseConnectionDetails(engine: DatabaseEngine, val: string) {
  let host = 'localhost';
  let port = engine === 'postgres' ? 5432 : engine === 'mysql' ? 3306 : engine === 'redis' ? 6379 : 27017;
  let database = '';
  let username = '';

  try {
    const parsed = new URL(val);
    host = parsed.hostname || host;
    port = parseInt(parsed.port, 10) || port;
    database = (parsed.pathname || '').replace(/^\//, '');
    username = parsed.username || '';
  } catch {}

  return { host, port, database, username };
}

function isPlaceholder(val: string): boolean {
  if (!val || val.trim().length < 4) return true;
  const lower = val.toLowerCase().trim();
  return (
    lower.includes('user:password@host') ||
    lower.includes('username:password') ||
    lower.includes('user:password@localhost') ||
    lower.includes('your_') ||
    lower.includes('placeholder') ||
    lower.includes('dummy') ||
    lower === '""' ||
    lower === "''"
  );
}

/** Drivers can bury the reason, for example when "localhost" fails on both IPv4 and IPv6. */
function describeError(err: any): string {
  const inner = err?.errors?.[0] ?? err;
  return inner?.sqlMessage || inner?.message || inner?.code || String(err);
}

const COMMON_SUBDIRS = ['', 'src', 'server', 'backend', 'api', 'app', 'prisma', 'data', 'db', 'config'];

export class DatabaseService {
  private mainWindow: BrowserWindow | null = null;

  setMainWindow(window: BrowserWindow) {
    this.mainWindow = window;
  }

  async discoverConnections(projects: Array<{ id: string; name: string; path: string }>): Promise<DatabaseConnection[]> {
    const discovered: DatabaseConnection[] = [];
    const seenKeys = new Set<string>();

    for (const project of projects) {
      if (!fs.existsSync(project.path)) continue;

      try {
        const scanDirs = [
          project.path,
          path.join(project.path, 'prisma'),
          path.join(project.path, 'data'),
          path.join(project.path, 'db'),
          path.join(project.path, 'src')
        ];

        for (const d of scanDirs) {
          if (fs.existsSync(d) && fs.statSync(d).isDirectory()) {
            try {
              const files = fs.readdirSync(d);
              for (const file of files) {
                if (file.endsWith('.sqlite') || file.endsWith('.sqlite3') || file.endsWith('.db')) {
                  const fullPath = path.join(d, file);
                  const rel = path.relative(project.path, fullPath).replace(/\\/g, '/');
                  const uniqueKey = project.id + ':sqlite:' + fullPath;

                  if (!seenKeys.has(uniqueKey)) {
                    seenKeys.add(uniqueKey);
                    discovered.push({
                      id: 'db_sqlite_' + project.id + '_' + file.replace(/[^a-zA-Z0-9_-]/g, '_'),
                      name: rel,
                      engine: 'sqlite',
                      filePath: fullPath,
                      maskedUri: rel,
                      projectId: project.id,
                      projectName: project.name,
                      envSource: 'Local SQLite File',
                      source: 'auto-discovered',
                      createdAt: Date.now()
                    });
                  }
                }
              }
            } catch {}
          }
        }
      } catch {}

      try {
        for (const sub of COMMON_SUBDIRS) {
          const targetDir = sub ? path.join(project.path, sub) : project.path;
          if (!fs.existsSync(targetDir) || !fs.statSync(targetDir).isDirectory()) continue;

          try {
            const files = fs.readdirSync(targetDir);
            const envFileNames = files
              .filter((f) => f.startsWith('.env') && !f.includes('node_modules'))
              .sort((a, b) => {
                const getScore = (name: string) => {
                  if (name === '.env') return 1;
                  if (name === '.env.local') return 2;
                  if (name === '.env.development' || name === '.env.dev') return 3;
                  if (name.includes('prod')) return 4;
                  if (name.includes('example') || name.includes('sample')) return 10;
                  return 5;
                };
                return getScore(a) - getScore(b);
              });

            for (const envFile of envFileNames) {
              const full = path.join(targetDir, envFile);
              try {
                const content = fs.readFileSync(full, 'utf8');
                const lines = content.split(/\r?\n/);

                for (const line of lines) {
                  const trimmed = line.trim();
                  if (!trimmed || trimmed.startsWith('#')) continue;
                  const eq = trimmed.indexOf('=');
                  if (eq === -1) continue;

                  const key = trimmed.substring(0, eq).trim();
                  let val = trimmed.substring(eq + 1).trim();
                  val = val.replace(/^["'](.*)["']$/, '$1').trim();

                  if (isPlaceholder(val)) continue;

                  const upperKey = key.toUpperCase();
                  let engine: DatabaseEngine | null = null;

                  if (val.startsWith('postgres://') || val.startsWith('postgresql://') || upperKey.includes('POSTGRES_URL')) {
                    engine = 'postgres';
                  } else if (val.startsWith('mysql://') || upperKey.includes('MYSQL_URL')) {
                    engine = 'mysql';
                  } else if (val.startsWith('redis://') || val.startsWith('rediss://') || upperKey.includes('REDIS_URL')) {
                    engine = 'redis';
                  } else if (
                    val.startsWith('mongodb://') ||
                    val.startsWith('mongodb+srv://') ||
                    upperKey.includes('MONGO_URI') ||
                    upperKey.includes('MONGODB_URI') ||
                    key === 'mongoURI'
                  ) {
                    engine = 'mongodb';
                  } else if (val.startsWith('file:') || val.endsWith('.db') || val.endsWith('.sqlite')) {
                    const cleanPath = val.replace(/^file:\.?\/?/, '');
                    const resolved = path.isAbsolute(cleanPath) ? cleanPath : path.join(targetDir, cleanPath);
                    if (fs.existsSync(resolved)) {
                      engine = 'sqlite';
                      val = resolved;
                    }
                  }

                  if (engine) {
                    const details = engine !== 'sqlite' ? parseConnectionDetails(engine, val) : { host: 'localhost', port: 5432, database: '', username: '' };
                    const uniqueKey = project.id + ':' + engine + ':' + val;

                    if (!seenKeys.has(uniqueKey)) {
                      seenKeys.add(uniqueKey);
                      const displayEnv = sub ? sub + '/' + envFile : envFile;
                      const masked = engine !== 'sqlite' ? sanitizeConnectionString(val) : val;

                      discovered.push({
                        id: 'db_' + engine + '_' + project.id + '_' + key.replace(/[^a-zA-Z0-9_-]/g, '_'),
                        name: key,
                        engine,
                        connectionString: engine !== 'sqlite' ? val : undefined,
                        filePath: engine === 'sqlite' ? val : undefined,
                        maskedUri: masked,
                        host: details.host,
                        port: details.port,
                        database: details.database,
                        username: details.username,
                        projectId: project.id,
                        projectName: project.name,
                        envSource: displayEnv,
                        source: 'auto-discovered',
                        createdAt: Date.now()
                      });
                    }
                  }
                }
              } catch {}
            }
          } catch {}
        }
      } catch {}
    }

    return discovered;
  }

  async testConnection(conn: DatabaseConnection): Promise<{ success: boolean; message: string; pingMs?: number }> {
    const start = Date.now();

    if (conn.engine === 'sqlite') {
      if (!conn.filePath || !fs.existsSync(conn.filePath)) {
        return { success: false, message: 'SQLite database file not found on disk' };
      }
      try {
        const stats = fs.statSync(conn.filePath);
        return {
          success: true,
          message: 'SQLite database active (' + Math.round(stats.size / 1024) + ' KB)',
          pingMs: Date.now() - start
        };
      } catch (err: any) {
        return { success: false, message: err.message };
      }
    }

    try {
      const server = await drivers[conn.engine].ping(conn);
      return { success: true, message: 'Connected to ' + server, pingMs: Date.now() - start };
    } catch (err: any) {
      return { success: false, message: describeError(err) };
    }
  }

  async executeQuery(conn: DatabaseConnection, query: string): Promise<QueryResult> {
    const start = Date.now();

    if (conn.engine === 'sqlite') {
      return this.executeSqliteQuery(conn, query, start);
    }

    try {
      const result = await drivers[conn.engine].query(conn, query);
      return { ...result, durationMs: Date.now() - start };
    } catch (err: any) {
      const error = describeError(err);
      return { columns: ['error'], rows: [{ error }], rowCount: 0, durationMs: Date.now() - start, error };
    }
  }

  /** Throws when the database can't be read, so the screen can say why instead of looking empty. */
  async getSchema(conn: DatabaseConnection): Promise<TableSchema[]> {
    if (conn.engine === 'sqlite') {
      return conn.filePath ? this.getSqliteSchema(conn.filePath) : [];
    }
    try {
      return await drivers[conn.engine].schema(conn);
    } catch (err: any) {
      throw new Error(describeError(err));
    }
  }

  async getRedisKeys(conn: DatabaseConnection, pattern: string = '*'): Promise<RedisKeyItem[]> {
    try {
      return await drivers.redis.keys(conn, pattern);
    } catch (err: any) {
      throw new Error(describeError(err));
    }
  }

  private async executeSqliteQuery(conn: DatabaseConnection, query: string, start: number): Promise<QueryResult> {
    if (!conn.filePath || !fs.existsSync(conn.filePath)) {
      return { columns: ['error'], rows: [{ error: 'SQLite file not found' }], rowCount: 0, durationMs: 0, error: 'SQLite file not found' };
    }

    const trimmed = query.trim();
    const upper = trimmed.toUpperCase();
    const isSelect = upper.startsWith('SELECT') || upper.startsWith('PRAGMA') || upper.startsWith('EXPLAIN') || upper.startsWith('WITH');

    // Tier 1: Try node:sqlite if available in runtime
    try {
      const { DatabaseSync } = require('node:sqlite');
      const db = new DatabaseSync(conn.filePath);
      if (isSelect) {
        const stmt = db.prepare(trimmed);
        const rows = stmt.all();
        let columns: string[] = [];
        if (typeof stmt.columns === 'function') {
          try {
            columns = stmt.columns().map((c: any) => c.name);
          } catch {}
        }
        if (columns.length === 0 && rows.length > 0) {
          columns = Object.keys(rows[0]);
        }
        db.close();
        return { columns, rows, rowCount: rows.length, durationMs: Date.now() - start };
      } else {
        db.exec(trimmed);
        db.close();
        return { columns: ['status', 'message'], rows: [{ status: 'SUCCESS', message: 'Executed query successfully' }], rowCount: 1, durationMs: Date.now() - start };
      }
    } catch (err: any) {
      // A write that failed must not be tried again by the next tier.
      if (!isSelect && !/node:sqlite/.test(err.message)) {
        return { columns: ['error'], rows: [{ error: err.message }], rowCount: 0, durationMs: Date.now() - start, error: err.message };
      }
    }

    // Tier 2: sqlite3 CLI with -json
    try {
      const { stdout } = await run('sqlite3', [...(isSelect ? ['-json'] : []), conn.filePath, trimmed], MAX_OUTPUT);
      if (isSelect) {
        const trimmedOut = stdout.trim();
        let rows: any[] = [];
        if (trimmedOut) {
          try {
            rows = JSON.parse(trimmedOut);
            if (!Array.isArray(rows)) rows = [rows];
          } catch {
            rows = [{ output: trimmedOut }];
          }
        }
        const columns = rows.length > 0 ? Object.keys(rows[0]) : [];
        return { columns, rows, rowCount: rows.length, durationMs: Date.now() - start };
      } else {
        return { columns: ['status', 'message'], rows: [{ status: 'SUCCESS', message: 'Executed statement successfully' }], rowCount: 1, durationMs: Date.now() - start };
      }
    } catch (err: any) {
      const missing = err.code === 'ENOENT' || /unknown option/i.test(err.stderr || '');
      const error = (err.stderr || err.message).trim();
      if (!missing) {
        return { columns: ['error'], rows: [{ error }], rowCount: 0, durationMs: Date.now() - start, error };
      }
      // Tier 3: Python sqlite3 fallback
      try {
        const pyScript = `import sqlite3, json, sys
conn = sqlite3.connect(sys.argv[1])
conn.row_factory = sqlite3.Row
cur = conn.cursor()
cur.execute(sys.argv[2])
if ${isSelect ? 'True' : 'False'}:
    fetched = cur.fetchall()
    rows = [dict(r) for r in fetched]
    cols = [d[0] for d in cur.description] if cur.description else []
    print(json.dumps({'cols': cols, 'rows': rows}))
else:
    conn.commit()
    print(json.dumps({'cols': ['status', 'message'], 'rows': [{'status': 'SUCCESS', 'message': 'Executed statement successfully'}]}))
conn.close()`;
        const { stdout: pyOut } = await run('python', ['-c', pyScript, conn.filePath, trimmed], MAX_OUTPUT);
        const parsed = JSON.parse(pyOut.trim());
        return { columns: parsed.cols || [], rows: parsed.rows || [], rowCount: (parsed.rows || []).length, durationMs: Date.now() - start };
      } catch (pyErr: any) {
        const message = pyErr.code === 'ENOENT'
          ? 'Install the sqlite3 command line tool or Python to query SQLite files'
          : (pyErr.stderr || pyErr.message).trim().split('\n').pop();
        return { columns: ['error'], rows: [{ error: message }], rowCount: 0, durationMs: Date.now() - start, error: message };
      }
    }
  }

  private async getSqliteSchema(filePath: string): Promise<TableSchema[]> {
    if (!fs.existsSync(filePath)) return [];

    // Tier 1: Try node:sqlite if available
    try {
      const { DatabaseSync } = require('node:sqlite');
      const db = new DatabaseSync(filePath, { readOnly: true });
      const tables = db.prepare("SELECT name, type FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%' ORDER BY name ASC").all() as Array<{ name: string; type: 'table' | 'view' }>;
      const schema: TableSchema[] = [];
      for (const tbl of tables) {
        try {
          const info = db.prepare("PRAGMA table_info('" + tbl.name.replace(/'/g, "''") + "')").all() as any[];
          let rowCount = 0;
          try {
            const cntRes = db.prepare("SELECT COUNT(*) as count FROM \"" + tbl.name.replace(/"/g, '""') + "\"").get() as any;
            rowCount = cntRes?.count ?? 0;
          } catch {}
          schema.push({
            name: tbl.name,
            type: tbl.type,
            rowCount,
            columns: info.map((c) => ({
              name: c.name,
              type: c.type || 'TEXT',
              nullable: c.notnull === 0,
              isPrimary: (c.pk || 0) > 0
            }))
          });
        } catch {}
      }
      db.close();
      if (schema.length > 0) return schema;
    } catch {
      // Fall through to Tier 2
    }

    // Tier 2: sqlite3 CLI
    try {
      const { stdout } = await run('sqlite3', ['-json', filePath, "SELECT name, type FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%' ORDER BY name ASC;"], MAX_OUTPUT);
      let tables: any = stdout.trim() ? JSON.parse(stdout.trim()) : [];
      if (!Array.isArray(tables)) tables = tables ? [tables] : [];
      const schema: TableSchema[] = [];

      for (const tbl of tables) {
        try {
          const { stdout: infoOut } = await run('sqlite3', ['-json', filePath, `PRAGMA table_info('${tbl.name.replace(/'/g, "''")}');`], MAX_OUTPUT);
          let info: any = infoOut.trim() ? JSON.parse(infoOut.trim()) : [];
          if (!Array.isArray(info)) info = info ? [info] : [];

          let rowCount = 0;
          try {
            const { stdout: cntOut } = await run('sqlite3', ['-json', filePath, `SELECT COUNT(*) as count FROM "${tbl.name.replace(/"/g, '""')}";`], MAX_OUTPUT);
            let cntParsed: any = cntOut.trim() ? JSON.parse(cntOut.trim()) : [];
            if (!Array.isArray(cntParsed)) cntParsed = cntParsed ? [cntParsed] : [];
            rowCount = cntParsed[0]?.count ?? 0;
          } catch {}

          schema.push({
            name: tbl.name,
            type: tbl.type || 'table',
            rowCount,
            columns: info.map((c: any) => ({
              name: c.name,
              type: c.type || 'TEXT',
              nullable: c.notnull === 0,
              isPrimary: (c.pk || 0) > 0
            }))
          });
        } catch {}
      }
      if (schema.length > 0) return schema;
    } catch (err: any) {
      logger.warn('[DatabaseService] Tier 2 SQLite schema introspection failed for ' + filePath + ': ' + err.message);
    }

    // Tier 3: Python sqlite3 schema fallback
    try {
      const pyScript = `import sqlite3, json, sys
conn = sqlite3.connect(sys.argv[1])
cur = conn.cursor()
cur.execute("SELECT name, type FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%' ORDER BY name ASC;")
tables = cur.fetchall()
result = []
for tname, ttype in tables:
    cur.execute(f"PRAGMA table_info('{tname}')")
    cols = cur.fetchall()
    cnt = 0
    try:
        cur.execute(f'SELECT COUNT(*) FROM "{tname}"')
        cnt = cur.fetchone()[0]
    except:
        pass
    col_list = [{'name': c[1], 'type': c[2] or 'TEXT', 'nullable': c[3] == 0, 'isPrimary': c[5] > 0} for c in cols]
    result.append({'name': tname, 'type': ttype, 'rowCount': cnt, 'columns': col_list})
print(json.dumps(result))
conn.close()`;
      const { stdout: pyOut } = await run('python', ['-c', pyScript, filePath], MAX_OUTPUT);
      return JSON.parse(pyOut.trim()) || [];
    } catch (err: any) {
      logger.warn('[DatabaseService] Failed to introspect SQLite schema for ' + filePath + ': ' + err.message);
      return [];
    }
  }

}

export const databaseService = new DatabaseService();