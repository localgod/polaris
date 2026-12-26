#!/usr/bin/env node

/**
 * Seed development data: the teams in schema/fixtures/tech-catalog.json.
 *
 * Usage:
 *   npm run seed            # add or update the teams
 *   npm run seed:clear      # empty every table first
 */

import { readFileSync } from 'node:fs'
import { sql } from 'drizzle-orm'
import { teams } from '../../server/database/schema'
import type { Db } from '../../server/utils/db'
import { connectFromEnv, errorMessage } from './database'

interface FixtureData {
  teams: Array<{ name: string; email: string; responsibilityArea: string }>
}

async function clearData(db: Db): Promise<void> {
  console.log('🗑️  Clearing existing data...')
  // The migration journal is in another schema, so it is kept.
  const tables = await db.execute<{ name: string }>(
    sql`select format('%I.%I', schemaname, tablename) as name from pg_tables where schemaname = 'public'`
  )
  if (tables.length > 0) await db.execute(sql.raw(`truncate ${tables.map(table => table.name).join(', ')} restart identity cascade`))
}

async function seed(clear: boolean): Promise<void> {
  const fixtures: FixtureData = JSON.parse(readFileSync('schema/fixtures/tech-catalog.json', 'utf-8'))
  const { db, close } = connectFromEnv()
  try {
    if (clear) await clearData(db)
    for (const { name, email, responsibilityArea } of fixtures.teams) {
      await db.insert(teams).values({ name, email, responsibilityArea })
        .onConflictDoUpdate({ target: teams.name, set: { email, responsibilityArea } })
    }
    console.log(`✅ Seeded ${fixtures.teams.length} teams`)
    console.log('💡 To add systems, components and technologies, start the app and run: npm run seed:github')
  } finally {
    await close()
  }
}

seed(process.argv.includes('--clear')).catch((error: unknown) => {
  console.error('❌ Error:', errorMessage(error))
  process.exitCode = 1
})
