import type { DatabaseSync, SQLInputValue } from 'node:sqlite';

/** Enough of D1 for these modules: numbered parameters and batches as one transaction. */
export function d1(sqlite: DatabaseSync): any {
  const wrap = (sql: string, values: SQLInputValue[] = []) => {
    const run = () => {
      const statement = sqlite.prepare(sql);
      if (statement.columns().length) return { results: statement.all(...values).map((row) => ({ ...row })), meta: { changes: 0 } };
      return { results: [], meta: { changes: Number(statement.run(...values).changes) } };
    };
    return {
      bind: (...next: SQLInputValue[]) => wrap(sql, next),
      first: async () => run().results[0] ?? null,
      all: async () => run(),
      run: async () => run(),
      runSync: run,
    };
  };
  return {
    prepare: (sql: string) => wrap(sql),
    batch: async (statements: Array<{ runSync: () => unknown }>) => {
      sqlite.exec('BEGIN');
      try {
        const results = statements.map((statement) => statement.runSync());
        sqlite.exec('COMMIT');
        return results;
      } catch (error) {
        sqlite.exec('ROLLBACK');
        throw error;
      }
    },
  };
}
