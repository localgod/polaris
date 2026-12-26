import { and, eq, exists, isNotNull, isNull, not, or, sql, type SQL } from 'drizzle-orm'
import {
  componentDependencies, componentExternalReferences, componentHashes, componentLicenses, components,
  licenses, systemComponents, systems, technologies
} from '../database/schema'
import {
  buildDependencyTree, compareGroupedVersions, dedupeLicenses, formatVersionRange, stripPurlVersion,
  type DependencyPath, type DependencyPathNode
} from '../utils/component-views'
import type {
  Component, ComponentDetail, ComponentType, DependencyNode, DependencyScope, ExternalReference, GroupedComponent,
  GroupedComponentVersion, Hash, License
} from '~~/types/api'
import type { ComponentIdentity } from '~~/utils/component-identity'
import { anyId, containsText, orderByFrom, BaseRepository } from './base.repository'

export interface ComponentFilters {
  search?: string
  packageManager?: string
  type?: string
  technology?: string
  license?: string
  hasLicense?: boolean
  /** When true, restrict to components with at least one disallowed license */
  licenseViolation?: boolean
  system?: string
  /** Filter to components used by a system owned by this team */
  team?: string
  /** When true, restrict to direct dependencies. With system, applies to that system; otherwise across all systems. */
  directOnly?: boolean
  /** When false, exclude dependencies whose matching USES edge is dev-scoped */
  includeDev?: boolean
  /** Filter by dependency scope on the USES edge (e.g. 'runtime', 'dev', 'optional') */
  depScope?: string
  componentPurls?: string[]
  limit?: number
  offset?: number
  sortBy?: string
  sortOrder?: 'asc' | 'desc'
}

export interface ComponentDependencyFilters {
  system?: string
  scopes?: DependencyScope[]
  maxDepth: number
  limit: number
}

export interface ComponentDependencyTree {
  dependencies: DependencyNode[]
  totalCount: number
  hasCircularDependencies: boolean
  truncated: boolean
  maxDepth: number
  systemExists: boolean
}

export interface LinkSuggestion {
  purl: string
  name: string
  group: string | null
  packageManager: string | null
  description: string | null
  purlName: string
  suggestedTechnologies: string[]
  hasExactMatch: boolean
}

export interface DismissedComponent {
  name: string
  group: string | null
  packageManager: string | null
  description: string | null
  purl: string | null
  dismissedAt: string
}

export interface ComponentIdentityKey {
  name: string
  group?: string | null
  packageManager?: string | null
}

export interface ComponentEOLCandidate {
  name: string
  version: string
  packageManager: string | null
  purl: string | null
  group: string | null
  technologyName: string | null
  systems: Array<{ name: string }>
}

export interface VersionSprawlVersionBreakdownRaw {
  version: string
  systemCount: number
  systems: string[]
}

export interface VersionSprawlRaw {
  technologyName: string
  versions: string[]
  versionCount: number
  versionBreakdown: VersionSprawlVersionBreakdownRaw[]
  affectedSystemCount: number
}


type ComponentRow = typeof components.$inferSelect

interface ListedComponent {
  row: ComponentRow
  technologyName: string | null
  systemCount: number
  scope: string | null
  isDirect: boolean | null
}

interface Related {
  hashes: Hash[]
  licenses: License[]
  externalReferences: ExternalReference[]
}

const systemCount = sql<number>`(select count(*)::int from system_components u where u.component_id = "components"."id")`

const sortable = {
  name: components.name,
  version: components.version,
  packageManager: components.packageManager,
  type: components.type,
  systemCount,
  technologyName: technologies.name
}

const managerKey = sql<string>`coalesce(${components.packageManager}, 'unknown')`
const groupKey = sql<string>`coalesce(${components.group}, '')`
const primaryType = sql<ComponentType | null>`min(${components.type})`
const groupSystemCount = sql<number>`count(distinct ${systemComponents.systemId})::int`

const sortableGroups = {
  name: components.name,
  packageManager: managerKey,
  type: primaryType,
  systemCount: groupSystemCount
}

export class ComponentRepository extends BaseRepository {
  async findAll(filters: ComponentFilters = {}): Promise<{ data: Component[]; total: number }> {
    const query = this.db.select({
      row: components,
      technologyName: technologies.name,
      systemCount,
      scope: systemComponents.scope,
      isDirect: systemComponents.isDirect,
      total: sql<number>`(count(*) over ())::int`
    }).from(components)
      .leftJoin(technologies, eq(technologies.id, components.technologyId))
      .leftJoin(systemComponents, usageBy(filters.system))
      .where(this.matching(filters))
      .orderBy(
        orderByFrom(filters, sortable, sql`${components.packageManager}, ${components.name}, ${components.version}`),
        components.id
      )
      .$dynamic()
    const rows = await (filters.limit === undefined ? query : query.limit(filters.limit).offset(filters.offset ?? 0))

    const related = await this.loadRelated(rows.map(({ row }) => row.id))
    return { data: rows.map(row => toComponent(row, related(row.row.id))), total: rows[0]?.total ?? 0 }
  }

  /** Only versions that match the filters are included in a group. */
  async findAllGrouped(filters: ComponentFilters = {}): Promise<{ data: GroupedComponent[]; total: number }> {
    const query = this.db.select({
      name: components.name,
      group: groupKey,
      packageManager: managerKey,
      ids: sql<string[]>`array_agg(distinct ${components.id})`,
      types: sql<ComponentType[] | null>`array_agg(distinct ${components.type}) filter (where ${components.type} is not null)`,
      primaryType,
      systemCount: groupSystemCount,
      total: sql<number>`(count(*) over ())::int`
    }).from(components)
      .leftJoin(systemComponents, eq(systemComponents.componentId, components.id))
      .where(this.matching(filters))
      .groupBy(managerKey, groupKey, components.name)
      .orderBy(
        orderByFrom(filters, sortableGroups, sql`${managerKey}, ${components.name}`),
        managerKey, components.name, groupKey
      )
      .$dynamic()
    const groups = await (filters.limit === undefined ? query : query.limit(filters.limit).offset(filters.offset ?? 0))

    const ids = groups.flatMap(group => group.ids)
    const [versions, related] = await Promise.all([
      this.db.select({
        row: components,
        technologyName: technologies.name,
        systemCount,
        scope: systemComponents.scope,
        isDirect: systemComponents.isDirect
      }).from(components)
        .leftJoin(technologies, eq(technologies.id, components.technologyId))
        .leftJoin(systemComponents, usageBy(filters.system))
        .where(anyId(components.id, ids)),
      this.loadRelated(ids)
    ])
    const versionById = new Map(versions.map(version => [version.row.id, version]))

    return {
      data: groups.map((group) => {
        const versionDetails = group.ids
          .flatMap(id => versionById.get(id) ?? [])
          .map(version => toGroupedVersion(toComponent(version, related(version.row.id))))
          .sort(compareGroupedVersions)
        const versionNames = versionDetails.map(version => version.version)
        return {
          name: group.name,
          group: group.group || null,
          packageManager: group.packageManager,
          versions: versionNames,
          versionDetails,
          versionRange: formatVersionRange(versionNames),
          systemCount: group.systemCount,
          licenses: dedupeLicenses(versionDetails.flatMap(version => version.licenses)),
          types: group.types ?? [],
          primaryType: group.primaryType,
          purl: stripPurlVersion(versionDetails.find(version => version.purl)?.purl ?? null),
          description: versionDetails.find(version => version.description)?.description ?? null
        }
      }),
      total: groups[0]?.total ?? 0
    }
  }

  async findByIdentity(identity: ComponentIdentity): Promise<ComponentDetail | null> {
    const [found] = await this.db.select({ row: components, technologyName: technologies.name, systemCount })
      .from(components)
      .leftJoin(technologies, eq(technologies.id, components.technologyId))
      .where(matchesIdentity(identity))
      .orderBy(components.id)
      .limit(1)
    if (!found) return null

    const { id } = found.row
    const directScopes = sql<string[]>`(
      select coalesce(array_agg(distinct u.scope), '{}') from system_components u
      where u.component_id = "components"."id" and u.is_direct and u.scope is not null
    )`
    const [related, usedBy, dependencies] = await Promise.all([
      this.loadRelated([id]),
      this.db.select({ name: systems.name, scope: systemComponents.scope, isDirect: systemComponents.isDirect })
        .from(systemComponents)
        .innerJoin(systems, eq(systems.id, systemComponents.systemId))
        .where(eq(systemComponents.componentId, id))
        .orderBy(systems.name),
      this.db.select({ row: components, directScopes }).from(componentDependencies)
        .innerJoin(components, eq(components.id, componentDependencies.dependsOnId))
        .where(eq(componentDependencies.componentId, id))
        .orderBy(components.name, components.version, components.id)
    ])

    const component = toComponent({ ...found, scope: null, isDirect: null }, related(id))
    return {
      ...component,
      licenses: component.licenses.map(({ allowed: _allowed, ...license }) => license),
      systems: usedBy.map(usage => ({ ...usage, scope: usage.scope as DependencyScope | null })),
      directDependencies: dependencies.map(({ row, directScopes }) => ({
        name: row.name,
        group: row.group,
        version: row.version,
        packageManager: row.packageManager,
        purl: row.purl,
        // Systems can use a dependency in different scopes, so only a unanimous one is shown.
        scope: directScopes.length === 1 ? directScopes[0] as DependencyScope : null,
        isDirect: true
      })),
      eol: null,
      packageMetadata: null,
      maintenanceHealth: null,
      securityScorecard: null,
      vulnerabilities: null
    }
  }

  /**
   * Walk the tree one level at a time, loading each component's dependencies once.
   *
   * Asking the database for every path instead would grow exponentially with depth.
   * A component that repeats one of its ancestors is kept, so the cycle can be
   * reported, but not expanded.
   */
  async findDependencies(
    identity: ComponentIdentity,
    filters: ComponentDependencyFilters
  ): Promise<ComponentDependencyTree | null> {
    const [root] = await this.db.select({ ...pathNode, scope: sql<null>`null` }).from(components)
      .where(matchesIdentity(identity)).orderBy(components.id).limit(1)
    if (!root) return null

    const [system] = filters.system
      ? await this.db.select({ id: systems.id }).from(systems).where(eq(systems.name, filters.system))
      : []
    const systemExists = !filters.system || Boolean(system)
    const pathLimit = Math.max(filters.limit * filters.maxDepth * 2, filters.limit)

    const paths: DependencyPath[] = []
    if (await this.canWalk(root.elementId, filters, system?.id)) {
      const dependenciesOf = new Map<string, DependencyPathNode[]>()
      let frontier: DependencyPath[] = [{ nodes: [] }]

      for (let depth = 0; depth < filters.maxDepth && frontier.length > 0 && paths.length < pathLimit; depth++) {
        const tip = (path: DependencyPath) => path.nodes.at(-1)?.elementId ?? root.elementId
        await this.loadDependencies(new Set(frontier.map(tip)), dependenciesOf, filters.scopes ?? [], system?.id)

        const next: DependencyPath[] = []
        for (const path of frontier) {
          const seen = new Set([root.elementId, ...path.nodes.map(node => node.elementId)])
          for (const node of dependenciesOf.get(tip(path)) ?? []) {
            if (paths.length >= pathLimit) break
            const extended = { nodes: [...path.nodes, node] }
            paths.push(extended)
            if (!seen.has(node.elementId)) next.push(extended)
          }
        }
        frontier = next
      }
    }

    const tree = buildDependencyTree(root, paths, filters.limit)
    return {
      ...tree,
      truncated: tree.truncated || paths.length >= pathLimit,
      maxDepth: filters.maxDepth,
      systemExists
    }
  }

  async getLinkSuggestions(skip: number, limit: number, search?: string): Promise<{ data: LinkSuggestion[]; total: number }> {
    const purlName = sql<string>`lower(split_part(split_part(${components.purl}, '/', -1), '@', 1))`
    const unlinked = and(
      isNull(components.technologyId),
      isNull(components.linkDismissedAt),
      isNotNull(components.purl),
      sql`${purlName} <> ''`,
      this.usedDirectly(),
      search ? containsText(components.name, search) : undefined
    )
    const candidates = this.db.$with('candidates').as(
      this.db.select({
        name: components.name,
        group: components.group,
        packageManager: components.packageManager,
        purlName: purlName.as('purl_name'),
        description: firstValue(components.description).as('description'),
        purl: firstValue(components.purl).as('purl')
      }).from(components).where(unlinked)
        .groupBy(components.name, components.group, components.packageManager, purlName)
    )
    const exactMatches = sql<string[]>`array(
      select t.name from technologies t where lower(t.name) = ${candidates.purlName} order by t.name
    )`
    const partialMatches = sql<string[]>`array(
      select t.name from technologies t
      where position(${candidates.purlName} in lower(t.name)) > 0 and lower(t.name) <> ${candidates.purlName}
      order by t.name limit 4
    )`

    const [rows, total] = await Promise.all([
      this.db.with(candidates).select({
        purl: candidates.purl,
        name: candidates.name,
        group: candidates.group,
        packageManager: candidates.packageManager,
        description: candidates.description,
        purlName: candidates.purlName,
        exactMatches,
        partialMatches
      }).from(candidates)
        .orderBy(sql`cardinality(${exactMatches}) = 0`, candidates.name, candidates.group, candidates.packageManager, candidates.purlName)
        .limit(limit).offset(skip),
      this.countPackages(unlinked)
    ])

    return {
      data: rows.map(({ exactMatches, partialMatches, ...row }) => ({
        ...row,
        purl: row.purl!,
        suggestedTechnologies: [...exactMatches, ...partialMatches],
        hasExactMatch: exactMatches.length > 0
      })),
      total
    }
  }

  async dismissLink(component: ComponentIdentityKey): Promise<void> {
    await this.db.update(components).set({ linkDismissedAt: sql`now()` }).where(matchesPackage(component))
  }

  async undismissLink(component: ComponentIdentityKey): Promise<void> {
    await this.db.update(components).set({ linkDismissedAt: null }).where(matchesPackage(component))
  }

  async getDismissedLinks(skip: number, limit: number, search?: string): Promise<{ data: DismissedComponent[]; total: number }> {
    const dismissed = and(isNotNull(components.linkDismissedAt), search ? containsText(components.name, search) : undefined)
    const dismissedAt = sql<Date>`max(${components.linkDismissedAt})`.mapWith(components.linkDismissedAt)
    const [rows, total] = await Promise.all([
      this.db.select({
        name: components.name,
        group: components.group,
        packageManager: components.packageManager,
        description: firstValue(components.description),
        purl: firstValue(components.purl),
        dismissedAt
      }).from(components).where(dismissed)
        .groupBy(components.name, components.group, components.packageManager)
        .orderBy(sql`${dismissedAt} desc`, components.name, components.group, components.packageManager)
        .limit(limit).offset(skip),
      this.countPackages(dismissed)
    ])
    return { data: rows.map(row => ({ ...row, dismissedAt: row.dismissedAt.toISOString() })), total }
  }

  async findEOLCandidates(): Promise<ComponentEOLCandidate[]> {
    const rows = await this.db.select({
      name: components.name,
      version: components.version,
      packageManager: components.packageManager,
      purl: components.purl,
      group: components.group,
      technologyName: technologies.name,
      systems: sql<string[]>`array_agg(${systems.name} order by ${systems.name})`
    }).from(components)
      .innerJoin(systemComponents, and(eq(systemComponents.componentId, components.id), eq(systemComponents.isDirect, true)))
      .innerJoin(systems, eq(systems.id, systemComponents.systemId))
      .leftJoin(technologies, eq(technologies.id, components.technologyId))
      .where(isNotNull(components.purl))
      .groupBy(components.id, technologies.name)
      .orderBy(sql`coalesce(${technologies.name}, ${components.name})`, components.version, components.id)
    return rows.map(row => ({ ...row, systems: row.systems.map(name => ({ name })) }))
  }

  /** Delete components that no system uses and no technology claims. */
  async deleteOrphaned(): Promise<number> {
    const deleted = await this.db.delete(components).where(and(
      isNull(components.technologyId),
      not(exists(this.db.select({ one: sql`1` }).from(systemComponents).where(eq(systemComponents.componentId, components.id))))
    )).returning({ id: components.id })
    return deleted.length
  }

  async findVersionSprawl(minVersions = 2): Promise<VersionSprawlRaw[]> {
    const rows = await this.db.select({
      technologyName: technologies.name,
      version: components.version,
      systems: sql<string[]>`array_agg(distinct ${systems.name})`
    }).from(components)
      .innerJoin(technologies, eq(technologies.id, components.technologyId))
      .innerJoin(systemComponents, and(eq(systemComponents.componentId, components.id), eq(systemComponents.isDirect, true)))
      .innerJoin(systems, eq(systems.id, systemComponents.systemId))
      .groupBy(technologies.name, components.version)
      .orderBy(technologies.name, components.version)

    return [...Map.groupBy(rows, row => row.technologyName)]
      .filter(([, versions]) => versions.length >= minVersions)
      .map(([technologyName, versions]) => ({
        technologyName,
        versions: versions.map(({ version }) => version),
        versionCount: versions.length,
        versionBreakdown: versions.map(({ version, systems }) => ({ version, systemCount: systems.length, systems })),
        affectedSystemCount: new Set(versions.flatMap(({ systems }) => systems)).size
      }))
      .sort((a, b) => b.versionCount - a.versionCount || b.affectedSystemCount - a.affectedSystemCount)
  }

  private matching(filters: ComponentFilters): SQL | undefined {
    const { system, search } = filters
    const usage = system || filters.directOnly || filters.includeDev === false
      ? and(
          system ? eq(systems.name, system) : undefined,
          filters.directOnly ? eq(systemComponents.isDirect, true) : undefined,
          // A scope only means something for a particular system.
          system && filters.depScope ? eq(systemComponents.scope, filters.depScope) : undefined,
          filters.includeDev === false
            ? sql`coalesce(${systemComponents.scope}, '') not in ('dev', 'test', 'optional')`
            : undefined
        ) ?? sql`true`
      : undefined
    const hasLicense = (condition?: SQL) => exists(
      this.db.select({ one: sql`1` }).from(componentLicenses)
        .innerJoin(licenses, eq(licenses.id, componentLicenses.licenseId))
        .where(and(eq(componentLicenses.componentId, components.id), condition))
    )

    return and(
      search
        ? or(containsText(components.name, search), containsText(components.purl, search), containsText(components.group, search))
        : undefined,
      filters.packageManager ? eq(components.packageManager, filters.packageManager) : undefined,
      filters.componentPurls ? sql`${components.purl} = any(${sql.param(filters.componentPurls)}::text[])` : undefined,
      filters.type ? eq(components.type, filters.type) : undefined,
      usage && exists(
        this.db.select({ one: sql`1` }).from(systemComponents)
          .innerJoin(systems, eq(systems.id, systemComponents.systemId))
          .where(and(eq(systemComponents.componentId, components.id), usage))
      ),
      filters.team
        ? sql`exists (
            select 1 from system_components u join systems s on s.id = u.system_id join teams t on t.id = s.owner_team_id
            where u.component_id = ${components.id} and t.name = ${filters.team}
          )`
        : undefined,
      filters.technology
        ? sql`${components.technologyId} = (select t.id from technologies t where t.name = ${filters.technology})`
        : undefined,
      filters.license
        ? hasLicense(eq(licenses.id, filters.license))
        : filters.hasLicense === undefined ? undefined : filters.hasLicense ? hasLicense() : not(hasLicense()),
      filters.licenseViolation ? hasLicense(eq(licenses.allowed, false)) : undefined
    )
  }

  private usedDirectly(): SQL {
    return exists(this.db.select({ one: sql`1` }).from(systemComponents)
      .where(and(eq(systemComponents.componentId, components.id), eq(systemComponents.isDirect, true))))
  }

  /** Count packages rather than versions. */
  private async countPackages(where: SQL | undefined): Promise<number> {
    const [row] = await this.db.select({
      total: sql<number>`count(distinct (${components.name}, ${groupKey}, coalesce(${components.packageManager}, '')))::int`
    }).from(components).where(where)
    return row!.total
  }

  /** Load hashes, licences and references for many components, returning a lookup by component id. */
  private async loadRelated(ids: string[]): Promise<(id: string) => Related> {
    const [hashes, licenseRows, references] = await Promise.all([
      this.db.select().from(componentHashes).where(anyId(componentHashes.componentId, ids))
        .orderBy(componentHashes.algorithm, componentHashes.value),
      this.db.select({
        componentId: componentLicenses.componentId,
        id: licenses.id,
        name: licenses.name,
        url: licenses.url,
        text: licenses.text,
        allowed: licenses.allowed
      }).from(componentLicenses)
        .innerJoin(licenses, eq(licenses.id, componentLicenses.licenseId))
        .where(anyId(componentLicenses.componentId, ids))
        .orderBy(licenses.id),
      this.db.select().from(componentExternalReferences).where(anyId(componentExternalReferences.componentId, ids))
        .orderBy(componentExternalReferences.type, componentExternalReferences.url)
    ])
    const hashesById = Map.groupBy(hashes, row => row.componentId)
    const licensesById = Map.groupBy(licenseRows, row => row.componentId)
    const referencesById = Map.groupBy(references, row => row.componentId)

    return id => ({
      hashes: (hashesById.get(id) ?? []).map(({ algorithm, value }) => ({ algorithm, value })),
      licenses: (licensesById.get(id) ?? []).map(({ componentId: _id, ...license }) => license as License),
      externalReferences: (referencesById.get(id) ?? []).map(({ type, url }) => ({ type, url }))
    })
  }

  /** With a system, the walk starts only if it uses the root. Scopes exist only within a system. */
  private async canWalk(rootId: string, filters: ComponentDependencyFilters, systemId?: string): Promise<boolean> {
    if (!filters.system) return !filters.scopes?.length
    if (!systemId) return false
    return await this.db.$count(systemComponents, and(
      eq(systemComponents.systemId, systemId),
      eq(systemComponents.componentId, rootId)
    )) > 0
  }

  private async loadDependencies(
    ids: Set<string>, loaded: Map<string, DependencyPathNode[]>, scopes: string[], systemId?: string
  ): Promise<void> {
    const missing = [...ids].filter(id => !loaded.has(id))
    if (missing.length === 0) return
    for (const id of missing) loaded.set(id, [])

    const usage = and(
      eq(systemComponents.componentId, components.id),
      systemId ? eq(systemComponents.systemId, systemId) : sql`false`
    )
    const rows = await this.db.select({
      parentId: componentDependencies.componentId,
      node: { ...pathNode, scope: systemComponents.scope }
    }).from(componentDependencies)
      .innerJoin(components, eq(components.id, componentDependencies.dependsOnId))
      .leftJoin(systemComponents, usage)
      .where(and(
        anyId(componentDependencies.componentId, missing),
        systemId ? isNotNull(systemComponents.componentId) : undefined,
        scopes.length > 0 ? sql`${systemComponents.scope} = any(${sql.param(scopes)}::text[])` : undefined
      ))
      .orderBy(components.name, components.version, components.id)
    for (const { parentId, node } of rows) {
      loaded.get(parentId)!.push({ ...node, scope: node.scope as DependencyScope | null })
    }
  }
}

const pathNode = {
  elementId: components.id,
  name: components.name,
  group: components.group,
  version: components.version,
  packageManager: components.packageManager,
  purl: components.purl
}

function usageBy(system: string | undefined): SQL | undefined {
  return and(
    eq(systemComponents.componentId, components.id),
    system ? sql`${systemComponents.systemId} = (select s.id from systems s where s.name = ${system})` : sql`false`
  )
}

function matchesIdentity(identity: ComponentIdentity): SQL | undefined {
  if (identity.purl) return eq(components.purl, identity.purl)
  return and(
    eq(components.version, identity.version ?? ''),
    matchesPackage({ name: identity.name ?? '', group: identity.group, packageManager: identity.packageManager })
  )
}

/** Every version of a package. The name alone isn't enough: @nuxt/ui and @vitest/ui are both "ui". */
function matchesPackage(key: ComponentIdentityKey): SQL | undefined {
  return and(
    eq(components.name, key.name),
    sql`coalesce(${components.group}, '') = ${key.group ?? ''}`,
    sql`coalesce(${components.packageManager}, '') = ${key.packageManager ?? ''}`
  )
}

function firstValue(column: typeof components.description | typeof components.purl): SQL<string | null> {
  return sql<string | null>`(array_agg(${column} order by ${components.id}) filter (where ${column} is not null))[1]`
}

function toComponent({ row, technologyName, systemCount, scope, isDirect }: ListedComponent, related: Related): Component {
  return {
    name: row.name,
    version: row.version,
    packageManager: row.packageManager,
    purl: row.purl,
    cpe: row.cpe,
    bomRef: row.bomRef,
    type: row.type as ComponentType | null,
    group: row.group,
    scope: scope as DependencyScope | null,
    isDirect,
    ...related,
    copyright: row.copyright,
    supplier: row.supplier,
    author: row.author,
    publisher: row.publisher,
    description: row.description,
    homepage: row.homepage,
    // Nothing has ever recorded these for a component.
    releaseDate: null,
    publishedDate: null,
    modifiedDate: null,
    technologyName,
    systemCount
  }
}

function toGroupedVersion(component: Component): GroupedComponentVersion {
  const { hashes: _h, copyright: _c, supplier: _s, author: _a, publisher: _p, ...version } = component
  return version
}
