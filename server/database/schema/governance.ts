import { sql } from 'drizzle-orm'
import { index, pgTable, primaryKey, text, uniqueIndex, unique, uuid } from 'drizzle-orm/pg-core'
import { technologies } from './catalog'
import { timestamptz } from './columns'
import { teams } from './identity'

/** The organization's TIME classification of a technology (ADR-0008). */
export const technologyPolicies = pgTable('technology_policies', {
  id: uuid('id').primaryKey().defaultRandom(),
  technologyId: uuid('technology_id').notNull().references(() => technologies.id, { onDelete: 'cascade' }),
  time: text('time').notNull(),
  rationale: text('rationale'),
  migrationTarget: text('migration_target'),
  status: text('status', { enum: ['draft', 'active', 'archived'] }).notNull(),
  effectiveDate: timestamptz('effective_date'),
  expiryDate: timestamptz('expiry_date'),
  // Not a foreign key: may belong to a deleted user or to a migration.
  createdBy: text('created_by').notNull(),
  createdByName: text('created_by_name'),
  createdAt: timestamptz('created_at').notNull().defaultNow(),
  updatedAt: timestamptz('updated_at').notNull().defaultNow()
}, table => [
  index('technology_policies_technology_id_idx').on(table.technologyId),
  uniqueIndex('technology_policies_one_active').on(table.technologyId).where(sql`status = 'active'`),
  uniqueIndex('technology_policies_one_draft').on(table.technologyId).where(sql`status = 'draft'`)
])

export const policyExceptions = pgTable('policy_exceptions', {
  id: uuid('id').primaryKey().defaultRandom(),
  policyId: uuid('policy_id').notNull().references(() => technologyPolicies.id, { onDelete: 'cascade' }),
  time: text('time').notNull(),
  reason: text('reason').notNull(),
  approver: text('approver').notNull(),
  scope: text('scope', { enum: ['team', 'system'] }).notNull(),
  scopeName: text('scope_name').notNull(),
  environment: text('environment'),
  effectiveDate: timestamptz('effective_date'),
  expiresAt: timestamptz('expires_at').notNull(),
  createdAt: timestamptz('created_at').notNull().defaultNow(),
  revokedAt: timestamptz('revoked_at'),
  revokedBy: text('revoked_by')
}, table => [
  index('policy_exceptions_policy_id_idx').on(table.policyId, table.scope, table.scopeName)
])

/** Technologies whose old team approvals disagreed when policies replaced them. */
export const policyReviewQueue = pgTable('policy_review_queue', {
  id: text('id').primaryKey(),
  technologyName: text('technology_name').notNull(),
  technologyId: uuid('technology_id').references(() => technologies.id, { onDelete: 'set null' }),
  conflictingValues: text('conflicting_values').array().notNull(),
  reviewedAt: timestamptz('reviewed_at'),
  createdAt: timestamptz('created_at').notNull().defaultNow()
})

export const versionConstraints = pgTable('version_constraints', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull().unique(),
  description: text('description'),
  severity: text('severity').notNull(),
  scope: text('scope').notNull(),
  subjectTeam: text('subject_team'),
  versionRange: text('version_range'),
  status: text('status').notNull(),
  createdBy: text('created_by'),
  createdAt: timestamptz('created_at').defaultNow(),
  updatedAt: timestamptz('updated_at').defaultNow(),
  statusChangedAt: timestamptz('status_changed_at'),
  statusChangeReason: text('status_change_reason')
})

/** (Team)-[:SUBJECT_TO]->(VersionConstraint) */
export const versionConstraintTeams = pgTable('version_constraint_teams', {
  constraintId: uuid('constraint_id').notNull().references(() => versionConstraints.id, { onDelete: 'cascade' }),
  teamId: uuid('team_id').notNull().references(() => teams.id, { onDelete: 'cascade' })
}, table => [
  primaryKey({ columns: [table.constraintId, table.teamId] }),
  index('version_constraint_teams_team_id_idx').on(table.teamId)
])

/** (VersionConstraint)-[:GOVERNS]->(Technology) */
export const versionConstraintTechnologies = pgTable('version_constraint_technologies', {
  constraintId: uuid('constraint_id').notNull().references(() => versionConstraints.id, { onDelete: 'cascade' }),
  technologyId: uuid('technology_id').notNull().references(() => technologies.id, { onDelete: 'cascade' })
}, table => [
  primaryKey({ columns: [table.constraintId, table.technologyId] }),
  index('version_constraint_technologies_technology_id_idx').on(table.technologyId)
])

/**
 * When each violation was first and last seen. Names are copied, not referenced,
 * so the history outlives the things it describes.
 */
export const violations = pgTable('violations', {
  id: uuid('id').primaryKey().defaultRandom(),
  type: text('type', { enum: ['license', 'compliance', 'version-constraint'] }).notNull(),
  /** The identifying names joined with '|', see violationKey(). */
  naturalKey: text('natural_key').notNull(),
  systemName: text('system_name'),
  componentPurl: text('component_purl'),
  licenseId: text('license_id'),
  constraintName: text('constraint_name'),
  teamName: text('team_name'),
  technologyName: text('technology_name'),
  status: text('status', { enum: ['open', 'resolved'] }).notNull().default('open'),
  firstDetectedAt: timestamptz('first_detected_at').notNull().defaultNow(),
  lastSeenAt: timestamptz('last_seen_at').notNull().defaultNow(),
  resolvedAt: timestamptz('resolved_at')
}, table => [
  unique('violations_type_natural_key_unique').on(table.type, table.naturalKey),
  index('violations_status_idx').on(table.type, table.status, table.lastSeenAt)
])

export const waivers = pgTable('waivers', {
  id: uuid('id').primaryKey().defaultRandom(),
  violationId: uuid('violation_id').notNull().references(() => violations.id, { onDelete: 'cascade' }),
  reason: text('reason').notNull(),
  createdBy: text('created_by').notNull(),
  createdAt: timestamptz('created_at').notNull().defaultNow(),
  expiresAt: timestamptz('expires_at').notNull(),
  revokedAt: timestamptz('revoked_at'),
  revokedBy: text('revoked_by')
}, table => [index('waivers_violation_id_idx').on(table.violationId)])

/**
 * The team approvals that policies replaced (ADR-0008), kept for reference.
 * Filled once by schema/scripts/neo4j-to-postgres.ts. The application doesn't use it.
 */
export const approvalsHistory = pgTable('approvals_history', {
  id: uuid('id').primaryKey().defaultRandom(),
  teamName: text('team_name').notNull(),
  technologyName: text('technology_name').notNull(),
  time: text('time'),
  environment: text('environment'),
  notes: text('notes'),
  migrationTarget: text('migration_target'),
  approvedBy: text('approved_by'),
  approvedAt: timestamptz('approved_at'),
  deprecatedAt: timestamptz('deprecated_at'),
  eolDate: timestamptz('eol_date'),
  /** When ADR-0008's migration turned the approval into a policy. */
  migratedAt: timestamptz('migrated_at')
})
