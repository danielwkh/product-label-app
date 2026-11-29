/*
 * D1 相容層：用 better-sqlite3 在本機（NAS）提供和 Cloudflare D1 一樣的介面。
 *
 * 為什麼要這層：`functions/api/[[path]].js` 完全不用改一行，同一支程式
 * 在 Cloudflare 上跑 D1、在 NAS 上跑本地 SQLite 檔。
 *
 * 支援的介面（API 檔案實際用到的都覆蓋了）：
 *   env.DB.prepare(sql).bind(...args).all() / .first() / .run()
 *   env.DB.batch([prepared, ...])   ← 一次多筆，會包在一個交易裡
 *   env.DB.exec(sql)
 */
import Database from 'better-sqlite3';

export function createD1(filePath) {
  const db = new Database(filePath);
  db.pragma('journal_mode = WAL');   // 同時讀寫比較穩
  db.pragma('synchronous = NORMAL');
  db.pragma('foreign_keys = ON');

  function makeStatement(sql, params = []) {
    return {
      _sql: sql,
      _params: params,
      bind(...args) {
        return makeStatement(sql, args);
      },
      async all() {
        const statement = db.prepare(sql);
        return { results: statement.all(...params), success: true, meta: {} };
      },
      async first(column) {
        const statement = db.prepare(sql);
        const row = statement.get(...params);
        if (!row) return null;
        return column ? (row[column] ?? null) : row;
      },
      async run() {
        const statement = db.prepare(sql);
        const info = statement.run(...params);
        return {
          success: true,
          results: [],
          meta: { changes: info.changes, last_row_id: Number(info.lastInsertRowid) }
        };
      }
    };
  }

  return {
    prepare(sql) {
      return makeStatement(sql);
    },

    /** D1 的 batch：全部成功才算成功（這裡用 SQLite 交易達成） */
    async batch(statements) {
      const list = Array.isArray(statements) ? statements : [];
      const out = [];
      const run = db.transaction(() => {
        for (const item of list) {
          const statement = db.prepare(item._sql);
          const info = statement.run(...(item._params || []));
          out.push({ success: true, results: [], meta: { changes: info.changes } });
        }
      });
      run();
      return out;
    },

    async exec(sql) {
      db.exec(sql);
      return { success: true };
    },

    /** 測試 / 維運用：直接拿到底層連線 */
    _raw: db,
    close() {
      db.close();
    }
  };
}
