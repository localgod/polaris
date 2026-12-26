import { boolean, doublePrecision, index, integer, pgTable, primaryKey, text, uuid } from 'drizzle-orm/pg-core'
import { timestamptz } from './columns'
import { components } from './components'

/**
 * What external sources last said about a component. Each source has its own
 * refreshed_at, because a source that fails leaves its old values in place.
 */
export const healthSnapshots = pgTable('health_snapshots', {
  componentId: uuid('component_id').primaryKey().references(() => components.id, { onDelete: 'cascade' }),
  createdAt: timestamptz('created_at').notNull().defaultNow(),

  eolStatus: text('eol_status'),
  eolDate: text('eol_date'),
  eolSource: text('eol_source'),
  eolRefreshedAt: timestamptz('eol_refreshed_at'),

  maintenanceStatus: text('maintenance_status'),
  maintenanceConfidence: text('maintenance_confidence'),
  updateType: text('update_type'),
  ageInDays: integer('age_in_days'),
  isDeprecated: boolean('is_deprecated'),
  advisoryCount: integer('advisory_count'),
  maintenanceSource: text('maintenance_source'),
  maintenanceRefreshedAt: timestamptz('maintenance_refreshed_at'),

  vulnerabilityTotal: integer('vulnerability_total'),
  vulnerabilityCritical: integer('vulnerability_critical'),
  vulnerabilityHigh: integer('vulnerability_high'),
  vulnerabilityMedium: integer('vulnerability_medium'),
  vulnerabilityLow: integer('vulnerability_low'),
  vulnerabilitySource: text('vulnerability_source'),
  vulnerabilityRefreshedAt: timestamptz('vulnerability_refreshed_at'),

  securityScore: doublePrecision('security_score'),
  securityScoreSource: text('security_score_source'),
  securityScoreRefreshedAt: timestamptz('security_score_refreshed_at')
}, table => [index('health_snapshots_eol_status_idx').on(table.eolStatus)])

export const advisories = pgTable('advisories', {
  /** The source's own id, e.g. GHSA-xxxx. */
  id: text('id').primaryKey(),
  aliases: text('aliases').array().notNull(),
  summary: text('summary'),
  cvssVector: text('cvss_vector'),
  cvssScore: doublePrecision('cvss_score'),
  advisoryUrl: text('advisory_url').notNull(),
  publishedAt: timestamptz('published_at'),
  modifiedAt: timestamptz('modified_at'),
  source: text('source').notNull()
})

/** (Component)-[:HAS_ADVISORY]->(Advisory) */
export const componentAdvisories = pgTable('component_advisories', {
  componentId: uuid('component_id').notNull().references(() => components.id, { onDelete: 'cascade' }),
  advisoryId: text('advisory_id').notNull().references(() => advisories.id, { onDelete: 'cascade' }),
  observedAt: timestamptz('observed_at').notNull().defaultNow()
}, table => [
  primaryKey({ columns: [table.componentId, table.advisoryId] }),
  index('component_advisories_advisory_id_idx').on(table.advisoryId)
])
