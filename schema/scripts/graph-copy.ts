/**
 * The rules for copying the Neo4j graph into Postgres (ADR-0009).
 *
 * Works on a graph held in memory. neo4j-to-postgres.ts is the command that
 * reads it. Anything these rules don't cover is reported as a problem, so
 * nothing is lost without someone deciding so.
 */
import { randomUUID } from 'node:crypto'
import { getTableColumns, getTableName, type Column } from 'drizzle-orm'
import { getTableConfig, type PgTable } from 'drizzle-orm/pg-core'
import * as t from '../../server/database/schema'
import type { Db } from '../../server/utils/db'

type Properties = Record<string, unknown>
type Row = Record<string, unknown>

export interface GraphNode { id: string; label: string; properties: Properties }
export interface GraphLink { type: string; from: string; to: string; properties: Properties }
export interface Graph { nodes: GraphNode[]; links: GraphLink[] }

export interface CopyOptions {
  /** The steward to keep, by technology name, where the graph has several. */
  stewards?: Record<string, string>
  /** Properties to leave behind, as 'Label.property' or 'LINK_TYPE.property'. */
  ignore?: string[]
}

export interface CopyPlan {
  tables: Array<{ table: PgTable; rows: Row[] }>
  /** Reasons not to copy. Empty when it is safe to go ahead. */
  problems: string[]
  /** What was left out or filled in on purpose. */
  notes: string[]
}

/** A link that becomes a foreign key on the node's own row. */
interface Reference { column: string; type: string; direction: 'in' | 'out'; label: string | string[]; required?: boolean }

interface NodeRule {
  label: string
  table: PgTable
  references?: Reference[]
  /** Fixed values for every row. */
  values?: Row
  /** Properties that are stored elsewhere. */
  ignore?: string[]
  /** Leave out nodes without their required link, instead of reporting them. */
  skipUnlinked?: boolean
}

/** A link that becomes a row of its own. */
interface LinkRule {
  type: string
  from: string
  to: string
  table: PgTable
  row: (from: GraphNode, to: GraphNode, key: (node: GraphNode) => string) => Row
}

const VIOLATIONS = ['LicenseViolation', 'ComplianceViolation', 'VersionConstraintViolation']

/** In insertion order: a row must come after the rows it refers to. */
const NODE_RULES: NodeRule[] = [
  { label: 'Team', table: t.teams },
  { label: 'User', table: t.users },
  {
    label: 'ApiToken',
    table: t.apiTokens,
    references: [{ column: 'userId', type: 'HAS_API_TOKEN', direction: 'in', label: 'User', required: true }],
    ignore: ['createdBy']
  },
  { label: 'System', table: t.systems, references: [{ column: 'ownerTeamId', type: 'OWNS', direction: 'in', label: 'Team' }] },
  { label: 'Technology', table: t.technologies, references: [{ column: 'stewardTeamId', type: 'STEWARDED_BY', direction: 'in', label: 'Team' }] },
  { label: 'Component', table: t.components, references: [{ column: 'technologyId', type: 'IS_VERSION_OF', direction: 'out', label: 'Technology' }] },
  { label: 'License', table: t.licenses },
  { label: 'Repository', table: t.repositories },
  { label: 'AuditLog', table: t.auditLogs },
  { label: 'TechnologyPolicy', table: t.technologyPolicies, references: [{ column: 'technologyId', type: 'GOVERNS', direction: 'out', label: 'Technology', required: true }] },
  { label: 'PolicyException', table: t.policyExceptions, references: [{ column: 'policyId', type: 'OVERRIDES', direction: 'out', label: 'TechnologyPolicy', required: true }] },
  { label: 'PolicyReviewQueue', table: t.policyReviewQueue, references: [{ column: 'technologyId', type: 'REFERENCES', direction: 'out', label: 'Technology' }] },
  { label: 'VersionConstraint', table: t.versionConstraints },
  { label: 'LicenseViolation', table: t.violations, values: { type: 'license' } },
  { label: 'ComplianceViolation', table: t.violations, values: { type: 'compliance' } },
  { label: 'VersionConstraintViolation', table: t.violations, values: { type: 'version-constraint' } },
  {
    label: 'Waiver',
    table: t.waivers,
    references: [{ column: 'violationId', type: 'WAIVES', direction: 'out', label: VIOLATIONS, required: true }],
    // Already without effect in Neo4j.
    skipUnlinked: true
  },
  {
    label: 'HealthSnapshot',
    table: t.healthSnapshots,
    references: [{ column: 'componentId', type: 'HAS_HEALTH_SNAPSHOT', direction: 'in', label: 'Component', required: true }],
    ignore: ['componentPurl', 'componentName'],
    skipUnlinked: true
  },
  { label: 'Advisory', table: t.advisories },
  { label: 'HealthRefreshJob', table: t.healthRefreshJobs },
  { label: 'HealthRefreshJobItem', table: t.healthRefreshJobItems, references: [{ column: 'jobId', type: 'HAS_ITEM', direction: 'in', label: 'HealthRefreshJob', required: true }] },
  { label: 'ImportJob', table: t.importJobs },
  { label: 'ImportJobItem', table: t.importJobItems, references: [{ column: 'jobId', type: 'HAS_ITEM', direction: 'in', label: 'ImportJob', required: true }] }
]

const LINK_RULES: LinkRule[] = [
  { type: 'MEMBER_OF', from: 'User', to: 'Team', table: t.teamMembers, row: (user, team, key) => ({ userId: key(user), teamId: key(team) }) },
  { type: 'CAN_MANAGE', from: 'User', to: 'Team', table: t.teamManagers, row: (user, team, key) => ({ userId: key(user), teamId: key(team) }) },
  { type: 'USES', from: 'System', to: 'Component', table: t.systemComponents, row: (system, component, key) => ({ systemId: key(system), componentId: key(component) }) },
  { type: 'USES', from: 'Team', to: 'Technology', table: t.teamTechnologyUsage, row: (team, technology, key) => ({ teamId: key(team), technologyId: key(technology) }) },
  { type: 'DEPENDS_ON', from: 'Component', to: 'Component', table: t.componentDependencies, row: (component, other, key) => ({ componentId: key(component), dependsOnId: key(other) }) },
  { type: 'HAS_LICENSE', from: 'Component', to: 'License', table: t.componentLicenses, row: (component, license, key) => ({ componentId: key(component), licenseId: key(license) }) },
  { type: 'HAS_HASH', from: 'Component', to: 'Hash', table: t.componentHashes, row: (component, hash, key) => ({ componentId: key(component), ...hash.properties }) },
  { type: 'HAS_EXTERNAL_REF', from: 'Component', to: 'ExternalReference', table: t.componentExternalReferences, row: (component, reference, key) => ({ componentId: key(component), ...reference.properties }) },
  { type: 'HAS_ADVISORY', from: 'Component', to: 'Advisory', table: t.componentAdvisories, row: (component, advisory, key) => ({ componentId: key(component), advisoryId: key(advisory) }) },
  { type: 'HAS_SOURCE_IN', from: 'System', to: 'Repository', table: t.systemRepositories, row: (system, repository, key) => ({ systemId: key(system), repositoryId: key(repository) }) },
  { type: 'SUBJECT_TO', from: 'Team', to: 'VersionConstraint', table: t.versionConstraintTeams, row: (team, constraint, key) => ({ teamId: key(team), constraintId: key(constraint) }) },
  { type: 'GOVERNS', from: 'VersionConstraint', to: 'Technology', table: t.versionConstraintTechnologies, row: (constraint, technology, key) => ({ constraintId: key(constraint), technologyId: key(technology) }) },
  { type: 'APPROVES', from: 'Team', to: 'Technology', table: t.approvalsHistory, row: (team, technology) => ({ teamName: team.properties.name, technologyName: technology.properties.name }) }
]

const IGNORED_LABELS: Record<string, string> = {
  Migration: 'Neo4j migration history',
  Organization: 'there is only one, and nothing refers to it any more'
}
/** Copied as part of the component they belong to. */
const EMBEDDED_LABELS = ['Hash', 'ExternalReference']

const IGNORED_LINKS: Record<string, string> = {
  AUDITS: 'audit entries store what they describe (links to a related team are kept)',
  PERFORMED_BY: 'audit entries store the user id',
  REQUESTED: 'import jobs store the user id',
  SETS: 'there is only one organization',
  MAINTAINS: 'never read',
  DIRECT_DEP: 'never read'
}

/** Every table the copy fills, which must be empty beforehand. */
export const COPIED_TABLES: PgTable[] = [...new Set([...NODE_RULES, ...LINK_RULES].map(rule => rule.table))]

export function planCopy(graph: Graph, options: CopyOptions = {}): CopyPlan {
  const problems = new Tally()
  const notes = new Tally()
  const rows = new Map<PgTable, Row[]>(COPIED_TABLES.map(table => [table, []]))
  const nodes = new Map(graph.nodes.map(node => [node.id, node]))
  const labelOf = (id: string) => nodes.get(id)?.label ?? '(unknown)'

  const keys = new Map<string, string>()
  const key = (node: GraphNode): string => {
    if (!keys.has(node.id)) keys.set(node.id, typeof node.properties.id === 'string' ? node.properties.id : randomUUID())
    return keys.get(node.id)!
  }

  reportUnknown(graph, labelOf, problems, notes)

  const linksByNode = { in: groupBy(graph.links, link => link.to), out: groupBy(graph.links, link => link.from) }
  const nodesByLabel = groupBy(graph.nodes, node => node.label)
  const context = { problems, notes, ignore: new Set(options.ignore) }

  for (const rule of NODE_RULES) {
    for (const node of nodesByLabel.get(rule.label) ?? []) {
      const row: Row = { ...rule.values }
      if ('id' in getTableColumns(rule.table)) row.id = key(node)
      let skip = false
      for (const reference of rule.references ?? []) {
        const { column, type, direction, label, required } = reference
        let targets = (linksByNode[direction].get(node.id) ?? [])
          .filter(link => link.type === type)
          .map(link => nodes.get(direction === 'in' ? link.from : link.to)!)
          .filter(target => target && [label].flat().includes(target.label))
        targets = [...new Set(targets)]
        if (rule.label === 'Technology' && column === 'stewardTeamId') targets = chooseSteward(node, targets, options)

        if (targets.length > 1) {
          problems.add(`${describe(node)} has several ${type} links: ${targets.map(describe).sort().join(', ')}`)
        } else if (targets.length === 0 && required) {
          if (rule.skipUnlinked) notes.add(`${rule.label}: left out, not linked to anything`)
          else problems.add(`${rule.label}: no ${type} link, which it needs`)
          skip = true
        }
        row[column] = targets[0] ? key(targets[0]) : null
      }
      if (rule.label === 'AuditLog') row.relatedTeamId = relatedTeam(node)
      if (!skip) rows.get(rule.table)!.push(convert(rule.table, row, node.properties, rule.label, rule.ignore ?? [], context))
    }
  }

  function relatedTeam(entry: GraphNode): string | null {
    if (entry.properties.entityType === 'Team') return null
    const link = (linksByNode.out.get(entry.id) ?? []).find(({ type, to }) => type === 'AUDITS' && labelOf(to) === 'Team')
    return link ? key(nodes.get(link.to)!) : null
  }

  for (const rule of LINK_RULES) {
    const primaryKey = getTableConfig(rule.table).primaryKeys[0]?.columns.map(column => column.name)
    const seen = new Set<string>()
    for (const link of graph.links) {
      if (link.type !== rule.type || labelOf(link.from) !== rule.from || labelOf(link.to) !== rule.to) continue
      const row = convert(rule.table, {}, {
        ...link.properties, ...rule.row(nodes.get(link.from)!, nodes.get(link.to)!, key)
      }, rule.type, [], context)
      if (primaryKey) {
        const columns = getTableColumns(rule.table)
        const id = JSON.stringify(Object.keys(columns).filter(name => primaryKey.includes(columns[name]!.name)).map(name => row[name]))
        if (seen.has(id)) {
          notes.add(`${rule.from} ${rule.type} ${rule.to}: duplicate link merged`)
          continue
        }
        seen.add(id)
      }
      rows.get(rule.table)!.push(row)
    }
  }

  const claimed = new Set(rows.get(t.components)!.map(row => row.technologyId))
  for (const technology of rows.get(t.technologies)!) {
    if (!claimed.has(technology.id)) problems.add(`Technology '${technology.name}' has no component (ADR-0004)`)
  }
  for (const [technology, team] of Object.entries(options.stewards ?? {})) {
    const known = (nodesByLabel.get('Technology') ?? []).some(node => node.properties.name === technology)
    if (!known) problems.add(`--steward names a technology that doesn't exist: '${technology}=${team}'`)
  }

  return { tables: [...rows].map(([table, tableRows]) => ({ table, rows: tableRows })), problems: problems.lines(), notes: notes.lines() }
}

/** Insert everything in one transaction, or nothing. Call it only with a plan without problems. */
export async function writeCopy(db: Db, plan: CopyPlan, { dryRun = false } = {}): Promise<void> {
  if (plan.problems.length > 0) throw new Error('The copy has unresolved problems')
  const rollback = new Error('dry run')
  await db.transaction(async (tx) => {
    for (const { table } of plan.tables) {
      if (await tx.$count(table) > 0) throw new Error(`Table ${getTableName(table)} is not empty. Copy only into a new database.`)
    }
    for (const { table, rows } of plan.tables) {
      // Postgres accepts at most 65,535 parameters in a statement.
      const size = Math.floor(60_000 / Object.keys(getTableColumns(table)).length)
      for (let i = 0; i < rows.length; i += size) await tx.insert(table).values(rows.slice(i, i + size))
    }
    for (const { table, rows } of plan.tables) {
      const stored = await tx.$count(table)
      if (stored !== rows.length) throw new Error(`Table ${getTableName(table)} has ${stored} rows, expected ${rows.length}`)
    }
    // Run the deferred checks now, so that a dry run reports them too.
    await tx.execute('set constraints all immediate')
    if (dryRun) throw rollback
  }).catch((error: unknown) => {
    if (error !== rollback) throw error
  })
}

function reportUnknown(graph: Graph, labelOf: (id: string) => string, problems: Tally, notes: Tally): void {
  const known = new Set([...NODE_RULES.map(rule => rule.label), ...EMBEDDED_LABELS])
  for (const { label } of graph.nodes) {
    if (known.has(label)) continue
    if (Object.hasOwn(IGNORED_LABELS, label)) notes.add(`${label}: left out, ${IGNORED_LABELS[label]}`)
    else problems.add(`${label}: no rule for nodes with this label`)
  }

  const pattern = (from: string, type: string, to: string) => `${from} ${type} ${to}`
  const patterns = new Set([
    ...LINK_RULES.map(rule => pattern(rule.from, rule.type, rule.to)),
    ...NODE_RULES.flatMap(rule => (rule.references ?? []).flatMap(({ type, direction, label }) =>
      [label].flat().map(other => direction === 'in' ? pattern(other, type, rule.label) : pattern(rule.label, type, other))))
  ])
  for (const link of graph.links) {
    const found = pattern(labelOf(link.from), link.type, labelOf(link.to))
    if (patterns.has(found)) continue
    if (Object.hasOwn(IGNORED_LINKS, link.type)) notes.add(`${link.type} links: left out, ${IGNORED_LINKS[link.type]}`)
    else problems.add(`${found}: no rule for this link`)
  }
}

function chooseSteward(technology: GraphNode, teams: GraphNode[], options: CopyOptions): GraphNode[] {
  const chosen = options.stewards?.[technology.properties.name as string]
  if (!chosen) return teams
  const match = teams.filter(team => team.properties.name === chosen)
  // An unusable choice leaves the several stewards to be reported.
  return match.length > 0 ? match : teams
}

interface Context { problems: Tally; notes: Tally; ignore: Set<string> }

/** Turn graph properties into a row, checking each against the table's columns. */
function convert(table: PgTable, row: Row, properties: Properties, source: string, ignore: string[], { problems, notes, ignore: ignoredByUser }: Context): Row {
  const columns: Record<string, Column> = getTableColumns(table)
  for (const [name, value] of Object.entries(properties)) {
    if (name in row || ignore.includes(name) || value === null) continue
    if (ignoredByUser.has(`${source}.${name}`)) {
      notes.add(`${source}.${name}: left out, as asked`)
    } else if (!columns[name]) {
      problems.add(`${source}.${name}: no column for this property`)
    } else {
      try {
        row[name] = convertValue(columns[name], value)
      } catch {
        problems.add(`${source}.${name}: value can't be stored as ${columns[name].getSQLType()}`)
      }
    }
  }
  for (const [name, column] of Object.entries(columns)) {
    if (row[name] !== undefined && row[name] !== null) continue
    if (name === 'id' && column.hasDefault) continue
    if (!column.notNull) {
      // Explicitly empty. The default would claim that old rows were created now.
      row[name] = null
    } else if (column.hasDefault) {
      Reflect.deleteProperty(row, name)
      notes.add(`${source}.${name}: missing, so the default is used`)
    } else if (!(name in properties) || properties[name] === null) {
      problems.add(`${source}.${name}: missing, but required`)
    }
  }
  return row
}

function convertValue(column: Column, value: unknown): unknown {
  switch (column.dataType) {
    case 'date': {
      const date = new Date(String(value))
      if (Number.isNaN(date.getTime())) throw new Error('not a date')
      return date
    }
    case 'json': return typeof value === 'string' ? JSON.parse(value) : value
    case 'number': {
      const number = Number(value)
      if (!Number.isFinite(number) || (column.getSQLType() === 'integer' && !Number.isInteger(number))) throw new Error('not a number')
      return number
    }
    case 'boolean':
      if (typeof value !== 'boolean') throw new Error('not a boolean')
      return value
    case 'array':
      if (!Array.isArray(value)) throw new Error('not a list')
      return value
    default: return String(value)
  }
}

function describe(node: GraphNode): string {
  return `${node.label} '${node.properties.name ?? node.properties.purl ?? node.properties.id ?? node.id}'`
}

function groupBy<T>(items: T[], by: (item: T) => string): Map<string, T[]> {
  return Map.groupBy(items, by)
}

/** Messages with how often each occurred, in order of first appearance. */
class Tally {
  private readonly counts = new Map<string, number>()

  add(message: string): void {
    this.counts.set(message, (this.counts.get(message) ?? 0) + 1)
  }

  lines(): string[] {
    return [...this.counts].map(([message, count]) => (count > 1 ? `${message} (${count})` : message))
  }
}
