import { sql } from 'drizzle-orm'
import { boolean, index, integer, jsonb, pgTable, text, uuid } from 'drizzle-orm/pg-core'
import { timestamptz } from './columns'

/** Jobs copy names instead of referencing rows, so their history outlives what they worked on. */
const jobStatus = () => text('status', { enum: ['queued', 'running', 'completed', 'failed', 'cancelled'] }).notNull().default('queued')

export const healthRefreshJobs = pgTable('health_refresh_jobs', {
  id: uuid('id').primaryKey().defaultRandom(),
  status: jobStatus(),
  trigger: text('trigger', { enum: ['sbom_import', 'scheduled', 'manual'] }).notNull(),
  /** Null when the job covers every system. */
  systemName: text('system_name'),
  totalItems: integer('total_items').notNull().default(0),
  completedItems: integer('completed_items').notNull().default(0),
  failedItems: integer('failed_items').notNull().default(0),
  createdAt: timestamptz('created_at').notNull().defaultNow(),
  startedAt: timestamptz('started_at'),
  finishedAt: timestamptz('finished_at'),
  error: text('error'),
  correlationId: text('correlation_id')
}, table => [index('health_refresh_jobs_created_at_idx').on(table.createdAt)])

export const healthRefreshJobItems = pgTable('health_refresh_job_items', {
  id: uuid('id').primaryKey().defaultRandom(),
  jobId: uuid('job_id').notNull().references(() => healthRefreshJobs.id, { onDelete: 'cascade' }),
  componentPurl: text('component_purl').notNull(),
  componentName: text('component_name').notNull(),
  componentVersion: text('component_version').notNull(),
  packageManager: text('package_manager'),
  status: text('status', { enum: ['pending', 'running', 'refreshed', 'failed', 'skipped'] }).notNull().default('pending'),
  failedSources: text('failed_sources').array().notNull().default(sql`'{}'`),
  failedFields: text('failed_fields').array().notNull().default(sql`'{}'`),
  errorSummary: text('error_summary'),
  startedAt: timestamptz('started_at'),
  finishedAt: timestamptz('finished_at')
}, table => [
  index('health_refresh_job_items_job_id_idx').on(table.jobId, table.status),
  index('health_refresh_job_items_failed_idx').on(table.finishedAt).where(sql`status = 'failed'`)
])

export const importJobs = pgTable('import_jobs', {
  id: uuid('id').primaryKey().defaultRandom(),
  type: text('type', { enum: ['github-org'] }).notNull(),
  status: jobStatus(),
  requestedBy: text('requested_by').notNull(),
  organization: text('organization').notNull(),
  filters: jsonb('filters').$type<{ language?: string; topic?: string; namePattern?: string }>().notNull(),
  dryRun: boolean('dry_run').notNull(),
  total: integer('total').notNull().default(0),
  completed: integer('completed').notNull().default(0),
  failed: integer('failed').notNull().default(0),
  skipped: integer('skipped').notNull().default(0),
  createdAt: timestamptz('created_at').notNull().defaultNow(),
  startedAt: timestamptz('started_at'),
  finishedAt: timestamptz('finished_at'),
  error: text('error')
}, table => [index('import_jobs_created_at_idx').on(table.createdAt)])

export const importJobItems = pgTable('import_job_items', {
  id: uuid('id').primaryKey().defaultRandom(),
  jobId: uuid('job_id').notNull().references(() => importJobs.id, { onDelete: 'cascade' }),
  repositoryFullName: text('repository_full_name').notNull(),
  repositoryUrl: text('repository_url').notNull(),
  ownerTeam: text('owner_team'),
  status: text('status', { enum: ['pending', 'running', 'imported', 'skipped', 'failed'] }).notNull().default('pending'),
  message: text('message'),
  systemName: text('system_name'),
  manifestsFound: integer('manifests_found').notNull().default(0),
  componentsAdded: integer('components_added').notNull().default(0),
  componentsUpdated: integer('components_updated').notNull().default(0),
  relationshipsCreated: integer('relationships_created').notNull().default(0),
  startedAt: timestamptz('started_at'),
  finishedAt: timestamptz('finished_at')
}, table => [index('import_job_items_job_id_idx').on(table.jobId, table.repositoryFullName)])
