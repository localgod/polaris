import { existsSync } from 'node:fs'
import { loadEnvFile } from 'node:process'
import { createDbConnection, type DbConnection } from '../../server/utils/db'

/** Connect to DATABASE_URL, reading .env if there is one. Variables already set win over .env. */
export function connectFromEnv(): DbConnection {
  if (existsSync('.env')) loadEnvFile('.env')
  const url = process.env.DATABASE_URL
  if (!url) throw new Error('DATABASE_URL is not set')
  return createDbConnection(url, { onnotice: () => {} })
}

/** The part of a database error worth printing. Drizzle's own message repeats the whole statement. */
export function errorMessage(error: unknown): string {
  const { message, cause } = error as Error
  return cause instanceof Error ? cause.message : message
}
