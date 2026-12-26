#!/usr/bin/env node

/**
 * Apply pending Postgres migrations to DATABASE_URL.
 *
 * Uses Drizzle's own migrator instead of drizzle-kit, so the migrator image
 * doesn't need development dependencies. Both keep the same journal table.
 */

import { fileURLToPath } from 'node:url'
import { migrate } from 'drizzle-orm/postgres-js/migrator'
import { connectFromEnv, errorMessage } from './database'

const migrationsFolder = fileURLToPath(new URL('../../server/database/migrations', import.meta.url))

async function main(): Promise<void> {
  const { db, close } = connectFromEnv()
  try {
    await migrate(db, { migrationsFolder })
    console.log('Migrations applied.')
  } finally {
    await close()
  }
}

main().catch((error: unknown) => {
  console.error(errorMessage(error))
  process.exitCode = 1
})
