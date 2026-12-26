import { drizzle, type PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import postgres from 'postgres'
import * as schema from '../database/schema'

export type Db = PostgresJsDatabase<typeof schema>
export type DbTransaction = Parameters<Parameters<Db['transaction']>[0]>[0]

export interface DbConnection {
  db: Db
  close: () => Promise<void>
}

/** Open a connection pool. Connections are made lazily, on the first query. */
export function createDbConnection(url: string, options: postgres.Options<Record<string, never>> = {}): DbConnection {
  const client = postgres(url, options)
  return {
    db: drizzle(client, { schema }),
    close: () => client.end({ timeout: 5 })
  }
}

let connection: DbConnection | undefined

/**
 * The process-wide Postgres connection.
 *
 * Not used by the application yet: Neo4j stays the only live database until the
 * cutover described in ADR-0009, so a missing DATABASE_URL only matters here.
 */
export function useDb(): Db {
  if (!connection) {
    const url = process.env.DATABASE_URL
    if (!url) throw new Error('DATABASE_URL is not set')
    connection = createDbConnection(url)
  }
  return connection.db
}

/** Close the pool opened by useDb(), if there is one. */
export async function closeDb(): Promise<void> {
  const current = connection
  connection = undefined
  await current?.close()
}
