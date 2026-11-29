import pg from "pg";

export type Pool = pg.Pool;

export function createPool(databaseUrl: string, opts: { schema?: string } = {}): Pool {
  if (opts.schema !== undefined && !/^[a-z_][a-z0-9_]*$/.test(opts.schema)) {
    throw new Error("schema must be a plain lowercase identifier");
  }
  return new pg.Pool({
    connectionString: databaseUrl,
    ...(opts.schema ? { options: `-c search_path=${opts.schema}` } : {}),
  });
}
