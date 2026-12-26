import { and, eq, isNull, sql } from 'drizzle-orm'
import { systems, teams, violations, waivers } from '../database/schema'
import { asUuid, BaseRepository, toIso } from './base.repository'
import { violationKey } from './violation.repository'

export type ViolationType = 'license' | 'compliance' | 'version-constraint'

export interface LicenseNaturalKey {
  systemName: string
  componentPurl: string
  licenseId: string
}

export interface ComplianceNaturalKey {
  teamName: string
  technologyName: string
}

export interface VersionConstraintNaturalKey {
  systemName: string
  componentPurl: string
  constraintName: string
}

export type NaturalKey = LicenseNaturalKey | ComplianceNaturalKey | VersionConstraintNaturalKey

export interface Waiver {
  id: string
  reason: string
  createdBy: string
  createdAt: string
  expiresAt: string
}

export interface WaiverForRevoke {
  id: string
  revokedAt: string | null
  violationType: string
  teamName: string | null
}


/** Names the Neo4j version reports, taken from its node labels. */
const LABELS: Record<ViolationType, string> = {
  license: 'LicenseViolation',
  compliance: 'ComplianceViolation',
  'version-constraint': 'VersionConstraintViolation'
}

export class WaiverRepository extends BaseRepository {
  async findOwningTeamForSystem(systemName: string): Promise<string | null> {
    const [row] = await this.db.select({ name: teams.name }).from(systems)
      .innerJoin(teams, eq(teams.id, systems.ownerTeamId))
      .where(eq(systems.name, systemName))
    return row?.name ?? null
  }

  /** Null unless the violation has been detected, so nobody can waive one that doesn't exist. */
  async findOwningTeamForCompliance(teamName: string, technologyName: string): Promise<string | null> {
    const [row] = await this.db.select({ teamName: violations.teamName }).from(violations)
      .where(and(eq(violations.type, 'compliance'), eq(violations.naturalKey, violationKey({ teamName, technologyName }))))
    return row?.teamName ?? null
  }

  async create(
    violationType: ViolationType,
    naturalKey: NaturalKey,
    params: { reason: string; expiresAt: string; createdBy: string; realUserId?: string | null }
  ): Promise<Waiver> {
    const key = violationKey(naturalKey)
    return await this.db.transaction(async (tx) => {
      // These may be waived before the scheduled scan has recorded them.
      if (violationType !== 'compliance') {
        await tx.insert(violations).values({ ...naturalKey, type: violationType, naturalKey: key }).onConflictDoNothing()
      }
      const [violation] = await tx.select({ id: violations.id }).from(violations)
        .where(and(eq(violations.type, violationType), eq(violations.naturalKey, key))).for('key share')
      if (!violation) {
        throw createError({ statusCode: 404, message: 'Could not find the referenced violation to waive' })
      }

      const [waiver] = await tx.insert(waivers).values({
        violationId: violation.id,
        reason: params.reason,
        createdBy: params.createdBy,
        expiresAt: new Date(params.expiresAt)
      }).returning()
      await this.auditBestEffort(tx, {
        ...auditFields(waiver!.id, params.createdBy, params.realUserId),
        operation: 'CREATE',
        changedFields: ['reason', 'expiresAt'],
        reason: params.reason
      })
      return {
        id: waiver!.id,
        reason: waiver!.reason,
        createdBy: waiver!.createdBy,
        createdAt: waiver!.createdAt.toISOString(),
        expiresAt: waiver!.expiresAt.toISOString()
      }
    })
  }

  async findForRevoke(id: string): Promise<WaiverForRevoke | null> {
    const [row] = await this.db.select({
      id: waivers.id,
      revokedAt: waivers.revokedAt,
      type: violations.type,
      complianceTeam: violations.teamName,
      owner: teams.name
    }).from(waivers)
      .innerJoin(violations, eq(violations.id, waivers.violationId))
      .leftJoin(systems, eq(systems.name, violations.systemName))
      .leftJoin(teams, eq(teams.id, systems.ownerTeamId))
      .where(eq(waivers.id, asUuid(id)))
    if (!row) return null
    return {
      id: row.id,
      revokedAt: toIso(row.revokedAt),
      violationType: LABELS[row.type],
      teamName: row.type === 'compliance' ? row.complianceTeam : row.owner
    }
  }

  async revoke(id: string, revokedBy: string, realUserId?: string | null): Promise<boolean> {
    return await this.db.transaction(async (tx) => {
      const revoked = await tx.update(waivers).set({ revokedAt: sql`now()`, revokedBy })
        .where(and(eq(waivers.id, asUuid(id)), isNull(waivers.revokedAt))).returning({ id: waivers.id })
      if (revoked.length === 0) return false
      await this.auditBestEffort(tx, { ...auditFields(id, revokedBy, realUserId), operation: 'REVOKE', changedFields: ['revokedAt'] })
      return true
    })
  }
}

function auditFields(id: string, userId: string, realUserId?: string | null) {
  return { entityType: 'Waiver', entityId: id, entityLabel: id, source: 'API', userId, realUserId }
}
