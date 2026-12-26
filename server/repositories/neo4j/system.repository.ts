import { BaseRepository } from './base.repository'
import type { Record as Neo4jRecord } from 'neo4j-driver'
import type { BusinessCriticality, Repository, SystemEnvironment } from '~~/types/api'
import { buildOrderByClause, type SortParams, type SortConfig } from '../../utils/sorting'
import { injectWhereConditions, injectPlaceholder, loadQuery } from '../../utils/query-loader'
import { buildCreateChanges } from '../../utils/audit-diff'

const systemSortConfig: SortConfig = {
  allowedFields: {
    name: 's.name',
    businessCriticality: 's.businessCriticality',
    environment: 's.environment',
    ownerTeam: 'team.name',
    componentCount: 'componentCount',
    repositoryCount: 'repositoryCount'
  },
  defaultOrderBy: 's.businessCriticality DESC, s.name ASC'
}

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


/**
 * Repository for system-related data access
 */
export class SystemRepository extends BaseRepository {
  /**
   * Find all systems with their metadata and counts
   * 
   * Results are ordered by business criticality (critical first) then by name.
   * 
   * @returns Array of systems
   */
  async findAll(sort?: SortParams, limit = 50, offset = 0, search?: string): Promise<{ data: System[]; total: number }> {
    const [dataQuery, countQuery] = await Promise.all([
      loadQuery('systems/find-all.cypher'),
      loadQuery('systems/count.cypher')
    ])
    const orderBy = buildOrderByClause(sort || {}, systemSortConfig)
    const conditions = search ? [`toLower(s.name) CONTAINS toLower($search)`] : []

    const finalDataQuery = injectOrderBy(injectWhereConditions(dataQuery, conditions), orderBy)
    const finalCountQuery = injectWhereConditions(countQuery, conditions)

    const params: Record<string, unknown> = { limit, offset }
    if (search) params.search = search
    const countParams: Record<string, unknown> = search ? { search } : {}

    const [{ records }, { records: countRecords }] = await Promise.all([
      this.executeQuery(finalDataQuery, params),
      this.executeQuery(finalCountQuery, countParams)
    ])

    const total = countRecords[0]?.get('total')?.toNumber() ?? 0
    return { data: records.map(record => this.mapToSystem(record)), total }
  }

  /**
   * Find a system by name
   * 
   * @param name - System name
   * @returns System or null if not found
   */
  async findByName(name: string): Promise<System | null> {
    const query = await loadQuery('systems/find-by-name.cypher')
    const { records } = await this.executeQuery(query, { name })
    
    if (records.length === 0) {
      return null
    }
    
    return this.mapToSystemDetail(records[0]!)
  }

  /**
   * Find a system by repository URL
   * 
   * Searches for a system that has a HAS_SOURCE_IN relationship
   * to a repository with the given URL.
   * 
   * @param url - Repository URL (should be normalized)
   * @returns System name or null if not found
   */
  async findByRepositoryUrl(url: string): Promise<{ name: string } | null> {
    const query = await loadQuery('systems/find-by-repository-url.cypher')
    const { records } = await this.executeQuery(query, { url })
    
    if (records.length === 0) {
      return null
    }
    
    return { name: records[0]!.get('name') }
  }

  /**
   * Check if a system exists
   * 
   * @param name - System name
   * @returns True if system exists
   */
  async exists(name: string): Promise<boolean> {
    const query = await loadQuery('systems/check-exists.cypher')
    const { records } = await this.executeQuery(query, { name })
    
    return records.length > 0
  }

  /**
   * Create a new system with optional repositories
   * 
   * @param params - System creation parameters
   * @returns Created system name
   */
  async create(params: CreateSystemParams): Promise<string> {
    const query = await loadQuery('systems/create.cypher')
    const changes = JSON.stringify(buildCreateChanges({
      name: params.name,
      domain: params.domain,
      businessCriticality: params.businessCriticality,
      environment: params.environment,
    }))
    const { records } = await this.executeQuery(query, { ...params, realUserId: params.realUserId ?? null })

    if (records.length === 0) {
      throw new Error('Failed to create system')
    }

    const name = records[0]!.get('name')

    await this.attachAuditLogBestEffort('systems/attach-audit-log.cypher', {
      name,
      operation: 'CREATE',
      entityLabel: name,
      changedFields: ['name', 'domain', 'businessCriticality', 'environment'],
      changes,
      userId: params.userId,
      realUserId: params.realUserId ?? null
    })

    return name
  }

  /**
   * Delete a system and all its relationships
   *
   * The audit-log attach must happen BEFORE the delete — once the System
   * node is gone there's nothing left to link an :AUDITS relationship to.
   * It's still best-effort: a failure here is logged and the delete proceeds
   * regardless (see BaseRepository.attachAuditLogBestEffort).
   *
   * @param name - System name
   */
  async delete(name: string, userId: string, changes: Record<string, { before: unknown; after: unknown }>, realUserId?: string | null): Promise<void> {
    await this.attachAuditLogBestEffort('systems/attach-audit-log.cypher', {
      name,
      operation: 'DELETE',
      entityLabel: name,
      changedFields: [],
      changes: JSON.stringify(changes),
      userId,
      realUserId: realUserId ?? null
    })

    const query = await loadQuery('systems/delete.cypher')
    await this.executeQuery(query, { name })
  }

  /**
   * Add a repository to a system using MERGE
   *
   * @param systemName - System name
   * @param url - Normalized repository URL
   * @param name - Repository name
   * @returns Created/updated repository
   */
  async addRepository(systemName: string, url: string, name: string, userId: string, realUserId?: string | null): Promise<Repository> {
    const query = await loadQuery('systems/add-repository.cypher')
    const { records } = await this.executeQuery(query, { systemName, url, name })

    if (records.length === 0) {
      throw new Error('Failed to add repository')
    }

    await this.attachAuditLogBestEffort('systems/attach-audit-log.cypher', {
      name: systemName,
      operation: 'ADD_REPOSITORY',
      entityLabel: `${systemName} <- ${url}`,
      changedFields: ['repositories'],
      changes: null,
      userId,
      realUserId: realUserId ?? null
    })

    const record = records[0]!
    return {
      url: record.get('url'),
      name: record.get('name'),
      createdAt: record.get('createdAt')?.toString() || null,
      updatedAt: record.get('updatedAt')?.toString() || null,
      lastSbomScanAt: record.get('lastSbomScanAt')?.toString() || null,
      systemCount: 1
    }
  }

  /**
   * Get graph data for a system: all components and their technology links.
   *
   * Returns null when the system does not exist.
   * Returns an empty array when the system exists but has no components.
   *
   * @param name - System name
   * @returns Array of component rows with technology info, or null if system not found
   */
  async getGraph(name: string): Promise<GraphComponentRow[] | null> {
    const query = await loadQuery('systems/graph.cypher')
    const { records } = await this.executeQuery(query, { name })

    // Zero rows → system not found
    if (records.length === 0) return null

    // One row with c.name = null → system exists but has no components
    if (records.length === 1 && records[0]!.get('name') === null) return []

    return records.map(record => ({
      systemName: record.get('systemName') as string,
      name: record.get('name') as string | null,
      version: record.get('version') as string | null,
      packageManager: record.get('packageManager') as string | null,
      purl: record.get('purl') as string | null,
      cpe: record.get('cpe') as string | null,
      type: record.get('type') as string | null,
      group: record.get('group') as string | null,
      scope: record.get('scope') as string | null,
      description: record.get('description') as string | null,
      licenses: (record.get('licenses') as Array<{ id?: string; name?: string; allowed?: boolean }>) ?? [],
      technologyName: record.get('technologyName') as string | null,
      direct: (record.get('direct') as boolean) ?? false,
      dependsOnPurls: (record.get('dependsOnPurls') as string[]) ?? [],
    }))
  }

  /**
   * Get components with active issues (vulnerabilities, disallowed licenses, health flags)
   *
   * Returns an empty array when the system exists but has no issues.
   * System-not-found must be checked by the caller before invoking this method.
   *
   * @param name - System name
   * @returns Array of component issue rows
   */
  async getIssues(name: string): Promise<ComponentIssueRow[]> {
    const query = await loadQuery('systems/issues.cypher')
    const { records } = await this.executeQuery(query, { name })
    return records.map(record => ({
      componentName: record.get('componentName') as string,
      componentVersion: record.get('componentVersion') as string | null,
      componentPurl: record.get('componentPurl') as string | null,
      isDirect: (record.get('isDirect') as boolean) ?? false,
      advisories: (record.get('advisories') as ComponentIssueRow['advisories']) ?? [],
      disallowedLicenses: (record.get('disallowedLicenses') as ComponentIssueRow['disallowedLicenses']) ?? [],
      eolStatus: record.get('eolStatus') as string | null,
      eolDate: record.get('eolDate') as string | null,
      isDeprecated: (record.get('isDeprecated') as boolean) ?? false,
      maintenanceStatus: record.get('maintenanceStatus') as string | null,
    }))
  }

  /**
   * Get raw signals for the compliance scorecard: SBOM freshness, TIME
   * classification of used technologies, and disallowed-license usage.
   *
   * System-not-found must be checked by the caller before invoking this method.
   *
   * @param name - System name
   * @returns Raw scorecard signals
   */
  async getScorecardRaw(name: string): Promise<SystemScorecardRaw> {
    const query = await loadQuery('systems/scorecard.cypher')
    const { records } = await this.executeQuery(query, { name })
    const record = records[0]!
    return {
      lastSbomScanAt: record.get('lastSbomScanAt')?.toString() || null,
      usedTechnologyCount: record.get('usedTechnologyCount')?.toNumber() || 0,
      unclassifiedCount: record.get('unclassifiedCount')?.toNumber() || 0,
      eliminateCount: record.get('eliminateCount')?.toNumber() || 0,
      licenseViolationCount: record.get('licenseViolationCount')?.toNumber() || 0,
    }
  }

  /**
   * Get a system's current mutable properties, for diffing against an
   * incoming PATCH body.
   *
   * @param name - System name
   * @returns Current properties, or null if the system does not exist
   */
  async getCurrentState(name: string): Promise<Record<string, unknown> | null> {
    const query = await loadQuery('systems/get-current-state.cypher')
    const { records } = await this.executeQuery(query, { name })
    if (records.length === 0) return null
    return records[0]!.get('props')
  }

  /**
   * Get a system's current mutable properties (including ownerTeam), for
   * diffing against an incoming PUT (full-replacement) body.
   *
   * @param name - System name
   * @returns Current properties, or null if the system does not exist
   */
  async getCurrentStateFull(name: string): Promise<Record<string, unknown> | null> {
    const query = await loadQuery('systems/get-current-state-full.cypher')
    const { records } = await this.executeQuery(query, { name })
    if (records.length === 0) return null
    return records[0]!.get('props')
  }

  /**
   * Apply a partial update (PATCH) to a system.
   *
   * @param name - System name
   * @param setClauses - Cypher SET assignments for only the fields being updated (e.g. ['s.domain = $domain'])
   * @param params - Query parameters, including $name and one entry per field in setClauses
   * @returns The updated system projection, or null if the system does not exist
   */
  async updatePatch(name: string, setClauses: string[], params: Record<string, unknown>): Promise<unknown | null> {
    const query = injectPlaceholder(
      await loadQuery('systems/update-patch.cypher'),
      'SET_CLAUSES', setClauses.join(', ')
    )
    const { records } = await this.executeQuery(query, { name, ...params })
    if (records.length === 0) return null

    await this.attachAuditLogBestEffort('systems/attach-audit-log.cypher', {
      name,
      operation: 'UPDATE',
      entityLabel: name,
      changedFields: params.changedFields,
      changes: params.changes,
      userId: params.userId,
      realUserId: (params.realUserId as string | null | undefined) ?? null
    })

    return records[0]!.get('system')
  }

  /**
   * Replace all mutable fields of a system (PUT), including reassigning
   * its owner team.
   *
   * @param params - Full replacement field set plus audit metadata
   * @returns The updated system projection, or null if the system does not exist
   */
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
    const query = await loadQuery('systems/update-put.cypher')
    const { records } = await this.executeQuery(query, params)
    if (records.length === 0) return null

    await this.attachAuditLogBestEffort('systems/attach-audit-log.cypher', {
      name: params.name,
      operation: 'UPDATE',
      entityLabel: params.name,
      changedFields: ['domain', 'ownerTeam', 'businessCriticality', 'environment', 'description'],
      changes: params.changes,
      userId: params.userId,
      realUserId: params.realUserId ?? null
    })

    return records[0]!.get('system')
  }

  /**
   * Get all repositories linked to a system
   *
   * @param systemName - System name
   * @returns Array of repositories
   */
  async getRepositories(systemName: string): Promise<Repository[]> {
    const query = await loadQuery('systems/get-repositories.cypher')
    const { records } = await this.executeQuery(query, { systemName })

    return records.map(record => ({
      url: record.get('url'),
      name: record.get('name'),
      createdAt: record.get('createdAt')?.toString() || null,
      updatedAt: record.get('updatedAt')?.toString() || null,
      lastSbomScanAt: record.get('lastSbomScanAt')?.toString() || null,
      systemCount: 1
    }))
  }

  /**
   * Map Neo4j record to System domain object (list view)
   */
  private mapToSystem(record: Neo4jRecord): System {
    return {
      name: record.get('name'),
      domain: record.get('domain'),
      ownerTeam: record.get('ownerTeam'),
      businessCriticality: record.get('businessCriticality'),
      environment: record.get('environment'),
      componentCount: record.get('componentCount').toNumber(),
      repositoryCount: record.get('repositoryCount').toNumber()
    }
  }

  /**
   * Map Neo4j record to System domain object (detail view)
   */
  private mapToSystemDetail(record: Neo4jRecord): System {
    const system = record.get('system')
    
    // Convert Neo4j Integer objects to regular numbers
    if (system.componentCount && typeof system.componentCount === 'object' && 'low' in system.componentCount) {
      system.componentCount = system.componentCount.toNumber ? system.componentCount.toNumber() : system.componentCount.low
    }
    if (system.repositoryCount && typeof system.repositoryCount === 'object' && 'low' in system.repositoryCount) {
      system.repositoryCount = system.repositoryCount.toNumber ? system.repositoryCount.toNumber() : system.repositoryCount.low
    }
    // Convert Neo4j DateTime to ISO string
    if (system.lastSbomScanAt && typeof system.lastSbomScanAt === 'object' && 'toString' in system.lastSbomScanAt) {
      system.lastSbomScanAt = system.lastSbomScanAt.toString()
    }
    
    return system
  }
}
