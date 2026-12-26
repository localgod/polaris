import { boolean, index, integer, pgTable, primaryKey, text, uuid } from 'drizzle-orm/pg-core'
import { systems, technologies } from './catalog'
import { timestamptz } from './columns'
import { teams } from './identity'

export const components = pgTable('components', {
  id: uuid('id').primaryKey().defaultRandom(),
  /** Package URL. SBOM import stores name@version here when a component has none. */
  purl: text('purl').unique(),
  name: text('name').notNull(),
  version: text('version').notNull(),
  packageManager: text('package_manager'),
  group: text('group'),
  type: text('type'),
  cpe: text('cpe'),
  /** From the latest SBOM. Unique only within one SBOM, so never look a component up by it. */
  bomRef: text('bom_ref'),
  copyright: text('copyright'),
  supplier: text('supplier'),
  author: text('author'),
  publisher: text('publisher'),
  homepage: text('homepage'),
  description: text('description'),
  /** (Component)-[:IS_VERSION_OF]->(Technology) */
  technologyId: uuid('technology_id').references(() => technologies.id, { onDelete: 'set null' }),
  linkDismissedAt: timestamptz('link_dismissed_at'),
  createdAt: timestamptz('created_at').defaultNow(),
  updatedAt: timestamptz('updated_at')
}, table => [
  index('components_name_idx').on(table.name, table.group, table.packageManager),
  index('components_technology_id_idx').on(table.technologyId)
])

/** (System)-[:USES]->(Component) */
export const systemComponents = pgTable('system_components', {
  systemId: uuid('system_id').notNull().references(() => systems.id, { onDelete: 'cascade' }),
  // Restrict: orphan cleanup must never delete a component an import has just linked.
  componentId: uuid('component_id').notNull().references(() => components.id, { onDelete: 'restrict' }),
  scope: text('scope'),
  isDirect: boolean('is_direct').notNull().default(false),
  addedAt: timestamptz('added_at').defaultNow(),
  lastSeenAt: timestamptz('last_seen_at')
}, table => [
  primaryKey({ columns: [table.systemId, table.componentId] }),
  index('system_components_component_id_idx').on(table.componentId)
])

/** (Component)-[:DEPENDS_ON]->(Component) */
export const componentDependencies = pgTable('component_dependencies', {
  componentId: uuid('component_id').notNull().references(() => components.id, { onDelete: 'cascade' }),
  dependsOnId: uuid('depends_on_id').notNull().references(() => components.id, { onDelete: 'cascade' }),
  addedAt: timestamptz('added_at').defaultNow(),
  lastSeenAt: timestamptz('last_seen_at')
}, table => [
  primaryKey({ columns: [table.componentId, table.dependsOnId] }),
  index('component_dependencies_depends_on_id_idx').on(table.dependsOnId)
])

export const componentHashes = pgTable('component_hashes', {
  componentId: uuid('component_id').notNull().references(() => components.id, { onDelete: 'cascade' }),
  algorithm: text('algorithm').notNull(),
  value: text('value').notNull()
}, table => [primaryKey({ columns: [table.componentId, table.algorithm, table.value] })])

/** No unique key: a URL can be longer than an index entry allows. */
export const componentExternalReferences = pgTable('component_external_references', {
  id: uuid('id').primaryKey().defaultRandom(),
  componentId: uuid('component_id').notNull().references(() => components.id, { onDelete: 'cascade' }),
  type: text('type').notNull(),
  url: text('url').notNull()
}, table => [index('component_external_references_component_id_idx').on(table.componentId)])

export const licenses = pgTable('licenses', {
  /** The id or name found in the SBOM, not always an SPDX id. */
  id: text('id').primaryKey(),
  name: text('name'),
  spdxId: text('spdx_id'),
  url: text('url'),
  text: text('text'),
  expression: text('expression'),
  category: text('category'),
  osiApproved: boolean('osi_approved'),
  deprecated: boolean('deprecated'),
  allowed: boolean('allowed'),
  createdAt: timestamptz('created_at').defaultNow(),
  updatedAt: timestamptz('updated_at')
})

export const componentLicenses = pgTable('component_licenses', {
  componentId: uuid('component_id').notNull().references(() => components.id, { onDelete: 'cascade' }),
  licenseId: text('license_id').notNull().references(() => licenses.id, { onDelete: 'cascade' })
}, table => [
  primaryKey({ columns: [table.componentId, table.licenseId] }),
  index('component_licenses_license_id_idx').on(table.licenseId)
])

/** Source code repositories. */
export const repositories = pgTable('repositories', {
  id: uuid('id').primaryKey().defaultRandom(),
  url: text('url').notNull().unique(),
  name: text('name').notNull(),
  createdAt: timestamptz('created_at').defaultNow(),
  updatedAt: timestamptz('updated_at').defaultNow(),
  lastSbomScanAt: timestamptz('last_sbom_scan_at')
})

/** (System)-[:HAS_SOURCE_IN]->(Repository) */
export const systemRepositories = pgTable('system_repositories', {
  systemId: uuid('system_id').notNull().references(() => systems.id, { onDelete: 'cascade' }),
  repositoryId: uuid('repository_id').notNull().references(() => repositories.id, { onDelete: 'cascade' }),
  addedAt: timestamptz('added_at').defaultNow()
}, table => [
  primaryKey({ columns: [table.systemId, table.repositoryId] }),
  index('system_repositories_repository_id_idx').on(table.repositoryId)
])

/** (Team)-[:USES]->(Technology), derived from the systems a team owns on every import. */
export const teamTechnologyUsage = pgTable('team_technology_usage', {
  teamId: uuid('team_id').notNull().references(() => teams.id, { onDelete: 'cascade' }),
  technologyId: uuid('technology_id').notNull().references(() => technologies.id, { onDelete: 'cascade' }),
  systemCount: integer('system_count').notNull(),
  firstUsed: timestamptz('first_used').notNull().defaultNow(),
  lastVerified: timestamptz('last_verified').notNull().defaultNow()
}, table => [
  primaryKey({ columns: [table.teamId, table.technologyId] }),
  index('team_technology_usage_technology_id_idx').on(table.technologyId)
])
