import { sql } from 'drizzle-orm'
import { boolean, check, index, pgTable, primaryKey, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core'

const timestamptz = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' })

export const users = pgTable('users', {
  // Issued by the auth provider (or `invite-…` / `technical_…`), not generated here.
  // Claiming an invite replaces a placeholder id with the real one, so every
  // foreign key to this column must use ON UPDATE CASCADE.
  id: text('id').primaryKey(),
  // Not unique: sign-in stores '' when the provider returns no email.
  email: text('email').notNull(),
  name: text('name'),
  provider: text('provider').notNull(),
  role: text('role', { enum: ['user', 'superuser'] }).notNull().default('user'),
  orgAdmin: boolean('org_admin').notNull().default(false),
  avatarUrl: text('avatar_url'),
  githubUsername: text('github_username'),
  status: text('status', { enum: ['active', 'pending'] }).notNull().default('active'),
  inviteToken: text('invite_token'),
  inviteExpiresAt: timestamptz('invite_expires_at'),
  // Nullable because some existing Neo4j records have no creation time.
  createdAt: timestamptz('created_at').defaultNow(),
  lastLogin: timestamptz('last_login')
}, table => [
  uniqueIndex('users_invite_token_unique').on(table.inviteToken),
  index('users_email_idx').on(table.email),
  index('users_github_username_idx').on(table.githubUsername),
  check('users_role_check', sql`${table.role} in ('user', 'superuser')`),
  check('users_status_check', sql`${table.status} in ('active', 'pending')`)
])

export const teams = pgTable('teams', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull().unique(),
  email: text('email'),
  responsibilityArea: text('responsibility_area'),
  // Nullable because some existing Neo4j records have no creation time.
  createdAt: timestamptz('created_at').defaultNow()
})

/** (User)-[:MEMBER_OF]->(Team) */
export const teamMembers = pgTable('team_members', {
  userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade', onUpdate: 'cascade' }),
  teamId: uuid('team_id').notNull().references(() => teams.id, { onDelete: 'cascade' })
}, table => [
  primaryKey({ columns: [table.userId, table.teamId] }),
  index('team_members_team_id_idx').on(table.teamId)
])

/** (User)-[:CAN_MANAGE]->(Team). Independent of membership: either can exist without the other. */
export const teamManagers = pgTable('team_managers', {
  userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade', onUpdate: 'cascade' }),
  teamId: uuid('team_id').notNull().references(() => teams.id, { onDelete: 'cascade' })
}, table => [
  primaryKey({ columns: [table.userId, table.teamId] }),
  index('team_managers_team_id_idx').on(table.teamId)
])

export const apiTokens = pgTable('api_tokens', {
  id: text('id').primaryKey(),
  userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade', onUpdate: 'cascade' }),
  // SHA-256 of the token. The token itself is never stored.
  tokenHash: text('token_hash').notNull().unique(),
  description: text('description'),
  type: text('type', { enum: ['user', 'ci-cd', 'service-account'] }).notNull().default('user'),
  revoked: boolean('revoked').notNull().default(false),
  createdAt: timestamptz('created_at').notNull().defaultNow(),
  expiresAt: timestamptz('expires_at')
}, table => [
  index('api_tokens_user_id_idx').on(table.userId),
  check('api_tokens_type_check', sql`${table.type} in ('user', 'ci-cd', 'service-account')`)
])
