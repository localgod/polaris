import { date, index, pgTable, text, uuid } from 'drizzle-orm/pg-core'
import { teams } from './identity'

export const systems = pgTable('systems', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull().unique(),
  domain: text('domain'),
  businessCriticality: text('business_criticality'),
  environment: text('environment'),
  description: text('description'),
  /** (Team)-[:OWNS]->(System) */
  ownerTeamId: uuid('owner_team_id').references(() => teams.id, { onDelete: 'set null' })
}, table => [
  index('systems_owner_team_id_idx').on(table.ownerTeamId)
])

export const technologies = pgTable('technologies', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull().unique(),
  type: text('type'),
  domain: text('domain'),
  vendor: text('vendor'),
  lastReviewed: date('last_reviewed', { mode: 'string' }),
  /** (Team)-[:STEWARDED_BY]->(Technology). At most one steward, see ADR-0009. */
  stewardTeamId: uuid('steward_team_id').references(() => teams.id, { onDelete: 'set null' })
}, table => [
  index('technologies_steward_team_id_idx').on(table.stewardTeamId)
])
