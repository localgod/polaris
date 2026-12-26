import { and, desc, eq, gt, isNull, lte, ne, or, sql } from 'drizzle-orm'
import { auditLogs, policyExceptions, policyReviewQueue, technologies, technologyPolicies } from '../database/schema'
import type { DbTransaction } from '../utils/db'
import type { PolicyException, PolicyResolution, TechnologyPolicy, TimeValue } from '~~/types/api'
import { asUuid, BaseRepository, toIso, type NewAuditLog } from './base.repository'
import { activeException } from './governance-sql'

export interface UpsertPolicyParams {
  technologyName: string
  time: string
  rationale: string | null
  migrationTarget: string | null
  effectiveDate: string | null
  expiryDate: string | null
  userId: string
  userName: string | null
  realUserId: string | null
  correlationId: string | null
  changes: string
}

export interface CreateExceptionParams {
  technologyName: string
  time: string
  reason: string
  approver: string
  scope: string
  scopeName: string
  environment: string | null
  effectiveDate: string
  expiresAt: string
  userId: string
  realUserId: string | null
  correlationId: string | null
  changes: string
}

export interface ReviewQueueItem {
  id: string
  technologyName: string
  conflictingValues: string[]
  reviewedAt: string | null
  createdAt: string
  technologyExists: boolean
}

export interface ResolvePolicyParams {
  technologyName: string
  teamName: string | null
  systemName: string | null
  environment: string | null
}


type PolicyRow = typeof technologyPolicies.$inferSelect
type Actor = { userId: string; realUserId: string | null; correlationId: string | null }

/** Audit entries here are not best-effort: a policy change is never stored without one. */
export class PolicyRepository extends BaseRepository {
  async findActive(technologyName: string): Promise<TechnologyPolicy | null> {
    const [found] = await this.db.select({ policy: technologyPolicies }).from(technologyPolicies)
      .innerJoin(technologies, eq(technologies.id, technologyPolicies.technologyId))
      .where(and(eq(technologies.name, technologyName), eq(technologyPolicies.status, 'active')))
    if (!found) return null

    const exceptions = await this.db.select().from(policyExceptions).where(and(
      eq(policyExceptions.policyId, found.policy.id),
      isNull(policyExceptions.revokedAt),
      gt(policyExceptions.expiresAt, sql`now()`),
      or(isNull(policyExceptions.effectiveDate), lte(policyExceptions.effectiveDate, sql`now()`))
    )).orderBy(policyExceptions.createdAt, policyExceptions.id)
    return { ...toPolicy(found.policy), exceptions: exceptions.map(toException) }
  }

  async findHistory(technologyName: string): Promise<TechnologyPolicy[]> {
    const rows = await this.db.select({ policy: technologyPolicies }).from(technologyPolicies)
      .innerJoin(technologies, eq(technologies.id, technologyPolicies.technologyId))
      .where(eq(technologies.name, technologyName))
      .orderBy(desc(technologyPolicies.createdAt), technologyPolicies.id)
    return rows.map(row => toPolicy(row.policy))
  }

  /** Create the technology's draft policy, or change the draft it already has. */
  async upsert(params: UpsertPolicyParams): Promise<TechnologyPolicy> {
    return await this.db.transaction(async (tx) => {
      const [technology] = await tx.select().from(technologies)
        .where(eq(technologies.name, params.technologyName)).for('update')
      if (!technology) throw new Error(`Failed to upsert policy — technology '${params.technologyName}' not found`)

      const values = {
        time: params.time,
        rationale: params.rationale,
        migrationTarget: params.migrationTarget,
        effectiveDate: toDate(params.effectiveDate),
        expiryDate: toDate(params.expiryDate)
      }
      const [changed] = await tx.update(technologyPolicies).set({ ...values, updatedAt: sql`now()` })
        .where(and(eq(technologyPolicies.technologyId, technology.id), eq(technologyPolicies.status, 'draft')))
        .returning()
      const policy = changed ?? (await tx.insert(technologyPolicies).values({
        ...values, technologyId: technology.id, status: 'draft', createdBy: params.userId, createdByName: params.userName
      }).returning())[0]!

      await audit(tx, params, {
        operation: changed ? 'UPDATE' : 'CREATE',
        entityType: 'TechnologyPolicy',
        entityId: technology.name,
        entityLabel: `${technology.name} policy (${params.time})`,
        changedFields: ['time', 'rationale', 'migrationTarget', 'effectiveDate', 'expiryDate'],
        changes: JSON.parse(params.changes)
      })
      return toPolicy(policy)
    })
  }

  /** Make a draft the active policy, archiving the one it replaces. */
  async activate(policyId: string, userId: string, realUserId: string | null, correlationId: string | null): Promise<TechnologyPolicy> {
    return await this.db.transaction(async (tx) => {
      const technology = await lockTechnologyOf(tx, policyId)
      if (technology) {
        await tx.update(technologyPolicies).set({ status: 'archived', updatedAt: sql`now()` })
          .where(and(
            eq(technologyPolicies.technologyId, technology.id),
            eq(technologyPolicies.status, 'active'),
            ne(technologyPolicies.id, policyId)
          ))
      }
      const [policy] = await tx.update(technologyPolicies).set({ status: 'active', updatedAt: sql`now()` })
        .where(and(eq(technologyPolicies.id, asUuid(policyId)), eq(technologyPolicies.status, 'draft'))).returning()
      // Rolls back the archiving above.
      if (!technology || !policy) throw new Error(`Policy '${policyId}' not found or not in draft status`)

      await audit(tx, { userId, realUserId, correlationId }, {
        operation: 'UPDATE',
        entityType: 'TechnologyPolicy',
        entityId: technology.name,
        entityLabel: `${technology.name} policy activated (${policy.time})`,
        changedFields: ['status'],
        changes: { status: { before: 'draft', after: 'active' } }
      })
      return toPolicy(policy)
    })
  }

  async archive(policyId: string, userId: string, realUserId: string | null, correlationId: string | null): Promise<TechnologyPolicy> {
    return await this.db.transaction(async (tx) => {
      const technology = await lockTechnologyOf(tx, policyId)
      const [before] = await tx.select().from(technologyPolicies)
        .where(and(eq(technologyPolicies.id, asUuid(policyId)), ne(technologyPolicies.status, 'archived')))
      if (!technology || !before) throw new Error(`Policy '${policyId}' not found or already archived`)

      const [policy] = await tx.update(technologyPolicies).set({ status: 'archived', updatedAt: sql`now()` })
        .where(eq(technologyPolicies.id, before.id)).returning()
      await audit(tx, { userId, realUserId, correlationId }, {
        operation: 'UPDATE',
        entityType: 'TechnologyPolicy',
        entityId: technology.name,
        entityLabel: `${technology.name} policy archived`,
        changedFields: ['status'],
        changes: { status: { before: before.status, after: 'archived' } }
      })
      return toPolicy(policy!)
    })
  }

  /** A system's exception wins over its team's, which wins over the organization's policy. */
  async resolve(params: ResolvePolicyParams): Promise<PolicyResolution> {
    const exceptionFor = (scope: 'team' | 'system', name: string | null) => activeException({
      policyId: sql`p.id`, scope, scopeName: sql`${name}::text`, environment: sql`${params.environment}::text`
    })
    const [row] = await this.db.execute<{ policy_id: string; policy_time: string; exception_id: string | null; exception_time: string | null }>(sql`
      select p.id as policy_id, p.time as policy_time,
        coalesce(s.id, t.id) as exception_id, coalesce(s.time, t.time) as exception_time
      from technology_policies p
      join technologies tech on tech.id = p.technology_id
      left join lateral ${exceptionFor('system', params.systemName)} s on true
      left join lateral ${exceptionFor('team', params.teamName)} t on true
      where tech.name = ${params.technologyName} and p.status = 'active'
    `)
    if (!row) return { time: 'unclassified', source: 'unclassified', policyId: null, exceptionId: null }
    return {
      time: (row.exception_time ?? row.policy_time) as TimeValue,
      source: row.exception_id ? 'exception' : 'policy',
      policyId: row.policy_id,
      exceptionId: row.exception_id
    }
  }

  async createException(params: CreateExceptionParams): Promise<PolicyException> {
    return await this.db.transaction(async (tx) => {
      const [policy] = await tx.select({ id: technologyPolicies.id }).from(technologyPolicies)
        .innerJoin(technologies, eq(technologies.id, technologyPolicies.technologyId))
        .where(and(eq(technologies.name, params.technologyName), eq(technologyPolicies.status, 'active')))
        .for('key share', { of: technologyPolicies })
      if (!policy) throw new Error(`Failed to create exception — no active policy found for technology '${params.technologyName}'`)

      const [exception] = await tx.insert(policyExceptions).values({
        policyId: policy.id,
        time: params.time,
        reason: params.reason,
        approver: params.approver,
        scope: params.scope as PolicyException['scope'],
        scopeName: params.scopeName,
        environment: params.environment,
        effectiveDate: new Date(params.effectiveDate),
        expiresAt: new Date(params.expiresAt)
      }).returning()
      await audit(tx, params, {
        operation: 'CREATE',
        entityType: 'PolicyException',
        entityId: exception!.id,
        entityLabel: `${params.technologyName} exception (${params.scope}:${params.scopeName})`,
        changedFields: ['time', 'reason', 'scope', 'scopeName', 'effectiveDate', 'expiresAt'],
        changes: JSON.parse(params.changes)
      })
      return toException(exception!)
    })
  }

  async revokeException(exceptionId: string, userId: string, realUserId: string | null, correlationId: string | null): Promise<PolicyException> {
    return await this.db.transaction(async (tx) => {
      const [exception] = await tx.update(policyExceptions).set({ revokedAt: sql`now()`, revokedBy: userId })
        .where(and(eq(policyExceptions.id, asUuid(exceptionId)), isNull(policyExceptions.revokedAt))).returning()
      if (!exception) throw new Error(`Exception '${exceptionId}' not found or already revoked`)

      const [technology] = await tx.select({ name: technologies.name }).from(technologyPolicies)
        .innerJoin(technologies, eq(technologies.id, technologyPolicies.technologyId))
        .where(eq(technologyPolicies.id, exception.policyId))
      await audit(tx, { userId, realUserId, correlationId }, {
        operation: 'UPDATE',
        entityType: 'PolicyException',
        entityId: exception.id,
        entityLabel: `${technology!.name} exception revoked (${exception.scope}:${exception.scopeName})`,
        changedFields: ['revokedAt', 'revokedBy'],
        changes: { revokedAt: { before: null, after: exception.revokedAt!.toISOString() } }
      })
      return toException(exception)
    })
  }

  async findReviewQueue(): Promise<ReviewQueueItem[]> {
    const rows = await this.db.select().from(policyReviewQueue).orderBy(policyReviewQueue.technologyName)
    return rows.map(row => ({
      id: row.id,
      technologyName: row.technologyName,
      conflictingValues: row.conflictingValues,
      reviewedAt: toIso(row.reviewedAt),
      createdAt: row.createdAt.toISOString(),
      technologyExists: row.technologyId !== null
    }))
  }
}

/** Policy changes to one technology take turns, so there is never more than one active policy. */
async function lockTechnologyOf(tx: DbTransaction, policyId: string) {
  const [technology] = await tx.select({ id: technologies.id, name: technologies.name }).from(technologies)
    .innerJoin(technologyPolicies, eq(technologyPolicies.technologyId, technologies.id))
    .where(eq(technologyPolicies.id, asUuid(policyId)))
    .for('update', { of: technologies })
  return technology
}

async function audit(tx: DbTransaction, actor: Actor, entry: Omit<NewAuditLog, 'source'>): Promise<void> {
  await tx.insert(auditLogs).values({
    ...entry, source: 'API', userId: actor.userId, realUserId: actor.realUserId, correlationId: actor.correlationId
  })
}

function toDate(value: string | null): Date | null {
  return value ? new Date(value) : null
}

function toPolicy(row: PolicyRow): TechnologyPolicy {
  return {
    id: row.id,
    time: row.time as TimeValue,
    rationale: row.rationale,
    migrationTarget: row.migrationTarget,
    status: row.status,
    effectiveDate: toIso(row.effectiveDate),
    expiryDate: toIso(row.expiryDate),
    createdBy: row.createdBy,
    createdByName: row.createdByName,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString()
  }
}

function toException(row: typeof policyExceptions.$inferSelect): PolicyException {
  return {
    id: row.id,
    time: row.time as TimeValue,
    reason: row.reason,
    approver: row.approver,
    scope: row.scope,
    scopeName: row.scopeName,
    environment: row.environment,
    effectiveDate: toIso(row.effectiveDate) ?? row.createdAt.toISOString(),
    expiresAt: row.expiresAt.toISOString(),
    createdAt: row.createdAt.toISOString(),
    revokedAt: toIso(row.revokedAt),
    revokedBy: row.revokedBy
  }
}
