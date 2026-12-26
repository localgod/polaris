import { and, asc, eq, inArray, isNull, ne, notExists, sql, type SQL } from 'drizzle-orm'
import {
  auditLogs, components, systemComponents, systems, teams, technologies, technologyPolicies, versionConstraints, versionConstraintTechnologies
} from '../database/schema'
import { buildCreateChanges } from '../utils/audit-diff'
import type { DbTransaction } from '../utils/db'
import type { SortParams } from '../utils/sorting'
import type { ComponentType, Technology, TechnologyDomain, TechnologyLifecycleSummary, TechnologyVersionLifecycle, TimeValue } from '~~/types/api'
import { anyId, containsText, orderByFrom, BaseRepository, type NewAuditLog } from './base.repository'
import { activeException } from './governance-sql'

export interface UpdateTechnologyParams {
  name: string
  type: string
  domain: string | null
  vendor: string | null
  ownerTeam: string | null
  lastReviewed: string | null
  userId: string
  realUserId?: string | null
}

export interface CreateTechnologyFromComponentParams {
  name: string
  type: string
  domain: string | null
  vendor: string | null
  ownerTeam: string | null
  componentName: string
  componentGroup?: string | null
  componentPackageManager?: string | null
  userId: string
  realUserId?: string | null
}

export interface TechnologyVersionDetail {
  version: string
  releaseDate: string | null
  eolDate: string | null
  approved: boolean | null
  notes: string | null
}

export interface TechnologyGraphRow {
  systemName: string
  /** The team that OWNS the system (Team-[:OWNS]->System) — not the technology's steward */
  ownerTeamName: string | null
  environment: string | null
  approved: boolean
  time: TimeValue | null
  versions: string[]
}

export interface TechnologyDetail extends Omit<Technology, 'versions' | 'componentCount' | 'constraintCount'> {
  versions: TechnologyVersionDetail[]
  stewardTeamEmail?: string | null
  lifecycleSummary?: TechnologyLifecycleSummary
  versionLifecycles?: TechnologyVersionLifecycle[]
  components?: Array<{
    name: string
    version: string
    packageManager: string | null
    isDirect: boolean
    systems: Array<{ name: string; isDirect: boolean }>
  }>
  systems?: Array<{ name: string; isDirect: boolean }>
  constraints?: Array<{
    name: string
    severity: string
    versionRange: string | null
    status: string
  }>
}

const sortable = { name: technologies.name, type: technologies.type, domain: technologies.domain, ownerTeam: teams.name }

type Actor = { userId: string; realUserId?: string | null }
type Identity = { componentName: string; componentGroup?: string | null; componentPackageManager?: string | null }

export class TechnologyRepository extends BaseRepository {
  async findAll(sort?: SortParams, limit = 50, offset = 0, search?: string): Promise<{ data: Technology[]; total: number }> {
    const term = search?.trim()
    const where = term ? containsText(technologies.name, term) : undefined
    const [rows, total] = await Promise.all([
      this.db.select({
        name: technologies.name,
        type: technologies.type,
        domain: technologies.domain,
        vendor: technologies.vendor,
        lastReviewed: technologies.lastReviewed,
        stewardTeamName: teams.name,
        componentCount: sql<number>`(select count(*)::int from components c where c.technology_id = ${technologies.id})`,
        constraintCount: sql<number>`(select count(*)::int from version_constraint_technologies v where v.technology_id = ${technologies.id})`
      }).from(technologies)
        .leftJoin(teams, eq(teams.id, technologies.stewardTeamId))
        .where(where)
        .orderBy(orderByFrom(sort ?? {}, sortable, sql`${technologies.domain}, ${technologies.name}`), technologies.name)
        .limit(limit).offset(offset),
      this.db.$count(technologies, where)
    ])
    return {
      data: rows.map(row => ({
        ...row, type: row.type as ComponentType | null, domain: row.domain as TechnologyDomain | null, versions: []
      })),
      total
    }
  }

  async findByName(name: string): Promise<TechnologyDetail | null> {
    const [found] = await this.db.select({ technology: technologies, stewardTeamName: teams.name, stewardTeamEmail: teams.email })
      .from(technologies).leftJoin(teams, eq(teams.id, technologies.stewardTeamId))
      .where(eq(technologies.name, name))
    if (!found) return null
    const { id, stewardTeamId: _steward, ...technology } = found.technology

    const [componentRows, constraints] = await Promise.all([
      this.db.select({
        name: components.name,
        version: components.version,
        packageManager: components.packageManager,
        systems: sql<Array<{ name: string; isDirect: boolean }>>`(
          select coalesce(json_agg(json_build_object('name', s.name, 'isDirect', u.is_direct) order by s.name), '[]')
          from system_components u join systems s on s.id = u.system_id where u.component_id = "components"."id"
        )`
      }).from(components).where(eq(components.technologyId, id)).orderBy(components.name, components.version, components.id),
      this.db.select({
        name: versionConstraints.name,
        severity: versionConstraints.severity,
        versionRange: versionConstraints.versionRange,
        status: versionConstraints.status
      }).from(versionConstraints)
        .innerJoin(versionConstraintTechnologies, eq(versionConstraintTechnologies.constraintId, versionConstraints.id))
        .where(eq(versionConstraintTechnologies.technologyId, id))
        .orderBy(versionConstraints.name)
    ])

    const usedDirectly = new Map<string, boolean>()
    for (const system of componentRows.flatMap(row => row.systems)) {
      usedDirectly.set(system.name, usedDirectly.get(system.name) || system.isDirect)
    }
    return {
      ...technology,
      type: technology.type as ComponentType | null,
      domain: technology.domain as TechnologyDomain | null,
      stewardTeamName: found.stewardTeamName,
      stewardTeamEmail: found.stewardTeamEmail,
      versions: [],
      components: componentRows.map(row => ({ ...row, isDirect: row.systems.some(system => system.isDirect) })),
      systems: [...usedDirectly].map(([systemName, isDirect]) => ({ name: systemName, isDirect })),
      constraints
    }
  }

  /**
   * The systems using a technology. `time` comes from the policy, or from an
   * exception for the team that owns the system. `approved` is false when
   * nothing has been decided.
   */
  async getGraph(name: string): Promise<TechnologyGraphRow[] | null> {
    if (!await this.exists(name)) return null
    const rows = await this.db.execute<Omit<TechnologyGraphRow, 'approved'>>(sql`
      select used.*, coalesce(e.time, p.time) as time
      from (
        select s.name as "systemName", owner.name as "ownerTeamName", s.environment, c.technology_id as technology_id,
          array_agg(distinct c.version) as versions
        from technologies t
        join components c on c.technology_id = t.id
        join system_components u on u.component_id = c.id
        join systems s on s.id = u.system_id
        left join teams owner on owner.id = s.owner_team_id
        where t.name = ${name}
        group by s.id, owner.id, c.technology_id
      ) used
      left join technology_policies p on p.technology_id = used.technology_id and p.status = 'active'
      left join lateral ${activeException({
        policyId: sql`p.id`, scope: 'team', scopeName: sql`used."ownerTeamName"`, environment: sql`used.environment`
      })} e on true
      order by used."systemName"
    `)
    return rows.map(({ systemName, ownerTeamName, environment, time, versions }) => ({
      systemName, ownerTeamName, environment, approved: time !== null, time: time as TimeValue | null, versions
    }))
  }

  async exists(name: string): Promise<boolean> {
    return await this.db.$count(technologies, eq(technologies.name, name)) > 0
  }

  /** Create a technology from every component with this name that no technology has claimed. */
  async createFromComponent(params: CreateTechnologyFromComponentParams): Promise<string> {
    const { name, type, componentName } = params
    const domain = params.domain || null
    const vendor = params.vendor || null

    return await this.db.transaction(async (tx) => {
      const found = await tx.select({ id: components.id }).from(components)
        .where(and(matching(params), isNull(components.technologyId))).orderBy(components.id).for('no key update')
      if (found.length === 0) {
        throw createError({ statusCode: 404, message: `No unlinked component matching '${componentName}' (with the given group/package manager) was found` })
      }

      const [technology] = await tx.insert(technologies)
        .values({ name, type, domain, vendor, stewardTeamId: await teamId(tx, params.ownerTeam) })
        .returning({ id: technologies.id })
      await claim(tx, technology!.id, found.map(row => row.id))
      await this.auditBestEffort(tx, {
        ...auditFields(name, params),
        operation: 'CREATE',
        changedFields: ['name', 'type', 'domain', 'vendor', 'componentName'],
        changes: buildCreateChanges({ name, type, domain, vendor, componentName })
      })
      return name
    })
  }

  async findOwnerTeam(name: string): Promise<{ name: string; ownerTeam: string | null } | null> {
    const [row] = await this.db.select({ name: technologies.name, ownerTeam: teams.name }).from(technologies)
      .leftJoin(teams, eq(teams.id, technologies.stewardTeamId)).where(eq(technologies.name, name))
    return row ?? null
  }

  async findForRadar(): Promise<Array<{ name: string; type: string | null; domain: string | null; policyTime: string | null; policyId: string | null }>> {
    return await this.db.select({
      name: technologies.name,
      type: technologies.type,
      domain: technologies.domain,
      policyTime: technologyPolicies.time,
      policyId: technologyPolicies.id
    }).from(technologies)
      .leftJoin(technologyPolicies, and(eq(technologyPolicies.technologyId, technologies.id), eq(technologyPolicies.status, 'active')))
      .orderBy(asc(technologies.name))
  }

  async update(params: UpdateTechnologyParams & { changes: Record<string, { before: unknown; after: unknown }> }): Promise<string> {
    return await this.db.transaction(async (tx) => {
      const [updated] = await tx.update(technologies).set({
        type: params.type,
        domain: params.domain,
        vendor: params.vendor,
        // Not given means unchanged, unlike the other fields.
        lastReviewed: params.lastReviewed ?? undefined,
        stewardTeamId: await teamId(tx, params.ownerTeam)
      }).where(eq(technologies.name, params.name)).returning({ name: technologies.name })
      if (!updated) throw createError({ statusCode: 404, message: `Technology '${params.name}' not found` })

      await this.auditBestEffort(tx, {
        ...auditFields(params.name, params),
        operation: 'UPDATE',
        changedFields: ['type', 'domain', 'vendor', 'ownerTeam', 'lastReviewed'],
        changes: params.changes
      })
      return updated.name
    })
  }

  /** Its components stay, unclaimed. */
  async delete(name: string, userId: string, changes: Record<string, { before: unknown; after: unknown }>, realUserId?: string | null): Promise<void> {
    await this.db.transaction(async (tx) => {
      const deleted = await tx.delete(technologies).where(eq(technologies.name, name)).returning({ id: technologies.id })
      if (deleted.length === 0) return
      await this.auditBestEffort(tx, { ...auditFields(name, { userId, realUserId }), operation: 'DELETE', changes })
    })
  }

  async linkComponent(params: { technologyName: string; componentName: string; componentVersion: string; componentGroup?: string | null; componentPackageManager?: string | null; userId: string; realUserId?: string | null }): Promise<{ technologyName: string; componentName: string; componentVersion: string }> {
    const { technologyName, componentName, componentVersion } = params
    const linked = await this.link(params, and(matching(params), eq(components.version, componentVersion))!, `${componentName}@${componentVersion}`)
    if (!linked) throw new Error('Failed to link component — technology or component not found')
    return { technologyName, componentName, componentVersion }
  }

  async linkComponentByPurl(params: { technologyName: string; purl: string; userId: string; realUserId?: string | null }): Promise<{ technologyName: string; name: string; purl: string; affectedSystems: string[] }> {
    const { technologyName, purl } = params
    const linked = await this.link(params, eq(components.purl, purl), purl)
    if (!linked) throw createError({ statusCode: 404, message: `Component with purl '${purl}' not found` })
    return { technologyName, name: linked.name, purl, affectedSystems: linked.affectedSystems }
  }

  async linkComponentsByName(params: { technologyName: string; componentName: string; componentGroup?: string | null; componentPackageManager?: string | null; userId: string; realUserId?: string | null }): Promise<{ technologyName: string; name: string; count: number; affectedSystems: string[] }> {
    const { technologyName, componentName } = params
    const linked = await this.link(params, matching(params), componentName, true)
    if (!linked) {
      throw createError({ statusCode: 404, message: `No components matching '${componentName}' (with the given group/package manager) found that aren't already linked to '${technologyName}'` })
    }
    return { technologyName, name: componentName, count: linked.count, affectedSystems: linked.affectedSystems }
  }

  /** Returns null when the technology or component doesn't exist. The audit entry is not best-effort. */
  private async link(params: Actor & { technologyName: string }, where: SQL, label: string, onlyNew = false) {
    return await this.db.transaction(async (tx) => {
      const [technology] = await tx.select({ id: technologies.id }).from(technologies)
        .where(eq(technologies.name, params.technologyName)).for('key share')
      if (!technology) return null
      const found = await tx.select({ id: components.id, name: components.name }).from(components)
        .where(and(where, onlyNew ? sql`${components.technologyId} is distinct from ${technology.id}` : undefined))
        .orderBy(components.id).for('no key update')
      if (found.length === 0) return null

      const ids = found.map(row => row.id)
      await claim(tx, technology.id, ids)
      await tx.insert(auditLogs).values({
        ...auditFields(params.technologyName, params),
        operation: 'LINK',
        entityType: 'TechnologyComponent',
        entityLabel: `${label} -> ${params.technologyName}`
      })
      const affected = await tx.selectDistinct({ name: systems.name }).from(systems)
        .innerJoin(systemComponents, eq(systemComponents.systemId, systems.id))
        .where(anyId(systemComponents.componentId, ids)).orderBy(systems.name)
      return { name: found[0]!.name, count: found.length, affectedSystems: affected.map(row => row.name) }
    })
  }
}

/** The same package: a bare name isn't enough, since different scopes can share it. */
function matching(identity: Identity): SQL {
  return and(
    eq(components.name, identity.componentName),
    sql`coalesce(${components.group}, '') = ${identity.componentGroup ?? ''}`,
    sql`coalesce(${components.packageManager}, '') = ${identity.componentPackageManager ?? ''}`
  )!
}

/**
 * Link components to a technology. One that belonged to another technology
 * moves, unless that would leave the other one without components (ADR-0004).
 */
async function claim(tx: DbTransaction, technologyId: string, componentIds: string[]): Promise<void> {
  const previous = await tx.selectDistinct({ id: components.technologyId }).from(components)
    .where(and(anyId(components.id, componentIds), ne(components.technologyId, technologyId)))
  await tx.update(components).set({ technologyId }).where(anyId(components.id, componentIds))
  if (previous.length === 0) return

  const [empty] = await tx.select({ name: technologies.name }).from(technologies).where(and(
    inArray(technologies.id, previous.map(row => row.id!)),
    notExists(tx.select({ one: sql`1` }).from(components).where(eq(components.technologyId, technologies.id)))
  )).limit(1)
  if (empty) {
    throw createError({ statusCode: 409, message: `Technology '${empty.name}' would be left without any component` })
  }
}

/** An unknown team counts as none. */
async function teamId(tx: DbTransaction, name: string | null): Promise<string | null> {
  if (!name) return null
  const [team] = await tx.select({ id: teams.id }).from(teams).where(eq(teams.name, name))
  return team?.id ?? null
}

function auditFields(name: string, actor: Actor): Omit<NewAuditLog, 'operation'> {
  return { entityType: 'Technology', entityId: name, entityLabel: name, source: 'API', userId: actor.userId, realUserId: actor.realUserId }
}
