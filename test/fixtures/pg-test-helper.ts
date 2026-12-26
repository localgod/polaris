/**
 * Postgres helper for repository tests.
 *
 * Uses a dedicated database, created and migrated on first use, so specs can
 * truncate every table instead of tracking name prefixes.
 */
import { fileURLToPath } from 'node:url'
import { sql } from 'drizzle-orm'
import { migrate } from 'drizzle-orm/postgres-js/migrator'
import postgres from 'postgres'
import { createDbConnection, type Db, type DbConnection } from '../../server/utils/db'

const DEFAULT_URL = 'postgres://polaris:devpassword@localhost:5432/polaris_test'
const MIGRATIONS = fileURLToPath(new URL('../../server/database/migrations', import.meta.url))
const UNREACHABLE = new Set(['ECONNREFUSED', 'ENOTFOUND', 'ETIMEDOUT', 'CONNECT_TIMEOUT'])
const silent = { onnotice: () => {} }

export interface PgTestContext {
  db: Db
  /** False when no server is reachable. Never false in CI, where that is an error. */
  available: boolean
  close: () => Promise<void>
}

/** Specs truncate everything, so refuse any database that isn't clearly for tests. */
export function assertTestDatabase(url: string): string {
  const name = decodeURIComponent(new URL(url).pathname.slice(1))
  if (!/^[a-z0-9_]+_test$/.test(name)) {
    throw new Error(`Refusing to run tests against database '${name}': its name must end in _test`)
  }
  return name
}

async function createDatabaseIfMissing(url: string, name: string): Promise<void> {
  const adminUrl = new URL(url)
  adminUrl.pathname = '/postgres'
  const admin = postgres(adminUrl.href, { ...silent, max: 1, connect_timeout: 5 })
  try {
    const existing = await admin`select 1 from pg_database where datname = ${name}`
    if (existing.length === 0) await admin`create database ${admin(name)}`
  } finally {
    await admin.end()
  }
}

export async function getPgTestContext(url = process.env.DATABASE_TEST_URL || DEFAULT_URL): Promise<PgTestContext> {
  const name = assertTestDatabase(url)
  let available = true
  try {
    await createDatabaseIfMissing(url, name)
  } catch (error) {
    // Only a missing server is skippable. Bad credentials or broken SQL must fail.
    const code = (error as { code?: string }).code ?? ''
    if (process.env.CI || !UNREACHABLE.has(code)) throw error
    available = false
    console.warn('\n⚠️  Postgres not available. Postgres tests will be skipped.\n')
  }

  const connection: DbConnection = createDbConnection(url, silent)
  if (available) await migrate(connection.db, { migrationsFolder: MIGRATIONS })
  return { ...connection, available }
}

/** Empty every application table. The migration journal lives in another schema and is kept. */
export async function truncateAll(db: Db): Promise<void> {
  const tables = await db.execute<{ name: string }>(
    sql`select format('%I.%I', schemaname, tablename) as name from pg_tables where schemaname = 'public'`
  )
  if (tables.length === 0) return
  await db.execute(sql.raw(`truncate ${tables.map(table => table.name).join(', ')} restart identity cascade`))
}
