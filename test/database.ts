import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

// Exercise the production schema and SQL, including D1's transactional batch semantics.
export const database = () => {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(readFileSync(new URL("../schema.sql", import.meta.url), "utf8"));
  sqlite.exec(`INSERT INTO users (id, status, currency, timezone) VALUES
    (1, 'approved', 'EUR', 'Europe/Helsinki'), (2, 'approved', 'EUR', 'UTC')`);
  const prepare = (sql: string) => {
    let params: unknown[] = [];
    const indices: number[] = [];
    const query = sqlite.prepare(sql.replace(/\?(\d+)/g, (_, n) => {
      indices.push(Number(n) - 1);
      return "?";
    }));
    const statement = {
      bind: (...values: unknown[]) => {
        params = indices.length ? indices.map(i => values[i]) : values;
        return statement;
      },
      first: () => query.get(...params) ?? null,
      run: () => ({ meta: { changes: Number(query.run(...params).changes) } }),
      all: () => ({ results: query.all(...params) }),
    };
    return statement;
  };
  const db = {
    prepare,
    batch: async (statements: ReturnType<typeof prepare>[]) => {
      sqlite.exec("BEGIN");
      try {
        const results = statements.map(statement => statement.all());
        sqlite.exec("COMMIT");
        return results;
      } catch (error) {
        sqlite.exec("ROLLBACK");
        throw error;
      }
    },
  } as unknown as D1Database;
  return { db, sqlite };
};
