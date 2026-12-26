import { and, eq, gt, isNull, lt, sql } from 'drizzle-orm'
import { violations, waivers } from '../database/schema'
import type { NaturalKey, ViolationType } from './waiver.repository'
import { chunk, BaseRepository } from './base.repository'

export interface LicenseViolationKey {
  systemName: string
  componentPurl: string
  licenseId: string
}

export interface ComplianceViolationKey {
  teamName: string
  technologyName: string
}

export interface VersionConstraintViolationKey {
  systemName: string
  componentPurl: string
  constraintName: string
}

export interface ReconcileResult {
  touched: number
  resolved: number
}

export interface ActiveWaiver {
  naturalKey: string
  waiverId: string
  reason: string
  expiresAt: string
}


/** The key other queries use to find a violation's waiver, see governance-sql.ts. */
export function violationKey(key: NaturalKey): string {
  if ('teamName' in key) return `${key.teamName}|${key.technologyName}`
  return `${key.systemName}|${key.componentPurl}|${'licenseId' in key ? key.licenseId : key.constraintName}`
}

export class ViolationRepository extends BaseRepository {
  async reconcileLicenseViolations(found: LicenseViolationKey[], runStartedAt: string): Promise<ReconcileResult> {
    return await this.reconcile('license', found, runStartedAt)
  }

  async reconcileComplianceViolations(found: ComplianceViolationKey[], runStartedAt: string): Promise<ReconcileResult> {
    return await this.reconcile('compliance', found, runStartedAt)
  }

  async reconcileVersionConstraintViolations(found: VersionConstraintViolationKey[], runStartedAt: string): Promise<ReconcileResult> {
    return await this.reconcile('version-constraint', found, runStartedAt)
  }

  async findActiveWaivedVersionConstraintKeys(naturalKeys: string[]): Promise<Map<string, ActiveWaiver>> {
    if (naturalKeys.length === 0) return new Map()
    const rows = await this.db.select({
      naturalKey: violations.naturalKey, waiverId: waivers.id, reason: waivers.reason, expiresAt: waivers.expiresAt
    }).from(waivers)
      .innerJoin(violations, eq(violations.id, waivers.violationId))
      .where(and(
        eq(violations.type, 'version-constraint'),
        sql`${violations.naturalKey} = any(${sql.param(naturalKeys)}::text[])`,
        isNull(waivers.revokedAt),
        gt(waivers.expiresAt, sql`now()`)
      ))
      .orderBy(waivers.expiresAt)
    return new Map(rows.map(row => [row.naturalKey, { ...row, expiresAt: row.expiresAt.toISOString() }]))
  }

  /** Open what was found, reopen what came back, and resolve everything else. */
  private async reconcile(type: ViolationType, found: NaturalKey[], runStartedAt: string): Promise<ReconcileResult> {
    const seenAt = new Date(runStartedAt)
    const byKey = new Map(found.map(key => [violationKey(key), key]))
    const rows = [...byKey].sort(([a], [b]) => (a < b ? -1 : 1)).map(([naturalKey, key]) => ({
      ...key, type, naturalKey, firstDetectedAt: seenAt, lastSeenAt: seenAt
    }))

    return await this.db.transaction(async (tx) => {
      for (const batch of chunk(rows)) {
        await tx.insert(violations).values(batch).onConflictDoUpdate({
          target: [violations.type, violations.naturalKey],
          set: { lastSeenAt: seenAt, status: 'open', resolvedAt: null }
        })
      }
      const resolved = await tx.update(violations).set({ status: 'resolved', resolvedAt: seenAt })
        .where(and(eq(violations.type, type), eq(violations.status, 'open'), lt(violations.lastSeenAt, seenAt)))
        .returning({ id: violations.id })
      return { touched: rows.length, resolved: resolved.length }
    })
  }
}
