import { SystemRepository } from '../repositories/system.repository'
import { SourceRepositoryRepository } from '../repositories/source-repository.repository'
import { TeamRepository } from '../repositories/team.repository'
import type { System, CreateSystemParams, RepositoryInput, ComponentIssueRow } from '../repositories/system.repository'
import type { Repository, BusinessCriticality, SystemEnvironment } from '~~/types/api'
import { normalizeRepoUrl } from '../utils/repository'
import type { SortParams } from '../utils/sorting'
import { buildAuditChanges, buildDeleteChanges } from '../utils/audit-diff'

export interface SystemIssues {
  vulnerabilities: ComponentIssueRow[]
  licenseIssues: ComponentIssueRow[]
  healthIssues: ComponentIssueRow[]
}

export type { ComponentIssueRow }

export const VALID_CRITICALITIES = [
  'critical', 'high', 'medium', 'low'
] as const satisfies BusinessCriticality[]

export const VALID_ENVIRONMENTS = [
  'dev', 'test', 'staging', 'prod'
] as const satisfies SystemEnvironment[]

export interface CreateSystemInput {
  name: string
  domain: string
  ownerTeam: string
  businessCriticality: string
  environment: string
  repositories?: RepositoryInput[]
  userId: string
  realUserId?: string | null
}

/**
 * Service for system-related business logic
 */
export class SystemService {
  private systemRepo: SystemRepository
  private sourceRepoRepo: SourceRepositoryRepository
  private teamRepo: TeamRepository

  constructor() {
    this.systemRepo = new SystemRepository()
    this.sourceRepoRepo = new SourceRepositoryRepository()
    this.teamRepo = new TeamRepository()
  }

  /**
   * Get all systems
   * 
   * @returns Array of systems with count
   */
  async findAll(sort?: SortParams, limit = 50, offset = 0, search?: string): Promise<{ data: System[]; count: number; total: number }> {
    const { data, total } = await this.systemRepo.findAll(sort, limit, offset, search)
    return { data, count: data.length, total }
  }

  /**
   * Get a system by name
   * 
   * @param name - System name
   * @returns System or null if not found
   */
  async findByName(name: string): Promise<System | null> {
    return await this.systemRepo.findByName(name)
  }

  /**
   * Create a new system
   * 
   * Business rules:
   * - System name must be unique
   * - Business criticality must be valid (critical, high, medium, low)
   * - Environment must be valid (dev, test, staging, prod)
   * - Source code properties are derived from repositories
   * - Repository URLs are normalized
   * 
   * @param input - System creation input
   * @returns Created system name
   * @throws Error if system already exists or validation fails
   */
  async create(input: CreateSystemInput): Promise<string> {
    // Business logic: validate required fields
    if (!input.name || !input.domain || !input.ownerTeam || !input.businessCriticality || !input.environment) {
      throw createError({
        statusCode: 400,
        message: 'Missing required fields'
      })
    }

    // Business logic: validate businessCriticality
    if (!VALID_CRITICALITIES.includes(input.businessCriticality as BusinessCriticality)) {
      throw createError({
        statusCode: 422,
        message: 'Invalid business criticality value. Must be one of: critical, high, medium, low'
      })
    }

    // Business logic: validate environment
    if (!VALID_ENVIRONMENTS.includes(input.environment as SystemEnvironment)) {
      throw createError({
        statusCode: 422,
        message: 'Invalid environment value. Must be one of: dev, test, staging, prod'
      })
    }

    // Business logic: check if system already exists
    const exists = await this.systemRepo.exists(input.name)
    if (exists) {
      throw createError({
        statusCode: 409,
        message: `A system with the name '${input.name}' already exists`
      })
    }

    // Business logic: validate that the owner team exists
    const teamExists = await this.teamRepo.exists(input.ownerTeam)
    if (!teamExists) {
      throw createError({
        statusCode: 422,
        message: `Team '${input.ownerTeam}' does not exist`
      })
    }

    // Business logic: normalize repository URLs
    const repositories = (input.repositories || []).map(repo => ({
      ...repo,
      url: normalizeRepoUrl(repo.url)
    }))

    // Create the system
    const params: CreateSystemParams = {
      name: input.name,
      domain: input.domain,
      ownerTeam: input.ownerTeam,
      businessCriticality: input.businessCriticality,
      environment: input.environment,
      repositories,
      userId: input.userId,
      realUserId: input.realUserId ?? null
    }

    return await this.systemRepo.create(params)
  }

  /**
   * Partially update a system (PATCH) — only the provided fields are changed.
   *
   * Business rules:
   * - At least one field must be provided
   * - Business criticality must be valid, if provided
   * - Environment must be valid, if provided
   * - System must exist
   *
   * @param name - System name
   * @param input - Fields to update (only defined fields are applied)
   * @returns The updated system projection
   * @throws Error if validation fails or system not found
   */
  async updatePatch(name: string, input: {
    description?: string
    domain?: string
    businessCriticality?: string
    environment?: string
  }, userId: string, realUserId?: string | null): Promise<unknown> {
    if (!input.description && !input.businessCriticality && !input.environment && !input.domain) {
      throw createError({
        statusCode: 422,
        message: 'At least one field to update is required'
      })
    }

    if (input.businessCriticality && !VALID_CRITICALITIES.includes(input.businessCriticality as BusinessCriticality)) {
      throw createError({
        statusCode: 422,
        message: 'Invalid business criticality value. Must be one of: critical, high, medium, low'
      })
    }

    if (input.environment && !VALID_ENVIRONMENTS.includes(input.environment as SystemEnvironment)) {
      throw createError({
        statusCode: 422,
        message: 'Invalid environment value. Must be one of: dev, test, staging, prod'
      })
    }

    const currentProps = await this.systemRepo.getCurrentState(name)
    if (!currentProps) {
      throw createError({
        statusCode: 404,
        message: `System '${name}' not found`
      })
    }

    const setClauses: string[] = []
    const params: Record<string, unknown> = {}

    if (input.description !== undefined) {
      setClauses.push('s.description = $description')
      params.description = input.description
    }
    if (input.domain !== undefined) {
      setClauses.push('s.domain = $domain')
      params.domain = input.domain
    }
    if (input.businessCriticality !== undefined) {
      setClauses.push('s.businessCriticality = $businessCriticality')
      params.businessCriticality = input.businessCriticality
    }
    if (input.environment !== undefined) {
      setClauses.push('s.environment = $environment')
      params.environment = input.environment
    }

    const changedFields = setClauses.map(u => u.split(' = ')[0]!.replace('s.', ''))

    const incomingState: Record<string, unknown> = {}
    for (const field of changedFields) {
      incomingState[field] = params[field]
    }
    const changes = buildAuditChanges(currentProps, incomingState, changedFields)

    params.userId = userId
    params.realUserId = realUserId ?? null
    params.changes = JSON.stringify(changes)
    params.changedFields = changedFields

    const updated = await this.systemRepo.updatePatch(name, setClauses, params)
    if (!updated) {
      throw createError({
        statusCode: 404,
        message: `System '${name}' not found`
      })
    }

    return updated
  }

  /**
   * Fully replace a system (PUT) — all required fields must be provided.
   *
   * Business rules:
   * - All required fields must be provided
   * - Business criticality and environment must be valid
   * - The new owner team must exist
   * - System must exist
   *
   * @param name - System name
   * @param input - Full replacement field set
   * @returns The updated system projection
   * @throws Error if validation fails or system/team not found
   */
  async updatePut(name: string, input: {
    domain: string
    ownerTeam: string
    businessCriticality: string
    environment: string
    description?: string
  }, userId: string, realUserId?: string | null): Promise<unknown> {
    if (!input.domain || !input.ownerTeam || !input.businessCriticality || !input.environment) {
      throw createError({
        statusCode: 422,
        message: 'All required fields must be provided for full update: domain, ownerTeam, businessCriticality, environment'
      })
    }

    if (!VALID_CRITICALITIES.includes(input.businessCriticality as BusinessCriticality)) {
      throw createError({
        statusCode: 422,
        message: 'Invalid business criticality value. Must be one of: critical, high, medium, low'
      })
    }

    if (!VALID_ENVIRONMENTS.includes(input.environment as SystemEnvironment)) {
      throw createError({
        statusCode: 422,
        message: 'Invalid environment value. Must be one of: dev, test, staging, prod'
      })
    }

    const teamExists = await this.teamRepo.exists(input.ownerTeam)
    if (!teamExists) {
      throw createError({
        statusCode: 422,
        message: `Team '${input.ownerTeam}' not found`
      })
    }

    const currentProps = await this.systemRepo.getCurrentStateFull(name)
    if (!currentProps) {
      throw createError({
        statusCode: 404,
        message: `System '${name}' not found`
      })
    }

    const incomingProps: Record<string, unknown> = {
      domain: input.domain,
      ownerTeam: input.ownerTeam,
      businessCriticality: input.businessCriticality,
      environment: input.environment,
      description: input.description || null,
    }
    const allFields = ['domain', 'ownerTeam', 'businessCriticality', 'environment', 'description']
    const changes = JSON.stringify(buildAuditChanges(currentProps, incomingProps, allFields))

    const updated = await this.systemRepo.updatePut({
      name,
      domain: input.domain,
      ownerTeam: input.ownerTeam,
      businessCriticality: input.businessCriticality,
      environment: input.environment,
      description: input.description || null,
      userId,
      realUserId: realUserId ?? null,
      changes,
    })
    if (!updated) {
      throw createError({
        statusCode: 404,
        message: `System '${name}' not found`
      })
    }

    return updated
  }

  /**
   * Delete a system
   * 
   * Business rules:
   * - System must exist before deletion
   * - All relationships are automatically removed (DETACH DELETE)
   * 
   * @param name - System name
   * @throws Error if system not found
   */
  async delete(name: string, userId: string, realUserId?: string | null): Promise<void> {
    // Fetch current state to capture before-values for the audit log
    const system = await this.systemRepo.findByName(name)
    
    if (!system) {
      throw createError({
        statusCode: 404,
        message: `System '${name}' not found`
      })
    }

    const changes = buildDeleteChanges({
      name: system.name,
      domain: system.domain,
      businessCriticality: system.businessCriticality,
      environment: system.environment,
      ownerTeam: system.ownerTeam,
    })
    
    await this.systemRepo.delete(name, userId, changes, realUserId)
  }

  /**
   * Add a repository to a system
   * 
   * Business rules:
   * - System must exist
   * - Repository URL is normalized
   * - Repository name is extracted from URL if not provided
   * - Creates repository if it doesn't exist (MERGE)
   * - Links repository to system
   * 
   * @param systemName - System name
   * @param data - Repository data
   * @returns Created/updated repository
   * @throws Error if system not found
   */
  async addRepository(systemName: string, data: {
    url: string
    name?: string
  }, userId: string, realUserId?: string | null): Promise<Repository> {
    // Business logic: validate system exists
    const system = await this.systemRepo.findByName(systemName)
    if (!system) {
      throw createError({
        statusCode: 404,
        message: `System not found: ${systemName}`
      })
    }
    
    // Business logic: normalize URL
    const normalizedUrl = normalizeRepoUrl(data.url)
    
    // Business logic: extract name if not provided
    const name = data.name || this.extractRepoName(normalizedUrl)
    
    return await this.systemRepo.addRepository(systemName, normalizedUrl, name, userId, realUserId)
  }

  /**
   * Get all repositories for a system
   * 
   * Business rules:
   * - System must exist
   * 
   * @param systemName - System name
   * @returns List of repositories
   * @throws Error if system not found
   */
  async getRepositories(systemName: string): Promise<{ data: Repository[]; count: number }> {
    // Business logic: validate system exists
    const system = await this.systemRepo.findByName(systemName)
    if (!system) {
      throw createError({
        statusCode: 404,
        message: `System not found: ${systemName}`
      })
    }
    
    const repositories = await this.systemRepo.getRepositories(systemName)
    
    return {
      data: repositories,
      count: repositories.length
    }
  }

  /**
   * Get components with active issues for a system
   *
   * @param name - System name
   * @returns Categorised issue lists, or null if system not found
   */
  async getIssues(name: string): Promise<SystemIssues | null> {
    const system = await this.systemRepo.findByName(name)
    if (!system) return null
    const rows = await this.systemRepo.getIssues(name)
    return {
      vulnerabilities: rows.filter(r => r.advisories.length > 0),
      licenseIssues:   rows.filter(r => r.disallowedLicenses.length > 0),
      healthIssues:    rows.filter(r =>
        r.eolStatus === 'unsupported' || r.isDeprecated || r.maintenanceStatus === 'stale'
      ),
    }
  }

  /**
   * Extract repository name from URL
   *
   * @param url - Repository URL
   * @returns Repository name
   */
  private extractRepoName(url: string): string {
    const parts = url.split('/')
    return (parts[parts.length - 1] ?? '').replace('.git', '')
  }
}
