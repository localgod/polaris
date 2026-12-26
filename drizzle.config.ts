import { existsSync } from 'node:fs'
import { loadEnvFile } from 'node:process'
import { defineConfig } from 'drizzle-kit'

if (existsSync('.env')) loadEnvFile('.env')

export default defineConfig({
  dialect: 'postgresql',
  schema: './server/database/schema/index.ts',
  out: './server/database/migrations',
  // Only db:migrate connects; db:generate works from the schema files alone.
  dbCredentials: { url: process.env.DATABASE_URL ?? '' },
  strict: true
})
