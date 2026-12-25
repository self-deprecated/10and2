// The SQL the store needs, over either of the brain's two homes: `node:sqlite` on Lattice, a Durable Object's own
// SQLite in the cloud. Only what `Store` uses: statements with positional parameters, and transactions.

export type SqlValue = string | number | bigint | null | Uint8Array;

export interface SqlStatement {
  run(...params: SqlValue[]): { changes: number | bigint };
  get(...params: SqlValue[]): unknown;
  all(...params: SqlValue[]): unknown[];
}

export interface SqlDb {
  /** One or more statements without parameters. */
  exec(sql: string): void;
  prepare(sql: string): SqlStatement;
  /** Runs `fn` in one transaction: all of it commits, or none of it does. Inside another, it's part of that one. */
  transaction<T>(fn: () => T): T;
  close(): void;
}

/** The subset of `node:sqlite`'s `DatabaseSync` used here. */
type NodeDatabase = {
  exec(sql: string): void;
  prepare(sql: string): SqlStatement;
  close(): void;
};

export function nodeSql(db: NodeDatabase): SqlDb {
  let depth = 0;
  // Each statement is prepared once: the store asks for the same few hundred by their text on every call. Bounded, since
  // a list's length is part of its text. Emptied by `exec`, which changes the schema: on Node 22 a `SELECT *` kept from
  // before misses a new column.
  const prepared = new Map<string, SqlStatement>();
  return {
    exec: (sql) => {
      prepared.clear();
      db.exec(sql);
    },
    prepare: (sql) => {
      let s = prepared.get(sql);
      if (!s) {
        if (prepared.size >= 1000) prepared.clear();
        prepared.set(sql, (s = db.prepare(sql)));
      }
      return s;
    },
    transaction<T>(fn: () => T): T {
      // Within one already (a batch's change keeping its drafts, server.ts): it commits, or not, with that one.
      if (depth) return fn();
      db.exec("BEGIN IMMEDIATE");
      depth++;
      try {
        const out = fn();
        db.exec("COMMIT");
        return out;
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      } finally {
        depth--;
      }
    },
    close: () => db.close(),
  };
}

/** The subset of a Durable Object's `ctx.storage` used here (`@cloudflare/workers-types`' `DurableObjectStorage`). */
export type DurableStorage = {
  sql: { exec(query: string, ...bindings: unknown[]): { toArray(): Record<string, unknown>[] } };
  transactionSync<T>(fn: () => T): T;
};

/**
 * A Durable Object's SQLite. It refuses `BEGIN`/`COMMIT` and journal pragmas (it manages both itself), so those never
 * reach it: transactions go through `transactionSync`, and the store asks for WAL only on Node.
 */
export function durableSql(storage: DurableStorage): SqlDb {
  let depth = 0;
  const all = (sql: string, params: SqlValue[]) => storage.sql.exec(sql, ...params).toArray();
  return {
    exec: (sql) => void storage.sql.exec(sql).toArray(),
    prepare: (sql) => ({
      run: (...params) => {
        all(sql, params);
        return { changes: Number(storage.sql.exec("SELECT changes() AS n").toArray()[0]?.n ?? 0) };
      },
      get: (...params) => all(sql, params)[0],
      all: (...params) => all(sql, params),
    }),
    transaction<T>(fn: () => T): T {
      if (depth) return fn();
      depth++;
      try {
        return storage.transactionSync(fn);
      } finally {
        depth--;
      }
    },
    close: () => {},
  };
}
