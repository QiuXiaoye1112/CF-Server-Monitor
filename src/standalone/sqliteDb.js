import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

function normalizeBindArg(value) {
  if (value === undefined) return null;
  if (typeof value === 'boolean') return value ? 1 : 0;
  return value;
}

function normalizeRow(row) {
  if (!row || typeof row !== 'object') return row;
  return { ...row };
}

function isReadStatement(sql) {
  return /^\s*(SELECT|WITH|PRAGMA|EXPLAIN)\b/i.test(String(sql || ''));
}

class SqlitePreparedStatement {
  constructor(db, sql, boundParams = []) {
    this.db = db;
    this.sql = sql;
    this.boundParams = boundParams;
  }

  bind(...args) {
    return new SqlitePreparedStatement(
      this.db,
      this.sql,
      args.map(normalizeBindArg)
    );
  }

  _executeRaw() {
    const stmt = this.db.prepare(this.sql);
    if (isReadStatement(this.sql)) {
      const rows = stmt.all(...this.boundParams).map(normalizeRow);
      return {
        results: rows,
        success: true,
        meta: {
          changes: 0,
          last_row_id: 0,
          rows_read: rows.length
        }
      };
    }

    const info = stmt.run(...this.boundParams);
    return {
      results: [],
      success: true,
      meta: {
        changes: Number(info?.changes || 0),
        last_row_id: Number(info?.lastInsertRowid || 0),
        rows_read: 0
      }
    };
  }

  async first(columnName) {
    const stmt = this.db.prepare(this.sql);
    const row = stmt.get(...this.boundParams);
    if (row === undefined) return null;
    const normalized = normalizeRow(row);
    if (typeof columnName === 'string' && columnName.length > 0) {
      return Object.prototype.hasOwnProperty.call(normalized, columnName)
        ? normalized[columnName]
        : null;
    }
    return normalized;
  }

  async all() {
    const stmt = this.db.prepare(this.sql);
    const rows = stmt.all(...this.boundParams).map(normalizeRow);
    return {
      results: rows,
      success: true,
      meta: {
        changes: 0,
        last_row_id: 0,
        rows_read: rows.length
      }
    };
  }

  async run() {
    const stmt = this.db.prepare(this.sql);
    const info = stmt.run(...this.boundParams);
    return {
      results: [],
      success: true,
      meta: {
        changes: Number(info?.changes || 0),
        last_row_id: Number(info?.lastInsertRowid || 0)
      }
    };
  }
}

export class SqliteD1Database {
  constructor(dbPath = './data/monitor.db') {
    this.dbPath = dbPath;
    if (dbPath !== ':memory:' && !dbPath.startsWith('file:')) {
      fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA synchronous = NORMAL;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS _do_storage (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);
  }

  prepare(sql) {
    return new SqlitePreparedStatement(this.db, sql);
  }

  async batch(statements) {
    const list = Array.isArray(statements) ? statements : [];
    const results = [];
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const statement of list) {
        results.push(statement._executeRaw());
      }
      this.db.exec('COMMIT');
    } catch (error) {
      try {
        this.db.exec('ROLLBACK');
      } catch (_) {}
      throw error;
    }
    return results;
  }

  async exec(sql) {
    this.db.exec(sql);
    return { count: 0, duration: 0 };
  }

  close() {
    try {
      this.db.close();
    } catch (_) {}
  }
}

export class SqliteDoStorage {
  constructor(sqliteD1, onAlarm = null) {
    this.sqliteD1 = sqliteD1;
    this.onAlarm = onAlarm;
    this.alarmTimer = null;
    this.alarmAt = 0;
  }

  async get(key) {
    const row = await this.sqliteD1
      .prepare('SELECT value FROM _do_storage WHERE key = ?')
      .bind(String(key))
      .first();
    if (!row || typeof row.value !== 'string') return undefined;
    try {
      return JSON.parse(row.value);
    } catch (_) {
      return undefined;
    }
  }

  async put(key, value) {
    await this.sqliteD1
      .prepare('INSERT OR REPLACE INTO _do_storage (key, value) VALUES (?, ?)')
      .bind(String(key), JSON.stringify(value ?? null))
      .run();
  }

  async delete(key) {
    await this.sqliteD1
      .prepare('DELETE FROM _do_storage WHERE key = ?')
      .bind(String(key))
      .run();
  }

  async setAlarm(timestampMs) {
    const target = Number(timestampMs);
    if (!Number.isFinite(target)) return;
    if (this.alarmAt === target && this.alarmTimer) return;
    if (this.alarmTimer) {
      clearTimeout(this.alarmTimer);
      this.alarmTimer = null;
    }
    this.alarmAt = target;
    const delayMs = Math.max(50, Math.min(target - Date.now(), 2147483647));
    this.alarmTimer = setTimeout(() => {
      this.alarmTimer = null;
      this.alarmAt = 0;
      if (typeof this.onAlarm === 'function') {
        Promise.resolve(this.onAlarm()).catch(err => {
          console.warn('[standalone-do] alarm error:', err?.message || err);
        });
      }
    }, delayMs);
    if (typeof this.alarmTimer.unref === 'function') {
      this.alarmTimer.unref();
    }
  }

  clearAlarm() {
    if (this.alarmTimer) {
      clearTimeout(this.alarmTimer);
      this.alarmTimer = null;
    }
    this.alarmAt = 0;
  }
}
