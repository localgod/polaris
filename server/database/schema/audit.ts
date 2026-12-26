import { sql } from 'drizzle-orm'
import { index, jsonb, pgTable, text, uuid } from 'drizzle-orm/pg-core'
import { timestamptz } from './columns'
import { teams } from './identity'

export const auditLogs = pgTable('audit_logs', {
  id: uuid('id').primaryKey().defaultRandom(),
  timestamp: timestamptz('timestamp').notNull().defaultNow(),
  operation: text('operation').notNull(),
  // The audited entity. Not a foreign key: entries outlive what they describe.
  entityType: text('entity_type').notNull(),
  entityId: text('entity_id').notNull(),
  entityLabel: text('entity_label'),
  /** The team involved when the audited entity is something else, e.g. a user joining a team. */
  relatedTeamId: uuid('related_team_id').references(() => teams.id, { onDelete: 'set null' }),
  previousStatus: text('previous_status'),
  newStatus: text('new_status'),
  changedFields: text('changed_fields').array().notNull().default(sql`'{}'::text[]`),
  changes: jsonb('changes').$type<Record<string, { before: unknown; after: unknown }>>(),
  reason: text('reason'),
  source: text('source').notNull(),
  // Not foreign keys: may be 'anonymous' or belong to a deleted user.
  userId: text('user_id'),
  realUserId: text('real_user_id'),
  correlationId: text('correlation_id'),
  requestId: text('request_id'),
  metadata: jsonb('metadata').$type<Record<string, unknown>>()
}, table => [
  index('audit_logs_entity_idx').on(table.entityType, table.entityId, table.timestamp),
  index('audit_logs_timestamp_idx').on(table.timestamp),
  index('audit_logs_related_team_id_idx').on(table.relatedTeamId)
])
