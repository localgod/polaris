import { VersionConstraintRepository } from '../repositories/version-constraint.repository'
import type {
  VersionConstraint, ViolationFilters, VersionConstraintFilters, Violation,
  CreateVersionConstraintInput, UpdateVersionConstraintInput, UpdateStatusInput, UpdateStatusResult
} from '../repositories/version-constraint.repository'
import { ViolationRepository } from '../repositories/violation.repository'
import semver from 'semver'
import { logger } from '../utils/logger'

const WARN_SEVERITIES = new Set(['critical', 'error'])

export interface ViolationResult {
  data: Violation[]
  count: number
  summary: {
    critical: number
    error: number
    warning: number
    info: number
  }
}

export class VersionConstraintService {
  private repo: VersionConstraintRepository
  private violationRepo: ViolationRepository

  constructor() {
    this.repo = new VersionConstraintRepository()
    this.violationRepo = new ViolationRepository()
  }

  async findAll(filters: VersionConstraintFilters = {}): Promise<{ data: VersionConstraint[]; count: number; total: number }> {
    const { data, total } = await this.repo.findAll(filters)
    return { data, count: data.length, total }
  }

  async getViolations(filters: ViolationFilters & { includeWaived?: boolean }): Promise<ViolationResult> {
    this.validateFilters(filters)

    const rawViolations = await this.repo.findViolations(filters)

    // Apply semver filtering — keep only components outside the allowed range
    let violations = rawViolations.filter(v => {
      if (!v.constraint.versionRange || !v.componentVersion) return false
      const coerced = semver.coerce(v.componentVersion)
      if (!coerced) return false
      return !semver.satisfies(coerced, v.constraint.versionRange)
    })

    // Waiver exclusion: version-constraint violations are only partly
    // determined by the query (semver check above happens in JS), so unlike
    // license/compliance the waiver check can't live inside a single query —
    // annotate/filter this already-computed set against tracked waivers instead.
    const naturalKeys = violations.map(v => `${v.system}|${v.componentPurl}|${v.constraint.name}`)
    const activeWaivers = await this.violationRepo.findActiveWaivedVersionConstraintKeys(naturalKeys)
    violations = violations
      .map(v => {
        const waiver = activeWaivers.get(`${v.system}|${v.componentPurl}|${v.constraint.name}`)
        return waiver ? { ...v, waiver: { id: waiver.waiverId, reason: waiver.reason, expiresAt: waiver.expiresAt } } : v
      })
      .filter(v => filters.includeWaived === true || !v.waiver)

    // Warn on the actionable severities so alerting can be built on the log
    // stream. warning/info are skipped to avoid noise on every dashboard read.
    for (const violation of violations) {
      if (!WARN_SEVERITIES.has(violation.constraint.severity)) continue
      logger.warn({
        constraintName: violation.constraint.name,
        severity: violation.constraint.severity,
        technology: violation.technology,
        component: violation.component,
        componentVersion: violation.componentVersion,
        system: violation.system,
        team: violation.team
      }, 'Version constraint violated')
    }

    return {
      data: violations,
      count: violations.length,
      summary: this.calculateSummary(violations)
    }
  }

  async findByName(name: string): Promise<VersionConstraint | null> {
    return await this.repo.findByName(name)
  }

  async delete(name: string, userId: string, realUserId?: string | null): Promise<void> {
    const exists = await this.repo.exists(name)
    if (!exists) {
      throw createError({ statusCode: 404, message: `Version constraint '${name}' not found` })
    }
    await this.repo.delete(name, userId, realUserId)
  }

  async create(input: CreateVersionConstraintInput): Promise<{ constraint: VersionConstraint; relationshipsCreated: number }> {
    const exists = await this.repo.exists(input.name)
    if (exists) {
      throw createError({ statusCode: 409, message: `Version constraint '${input.name}' already exists` })
    }

    const validSeverities = ['critical', 'error', 'warning', 'info']
    if (!validSeverities.includes(input.severity)) {
      throw createError({ statusCode: 400, message: `Invalid severity. Must be one of: ${validSeverities.join(', ')}` })
    }

    if (input.scope === 'team' && !input.subjectTeam) {
      throw createError({ statusCode: 400, message: 'Team-scoped constraints require a subjectTeam' })
    }

    if (!input.versionRange) {
      throw createError({ statusCode: 400, message: 'versionRange is required (e.g., ">=18.0.0 <20.0.0")' })
    }

    return await this.repo.create(input)
  }

  async update(name: string, input: UpdateVersionConstraintInput): Promise<VersionConstraint> {
    const exists = await this.repo.exists(name)
    if (!exists) {
      throw createError({ statusCode: 404, message: `Version constraint '${name}' not found` })
    }

    if (input.severity) {
      const validSeverities = ['critical', 'error', 'warning', 'info']
      if (!validSeverities.includes(input.severity)) {
        throw createError({ statusCode: 400, message: `Invalid severity. Must be one of: ${validSeverities.join(', ')}` })
      }
    }

    if (input.scope === 'team' && !input.subjectTeam) {
      throw createError({ statusCode: 400, message: 'Team-scoped constraints require a subjectTeam' })
    }

    return await this.repo.update(name, input)
  }

  async updateStatus(name: string, input: UpdateStatusInput, userId: string, realUserId?: string | null): Promise<UpdateStatusResult> {
    if (input.status) {
      const validStatuses = ['active', 'draft', 'archived']
      if (!validStatuses.includes(input.status)) {
        throw createError({ statusCode: 400, message: `Invalid status. Must be one of: ${validStatuses.join(', ')}` })
      }
    }
    return await this.repo.updateStatus(name, input, userId, realUserId)
  }

  private validateFilters(filters: ViolationFilters): void {
    const validSeverities = ['critical', 'error', 'warning', 'info']
    if (filters.severity && !validSeverities.includes(filters.severity)) {
      throw createError({ statusCode: 400, message: `Invalid severity level. Must be one of: ${validSeverities.join(', ')}` })
    }
  }

  private calculateSummary(violations: Violation[]) {
    return {
      critical: violations.filter(v => v.constraint.severity === 'critical').length,
      error: violations.filter(v => v.constraint.severity === 'error').length,
      warning: violations.filter(v => v.constraint.severity === 'warning').length,
      info: violations.filter(v => v.constraint.severity === 'info').length
    }
  }
}
