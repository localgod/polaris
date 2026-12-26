import { and, eq, exists, isNull, ne, notExists, sql } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import { components, repositories, systemComponents, systemRepositories, systems, teams } from '../database/schema'
import { buildCreateChanges } from '../utils/audit-diff'
import type { SortParams } from '../utils/sorting'
import type { BusinessCriticality, Repository, SystemEnvironment } from '~~/types/api'
import { anyId, containsText, orderByFrom, BaseRepository, toIso, type NewAuditLog } from './base.repository'
import { activeException, activeWaiver, complianceViolationKey, licenseViolationKey } from './governance-sql'

export interface System {
  name: string
  domain: string | null
  ownerTeam: string | null
  businessCriticality: BusinessCriticality | null
  environment: SystemEnvironment | null
  componentCount: number
  repositoryCount: number
}

export interface GraphComponentRow {
  systemName: string
  name: string | null
  version: string | null
  packageManager: string | null
  purl: string | null
  cpe: string | null
  type: string | null
  group: string | null
  scope: string | null
  description: string | null
  licenses: Array<{ id?: string; name?: string; allowed?: boolean }>
  technologyName: string | null
  /** True when this component is a direct dependency of the system root (USES {isDirect: true}) */
  direct: boolean
  /** PURLs of components this component directly depends on (within the same system) */
  dependsOnPurls: string[]
}

export interface SystemScorecardRaw {
  lastSbomScanAt: string | null
  usedTechnologyCount: number
  unclassifiedCount: number
  eliminateCount: number
  licenseViolationCount: number
}

export interface ComponentIssueRow {
  componentName: string
  componentVersion: string | null
  componentPurl: string | null
  isDirect: boolean
  advisories: Array<{ id: string | null; summary: string | null; cvssScore: number | null; publishedAt: string | null }>
  disallowedLicenses: Array<{ id: string | null; name: string | null; category: string | null }>
  eolStatus: string | null
  eolDate: string | null
  isDeprecated: boolean
  maintenanceStatus: string | null
}

export interface RepositoryInput {
  url: string
  name: string
  isPublic?: boolean
}

export interface CreateSystemParams {
  name: string
  domain: string
  ownerTeam: string
  businessCriticality: string
  environment: string
  repositories: RepositoryInput[]
  userId: string
  realUserId?: string | null
}


type Actor = { userId: string; realUserId?: string | null }

const componentCount = sql<number>`(select count(*)::int from system_components u where u.system_id = ${systems.id} and u.is_direct)`
const repositoryCount = sql<number>`(select count(*)::int from system_repositories r where r.system_id = ${systems.id})`

const summary = {
  name: systems.name,
  domain: systems.domain,
  ownerTeam: teams.name,
  businessCriticality: systems.businessCriticality,
  environment: systems.environment,
  componentCount,
  repositoryCount
}

const sortable = {
  name: systems.name,
  businessCriticality: systems.businessCriticality,
  environment: systems.environment,
  ownerTeam: teams.name,
  componentCount,
  repositoryCount
}

const licenseWaiver = activeWaiver('license', licenseViolationKey(
  sql`s.name`, sql`coalesce(c.purl, c.name || '@' || c.version)`, sql`l.id`
))

export class SystemRepository extends BaseRepository {
  async findAll(sort?: SortParams, limit = 50, offset = 0, search?: string): Promise<{ data: System[]; total: number }> {
    const where = search ? containsText(systems.name, search) : undefined
    const [rows, total] = await Promise.all([
      this.db.select(summary).from(systems).leftJoin(teams, eq(teams.id, systems.ownerTeamId))
        .where(where)
        .orderBy(orderByFrom(sort ?? {}, sortable, sql`${systems.businessCriticality} desc`), systems.name)
        .limit(limit).offset(offset),
      this.db.$count(systems, where)
    ])
    return { data: rows.map(toSystem), total }
  }

  async findByName(name: string): Promise<System | null> {
    const [row] = await this.db.select({
      ...summary,
      description: systems.description,
      lastSbomScanAt: sql<string | null>`(
        select max(r.last_sbom_scan_at) from repositories r join system_repositories x on x.repository_id = r.id
        where x.system_id = ${systems.id}
      )`
    }).from(systems).leftJoin(teams, eq(teams.id, systems.ownerTeamId)).where(eq(systems.name, name))
    if (!row) return null
    return Object.assign(toSystem(row), {
      description: row.description,
      lastSbomScanAt: row.lastSbomScanAt ? new Date(row.lastSbomScanAt).toISOString() : null
    })
  }

  async findByRepositoryUrl(url: string): Promise<{ name: string } | null> {
    const [row] = await this.db.select({ name: systems.name }).from(systems)
      .innerJoin(systemRepositories, eq(systemRepositories.systemId, systems.id))
      .innerJoin(repositories, eq(repositories.id, systemRepositories.repositoryId))
      .where(eq(repositories.url, url)).orderBy(systems.name).limit(1)
    return row ?? null
  }

  async exists(name: string): Promise<boolean> {
    return await this.db.$count(systems, eq(systems.name, name)) > 0
  }

  async create(params: CreateSystemParams): Promise<string> {
    const { name, domain, businessCriticality, environment } = params
    return await this.db.transaction(async (tx) => {
      const [team] = await tx.select({ id: teams.id }).from(teams).where(eq(teams.name, params.ownerTeam)).for('key share')
      if (!team) throw new Error('Failed to create system')
      const [system] = await tx.insert(systems)
        .values({ name, domain, businessCriticality, environment, ownerTeamId: team.id }).returning({ id: systems.id })

      for (const repository of params.repositories) {
        const [row] = await tx.insert(repositories).values({ url: repository.url, name: repository.name })
          .onConflictDoUpdate({
            target: repositories.url,
            set: { name: repository.name, updatedAt: sql`now()`, lastSbomScanAt: null }
          }).returning({ id: repositories.id })
        await tx.insert(systemRepositories).values({ systemId: system!.id, repositoryId: row!.id }).onConflictDoNothing()
      }
      await this.auditBestEffort(tx, {
        ...auditFields(name, params),
        operation: 'CREATE',
        changedFields: ['name', 'domain', 'businessCriticality', 'environment'],
        changes: buildCreateChanges({ name, domain, businessCriticality, environment })
      })
      return name
    })
  }

  /** Also deletes components that only this system used, except those a technology has claimed (ADR-0004). */
  async delete(name: string, userId: string, changes: Record<string, { before: unknown; after: unknown }>, realUserId?: string | null): Promise<void> {
    await this.db.transaction(async (tx) => {
      const [system] = await tx.select({ id: systems.id }).from(systems).where(eq(systems.name, name)).for('update')
      if (!system) return

      const other = alias(systemComponents, 'other')
      // Locked, so that an import can't start using one of them until this is done.
      const orphans = await tx.select({ id: components.id }).from(components).where(and(
        isNull(components.technologyId),
        exists(tx.select({ one: sql`1` }).from(systemComponents)
          .where(and(eq(systemComponents.componentId, components.id), eq(systemComponents.systemId, system.id)))),
        notExists(tx.select({ one: sql`1` }).from(other)
          .where(and(eq(other.componentId, components.id), ne(other.systemId, system.id))))
      )).orderBy(components.id).for('update')

      await tx.delete(systems).where(eq(systems.id, system.id))
      if (orphans.length > 0) {
        await tx.delete(components).where(and(
          anyId(components.id, orphans.map(row => row.id)),
          isNull(components.technologyId),
          notExists(tx.select({ one: sql`1` }).from(systemComponents).where(eq(systemComponents.componentId, components.id)))
        ))
      }
      await this.auditBestEffort(tx, { ...auditFields(name, { userId, realUserId }), operation: 'DELETE', changes })
    })
  }

  async addRepository(systemName: string, url: string, name: string, userId: string, realUserId?: string | null): Promise<Repository> {
    return await this.db.transaction(async (tx) => {
      const [system] = await tx.select({ id: systems.id }).from(systems).where(eq(systems.name, systemName)).for('key share')
      if (!system) throw new Error('Failed to add repository')

      const [repository] = await tx.insert(repositories).values({ url, name })
        .onConflictDoUpdate({ target: repositories.url, set: { updatedAt: sql`now()` } }).returning()
      await tx.insert(systemRepositories).values({ systemId: system.id, repositoryId: repository!.id }).onConflictDoNothing()
      await this.auditBestEffort(tx, {
        ...auditFields(systemName, { userId, realUserId }),
        operation: 'ADD_REPOSITORY',
        entityLabel: `${systemName} <- ${url}`,
        changedFields: ['repositories']
      })
      return toRepository(repository!)
    })
  }

  async getGraph(name: string): Promise<GraphComponentRow[] | null> {
    if (!await this.exists(name)) return null
    const rows = await this.db.execute<GraphComponentRow & Record<string, unknown>>(sql`
      select s.name as "systemName", c.name, c.version, c.package_manager as "packageManager", c.purl, c.cpe, c.type, c."group",
        u.scope, c.description, t.name as "technologyName", u.is_direct as direct,
        (
          select coalesce(json_agg(json_build_object('id', l.id, 'name', l.name, 'allowed', l.allowed) order by l.id), '[]')
          from component_licenses cl join licenses l on l.id = cl.license_id where cl.component_id = c.id
        ) as licenses,
        array(
          select dep.purl from component_dependencies d
          join components dep on dep.id = d.depends_on_id
          join system_components used on used.component_id = dep.id and used.system_id = s.id
          where d.component_id = c.id and dep.purl is not null order by dep.purl
        ) as "dependsOnPurls"
      from systems s
      join system_components u on u.system_id = s.id
      join components c on c.id = u.component_id
      left join technologies t on t.id = c.technology_id
      where s.name = ${name}
      order by c.package_manager, c.name, c.version, c.id
    `)
    return [...rows]
  }

  async getIssues(name: string): Promise<ComponentIssueRow[]> {
    const rows = await this.db.execute<ComponentIssueRow & Record<string, unknown>>(sql`
      select c.name as "componentName", c.version as "componentVersion", c.purl as "componentPurl", u.is_direct as "isDirect",
        advisory.found as advisories, license.found as "disallowedLicenses",
        h.eol_status as "eolStatus", h.eol_date as "eolDate", coalesce(h.is_deprecated, false) as "isDeprecated",
        h.maintenance_status as "maintenanceStatus"
      from systems s
      join system_components u on u.system_id = s.id
      join components c on c.id = u.component_id
      left join health_snapshots h on h.component_id = c.id
      cross join lateral (
        select count(*) as total, coalesce(json_agg(json_build_object(
          'id', a.id, 'summary', a.summary, 'cvssScore', a.cvss_score, 'publishedAt', a.published_at
        ) order by a.id), '[]') as found
        from component_advisories ca join advisories a on a.id = ca.advisory_id where ca.component_id = c.id
      ) advisory
      cross join lateral (
        select count(*) as total, coalesce(json_agg(json_build_object(
          'id', l.id, 'name', l.name, 'category', l.category, 'allowed', l.allowed
        ) order by l.id), '[]') as found
        from component_licenses cl join licenses l on l.id = cl.license_id
        where cl.component_id = c.id and l.allowed is not true and not exists ${licenseWaiver}
      ) license
      where s.name = ${name} and (
        advisory.total > 0 or license.total > 0
        or h.eol_status = 'unsupported' or h.is_deprecated or h.maintenance_status = 'stale'
      )
      order by u.is_direct desc, advisory.total desc, c.name, c.version, c.id
    `)
    return rows.map(row => ({
      ...row,
      advisories: row.advisories.map(advisory => ({
        ...advisory, publishedAt: advisory.publishedAt ? new Date(advisory.publishedAt).toISOString() : null
      }))
    }))
  }

  /** A waived technology still counts as used, but not as a violation. */
  async getScorecardRaw(name: string): Promise<SystemScorecardRaw> {
    const [row] = await this.db.execute<SystemScorecardRaw & Record<string, unknown>>(sql`
      select
        (
          select max(r.last_sbom_scan_at) from repositories r join system_repositories x on x.repository_id = r.id
          where x.system_id = s.id
        ) as "lastSbomScanAt",
        technology.*,
        (
          select count(distinct c.id)::int from system_components u
          join components c on c.id = u.component_id
          join component_licenses cl on cl.component_id = c.id
          join licenses l on l.id = cl.license_id
          where u.system_id = s.id and u.is_direct and l.allowed is not true and not exists ${licenseWaiver}
        ) as "licenseViolationCount"
      from systems s
      left join teams owner on owner.id = s.owner_team_id
      cross join lateral (
        select count(*)::int as "usedTechnologyCount",
          (count(*) filter (where w.id is null and coalesce(e.time, p.time) is null))::int as "unclassifiedCount",
          (count(*) filter (where w.id is null and coalesce(e.time, p.time) = 'eliminate'))::int as "eliminateCount"
        from technologies t
        left join technology_policies p on p.technology_id = t.id and p.status = 'active'
        left join lateral ${activeException({
          policyId: sql`p.id`, scope: 'team', scopeName: sql`owner.name`, environment: sql`s.environment`
        })} e on true
        left join lateral ${activeWaiver('compliance', complianceViolationKey(sql`owner.name`, sql`t.name`))} w on true
        where t.id in (
          select c.technology_id from system_components u join components c on c.id = u.component_id
          where u.system_id = s.id and u.is_direct
        )
      ) technology
      where s.name = ${name}
    `)
    return { ...row!, lastSbomScanAt: row!.lastSbomScanAt ? new Date(row!.lastSbomScanAt).toISOString() : null }
  }

  async getCurrentState(name: string): Promise<Record<string, unknown> | null> {
    const [row] = await this.db.select({
      description: systems.description,
      domain: systems.domain,
      businessCriticality: systems.businessCriticality,
      environment: systems.environment
    }).from(systems).where(eq(systems.name, name))
    return row ?? null
  }

  async getCurrentStateFull(name: string): Promise<Record<string, unknown> | null> {
    const [row] = await this.db.select({
      domain: systems.domain,
      businessCriticality: systems.businessCriticality,
      environment: systems.environment,
      description: systems.description,
      ownerTeam: teams.name
    }).from(systems).leftJoin(teams, eq(teams.id, systems.ownerTeamId)).where(eq(systems.name, name))
    return row ?? null
  }

  /**
   * The second argument is Cypher, so it is ignored: params.changedFields
   * names the same fields. It can be dropped after the cutover.
   */
  async updatePatch(name: string, _setClauses: string[], params: Record<string, unknown>): Promise<unknown | null> {
    const fields = params.changedFields as string[]
    const patchable = ['description', 'domain', 'businessCriticality', 'environment']
    const unknown = fields.find(field => !patchable.includes(field))
    if (unknown) throw new Error(`Cannot patch system field '${unknown}'`)

    return await this.change(name, Object.fromEntries(fields.map(field => [field, params[field]])), {
      changedFields: fields,
      changes: params.changes as string,
      userId: params.userId as string,
      realUserId: params.realUserId as string | null | undefined
    })
  }

  async updatePut(params: {
    name: string
    domain: string
    ownerTeam: string
    businessCriticality: string
    environment: string
    description: string | null
    userId: string
    realUserId?: string | null
    changes: string
  }): Promise<unknown | null> {
    const { domain, businessCriticality, environment, description } = params
    const [team] = await this.db.select({ id: teams.id }).from(teams).where(eq(teams.name, params.ownerTeam))
    if (!team) return null
    return await this.change(params.name, { domain, businessCriticality, environment, description, ownerTeamId: team.id }, {
      ...params, changedFields: ['domain', 'ownerTeam', 'businessCriticality', 'environment', 'description']
    })
  }

  async getRepositories(systemName: string): Promise<Repository[]> {
    const rows = await this.db.select({ repository: repositories }).from(repositories)
      .innerJoin(systemRepositories, eq(systemRepositories.repositoryId, repositories.id))
      .innerJoin(systems, eq(systems.id, systemRepositories.systemId))
      .where(eq(systems.name, systemName)).orderBy(repositories.name, repositories.url)
    return rows.map(row => toRepository(row.repository))
  }

  private async change(
    name: string,
    values: Partial<typeof systems.$inferInsert>,
    entry: Actor & { changedFields: string[]; changes: string }
  ): Promise<Record<string, unknown> | null> {
    return await this.db.transaction(async (tx) => {
      const [system] = await tx.update(systems).set(values).where(eq(systems.name, name)).returning()
      if (!system) return null
      await this.auditBestEffort(tx, {
        ...auditFields(name, entry), operation: 'UPDATE', changedFields: entry.changedFields, changes: JSON.parse(entry.changes)
      })
      const { id: _id, ownerTeamId, ...rest } = system
      const [team] = ownerTeamId ? await tx.select({ name: teams.name }).from(teams).where(eq(teams.id, ownerTeamId)) : []
      return { ...rest, ownerTeam: team?.name ?? null }
    })
  }
}

type SummaryRow = Omit<System, 'businessCriticality' | 'environment'> & { businessCriticality: string | null; environment: string | null }

function toSystem(row: SummaryRow): System {
  return {
    name: row.name,
    domain: row.domain,
    ownerTeam: row.ownerTeam,
    businessCriticality: row.businessCriticality as BusinessCriticality | null,
    environment: row.environment as SystemEnvironment | null,
    componentCount: row.componentCount,
    repositoryCount: row.repositoryCount
  }
}

function toRepository(row: typeof repositories.$inferSelect): Repository {
  return {
    url: row.url,
    name: row.name,
    createdAt: toIso(row.createdAt),
    updatedAt: toIso(row.updatedAt),
    lastSbomScanAt: toIso(row.lastSbomScanAt),
    systemCount: 1
  }
}

function auditFields(name: string, actor: Actor): Omit<NewAuditLog, 'operation'> {
  return { entityType: 'System', entityId: name, entityLabel: name, source: 'API', userId: actor.userId, realUserId: actor.realUserId }
}
