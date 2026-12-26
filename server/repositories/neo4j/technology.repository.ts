import { BaseRepository } from './base.repository'
import type { Record as Neo4jRecord } from 'neo4j-driver'
import type { Technology, TechnologyLifecycleSummary, TechnologyVersionLifecycle, TimeValue } from '~~/types/api'
import { buildOrderByClause, type SortParams, type SortConfig } from '../../utils/sorting'
import { buildCreateChanges } from '../../utils/audit-diff'
import { toDateString } from '../../utils/neo4j'

const technologySortConfig: SortConfig = {
  allowedFields: {
    name: 't.name',
    type: 't.type',
    domain: 't.domain',
    ownerTeam: 'team.name'
  },
  defaultOrderBy: 't.domain ASC, t.name ASC'
}

export interface UpsertApprovalParams {
  technologyName: string
  teamName: string
  time: string
  notes: string | null
  environment: string | null
  userId: string
  realUserId?: string | null
  correlationId?: string | null
}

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
  technologyApprovals?: Array<{
    team: string
    time: string | null
    environment: string | null
    approvedAt: string | null
    deprecatedAt: string | null
    eolDate: string | null
    migrationTarget: string | null
    notes: string | null
    approvedBy: string | null
    approvedByName: string | null
  }>
}

/**
 * Repository for technology-related data access
 */
export class TechnologyRepository extends BaseRepository {
  /**
   * Find all technologies with their versions and approvals
   * 
   * @returns Array of technologies
   */
  async findAll(sort?: SortParams, limit = 50, offset = 0, search?: string): Promise<{ data: Technology[]; total: number }> {
    const query = await loadQuery('technologies/find-all.cypher')
    const orderBy = buildOrderByClause(sort || {}, technologySortConfig)
    const finalQuery = injectOrderBy(query, orderBy)
    const { records } = await this.executeQuery(finalQuery, { limit, offset, search: search?.trim() || null })

    const total = records.length > 0 ? records[0]!.get('total').toNumber() : 0
    return { data: records.map(record => this.mapToTechnology(record)), total }
  }

  /**
   * Find a technology by name with detailed information
   * 
   * Includes versions, components, systems, constraints, and approvals.
   * 
   * @param name - Technology name
   * @returns Technology detail or null if not found
   */
  async findByName(name: string): Promise<TechnologyDetail | null> {
    const query = await loadQuery('technologies/find-by-name.cypher')
    const { records } = await this.executeQuery(query, { name })
    
    if (records.length === 0) {
      return null
    }
    
    return this.mapToTechnologyDetail(records[0]!)
  }

  /**
   * Get impact/blast-radius graph data for a technology: every system using
   * it, that system's owning team, and the owning team's own TIME approval
   * for this technology (never an unrelated approving team's).
   *
   * Returns null when the technology does not exist.
   * Returns an empty array when the technology exists but no system uses it.
   *
   * @param name - Technology name
   * @returns Array of per-system rows, or null if technology not found
   */
  async getGraph(name: string): Promise<TechnologyGraphRow[] | null> {
    const query = await loadQuery('technologies/graph.cypher')
    const { records } = await this.executeQuery(query, { name })

    // Zero rows → technology not found
    if (records.length === 0) return null

    // One row with systemName = null → technology exists but no system uses it
    if (records.length === 1 && records[0]!.get('systemName') === null) return []

    return records.map(record => ({
      systemName: record.get('systemName') as string,
      ownerTeamName: record.get('ownerTeamName') as string | null,
      environment: record.get('environment') as string | null,
      approved: record.get('approved') as boolean,
      time: record.get('time') as TimeValue | null,
      versions: (record.get('versions') as string[]) ?? [],
    }))
  }

  /**
   * Check if a technology exists by name
   */
  async exists(name: string): Promise<boolean> {
    const query = await loadQuery('technologies/check-exists.cypher')
    const { records } = await this.executeQuery(query, { name })
    return records.length > 0
  }

  /**
   * Create a new technology by claiming every currently-unlinked Component
   * sharing `componentName` — a Technology can never exist without at least
   * one linked Component. Zero matching (unlinked) components means zero
   * returned records, which the caller treats as "component not found."
   */
  async createFromComponent(params: CreateTechnologyFromComponentParams): Promise<string> {
    const query = await loadQuery('technologies/create-from-component.cypher')
    const changes = JSON.stringify(buildCreateChanges({
      name: params.name,
      type: params.type,
      domain: params.domain || null,
      vendor: params.vendor || null,
      componentName: params.componentName,
    }))
    const { records } = await this.executeQuery(query, {
      name: params.name,
      type: params.type,
      domain: params.domain || null,
      vendor: params.vendor || null,
      ownerTeam: params.ownerTeam || null,
      componentName: params.componentName,
      componentGroup: params.componentGroup ?? null,
      componentPackageManager: params.componentPackageManager ?? null,
    })

    if (records.length === 0) {
      throw createError({ statusCode: 404, message: `No unlinked component matching '${params.componentName}' (with the given group/package manager) was found` })
    }

    const name = records[0]!.get('name')

    await this.attachAuditLogBestEffort('technologies/attach-audit-log.cypher', {
      name,
      operation: 'CREATE',
      changedFields: ['name', 'type', 'domain', 'vendor', 'componentName'],
      changes,
      userId: params.userId,
      realUserId: params.realUserId ?? null
    })

    return name
  }

  /**
   * Find the owner team of a technology
   */
  async findOwnerTeam(name: string): Promise<{ name: string; ownerTeam: string | null } | null> {
    const query = await loadQuery('technologies/find-owner-team.cypher')
    const { records } = await this.executeQuery(query, { name })

    if (records.length === 0) {
      return null
    }

    return {
      name: records[0]!.get('name'),
      ownerTeam: records[0]!.get('ownerTeam')
    }
  }

  /**
   * Find all technologies with their team approvals for the radar view.
   *
   * Returns a lightweight projection — no versions, components, or constraints.
   */
  async findForRadar(): Promise<Array<{
    name: string
    type: string | null
    domain: string | null
    policyTime: string | null
    policyId: string | null
  }>> {
    const query = await loadQuery('technologies/find-for-radar.cypher')
    const { records } = await this.executeQuery(query, {})
    return records.map(record => ({
      name: record.get('name') as string,
      type: record.get('type') as string | null,
      domain: record.get('domain') as string | null,
      policyTime: record.get('policyTime') as string | null,
      policyId: record.get('policyId') as string | null,
    }))
  }

  async update(params: UpdateTechnologyParams & { changes: Record<string, { before: unknown; after: unknown }> }): Promise<string> {
    const query = await loadQuery('technologies/update.cypher')
    const { records } = await this.executeQuery(query, params)
    if (records.length === 0) {
      throw createError({ statusCode: 404, message: `Technology '${params.name}' not found` })
    }
    const name = records[0]!.get('name')

    await this.attachAuditLogBestEffort('technologies/attach-audit-log.cypher', {
      name,
      operation: 'UPDATE',
      changedFields: ['type', 'domain', 'vendor', 'ownerTeam', 'lastReviewed'],
      changes: JSON.stringify(params.changes),
      userId: params.userId,
      realUserId: params.realUserId ?? null
    })

    return name
  }

  /**
   * The audit-log attach must happen BEFORE the delete — once the
   * Technology node is gone there's nothing left to link an :AUDITS
   * relationship to. Still best-effort: a failure here is logged and the
   * delete proceeds regardless.
   */
  async delete(name: string, userId: string, changes: Record<string, { before: unknown; after: unknown }>, realUserId?: string | null): Promise<void> {
    await this.attachAuditLogBestEffort('technologies/attach-audit-log.cypher', {
      name,
      operation: 'DELETE',
      changedFields: [],
      changes: JSON.stringify(changes),
      userId,
      realUserId: realUserId ?? null
    })

    const query = await loadQuery('technologies/delete.cypher')
    await this.executeQuery(query, { name })
  }

  /**
   * Map Neo4j record to Technology domain object
   */
  private mapToTechnology(record: Neo4jRecord): Technology & { approvals: unknown[] } {
    return {
      name: record.get('name'),
      type: record.get('type'),
      domain: record.get('domain'),
      vendor: record.get('vendor'),
      lastReviewed: record.get('lastReviewed')?.toString(),
      stewardTeamName: record.get('stewardTeamName'),
      componentCount: record.get('componentCount').toInt(),
      constraintCount: record.get('constraintCount').toInt(),
      versions: record.get('versions').filter((v: string) => v),
      approvals: record.get('approvals').filter((a: { team?: string }) => a.team)
    }
  }

  /**
   * Link a component to a technology via IS_VERSION_OF
   */
  async linkComponent(params: { technologyName: string; componentName: string; componentVersion: string; componentGroup?: string | null; componentPackageManager?: string | null; userId: string; realUserId?: string | null }): Promise<{ technologyName: string; componentName: string; componentVersion: string }> {
    const query = await loadQuery('technologies/link-component.cypher')
    const { records } = await this.executeQuery(query, {
      ...params,
      componentGroup: params.componentGroup ?? null,
      componentPackageManager: params.componentPackageManager ?? null,
      realUserId: params.realUserId ?? null
    })

    if (records.length === 0) {
      throw new Error('Failed to link component — technology or component not found')
    }

    return {
      technologyName: records[0]!.get('technologyName'),
      componentName: records[0]!.get('componentName'),
      componentVersion: records[0]!.get('componentVersion')
    }
  }

  /**
   * Link a component to a technology via IS_VERSION_OF, matched by PURL.
   *
   * Returns the affected system names so the caller can refresh Team→Technology usage.
   */
  async linkComponentByPurl(params: { technologyName: string; purl: string; userId: string; realUserId?: string | null }): Promise<{ technologyName: string; name: string; purl: string; affectedSystems: string[] }> {
    const query = await loadQuery('technologies/link-component-by-purl.cypher')
    const { records } = await this.executeQuery(query, { ...params, realUserId: params.realUserId ?? null })

    if (records.length === 0) {
      throw createError({ statusCode: 404, message: `Component with purl '${params.purl}' not found` })
    }

    return {
      technologyName: records[0]!.get('technologyName'),
      name: records[0]!.get('name'),
      purl: records[0]!.get('purl'),
      affectedSystems: (records[0]!.get('affectedSystems') as string[]).filter(Boolean)
    }
  }

  async linkComponentsByName(params: { technologyName: string; componentName: string; componentGroup?: string | null; componentPackageManager?: string | null; userId: string; realUserId?: string | null }): Promise<{ technologyName: string; name: string; count: number; affectedSystems: string[] }> {
    const query = await loadQuery('technologies/link-components-by-name.cypher')
    const { records } = await this.executeQuery(query, {
      ...params,
      componentGroup: params.componentGroup ?? null,
      componentPackageManager: params.componentPackageManager ?? null,
      realUserId: params.realUserId ?? null
    })

    if (records.length === 0) {
      throw createError({ statusCode: 404, message: `No components matching '${params.componentName}' (with the given group/package manager) found that aren't already linked to '${params.technologyName}'` })
    }

    return {
      technologyName: records[0]!.get('technologyName'),
      name: records[0]!.get('name'),
      count: records[0]!.get('count').toNumber(),
      affectedSystems: (records[0]!.get('affectedSystems') as string[]).filter(Boolean)
    }
  }

  /**
   * Create or update a team's APPROVES relationship on a technology
   */
  /**
   * Fetch the existing APPROVES relationship for a team→technology pair, if any.
   */
  async findExistingApproval(technologyName: string, teamName: string, environment: string | null): Promise<{ time: string | null; notes: string | null } | null> {
    const query = await loadQuery('technologies/find-existing-approval.cypher')
    const { records } = await this.executeQuery(query, { technologyName, teamName, environment })

    if (records.length === 0) return null
    return {
      time: records[0]!.get('time') ?? null,
      notes: records[0]!.get('notes') ?? null,
    }
  }

  async upsertApproval(params: UpsertApprovalParams & { changes: Record<string, { before: unknown; after: unknown }> }): Promise<{ time: string; team: string }> {
    const query = await loadQuery('technologies/upsert-approval.cypher')
    const { records } = await this.executeQuery(query, {
      ...params,
      approvedBy: params.userId,
      changes: JSON.stringify(params.changes),
      correlationId: params.correlationId ?? null
    })

    if (records.length === 0) {
      throw new Error('Failed to set approval — technology or team not found')
    }

    return {
      time: records[0]!.get('time'),
      team: records[0]!.get('team')
    }
  }


  /**
   * Map Neo4j record to TechnologyDetail domain object
   */
  private mapToTechnologyDetail(record: Neo4jRecord): TechnologyDetail & { approvals: unknown[] } {
    const versions = record.get('versions').filter((v: { version?: string }) => v.version).map((v: { releaseDate?: unknown; eolDate?: unknown }) => ({
      ...v,
      releaseDate: toDateString(v.releaseDate),
      eolDate: toDateString(v.eolDate)
    }))

    const technologyApprovals = record.get('technologyApprovals').filter((a: { team?: string }) => a.team).map((a: { approvedAt?: unknown; deprecatedAt?: unknown; eolDate?: unknown }) => ({
      ...a,
      approvedAt: toDateString(a.approvedAt),
      deprecatedAt: toDateString(a.deprecatedAt),
      eolDate: toDateString(a.eolDate)
    }))

    const components = record.get('components').filter((c: { name?: string }) => c.name)

    return {
      name: record.get('name'),
      type: record.get('type'),
      domain: record.get('domain'),
      vendor: record.get('vendor'),
      lastReviewed: record.get('lastReviewed')?.toString(),
      stewardTeamName: record.get('stewardTeamName'),
      stewardTeamEmail: record.get('stewardTeamEmail'),
      versions,
      approvals: [],
      components,
      systems: this.deriveSystemsFromComponents(components),
      constraints: record.get('constraints').filter((c: { name?: string }) => c.name),
      technologyApprovals,
      lifecycleSummary: undefined,
      versionLifecycles: undefined
    }
  }

  /**
   * Derive the technology-wide system list from per-component usage instead
   * of querying it separately — every system using any version of this
   * technology already appears in at least one component's `systems` list,
   * so this avoids a second graph traversal over the same USES edges.
   */
  private deriveSystemsFromComponents(components: TechnologyDetail['components']): Array<{ name: string; isDirect: boolean }> {
    const isDirectByName = new Map<string, boolean>()
    for (const component of components ?? []) {
      for (const system of component.systems) {
        isDirectByName.set(system.name, (isDirectByName.get(system.name) ?? false) || system.isDirect)
      }
    }
    return [...isDirectByName.entries()].map(([name, isDirect]) => ({ name, isDirect }))
  }
}
