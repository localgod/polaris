import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { auditLogs, policyExceptions, policyReviewQueue, technologyPolicies } from '../../../../server/database/schema'
import { PgPolicyRepository } from '../../../../server/repositories/postgres/policy.repository'
import { factories } from '../../../fixtures/pg-factories'
import { getPgTestContext, truncateAll, type PgTestContext } from '../../../fixtures/pg-test-helper'

let ctx: PgTestContext
let repo: PgPolicyRepository
const add = factories(() => ctx.db)

beforeAll(async () => {
  ctx = await getPgTestContext()
  repo = new PgPolicyRepository(ctx.db)
})
afterAll(async () => { await ctx?.close() })
beforeEach(async (test) => {
  if (!ctx.available) return test.skip()
  await truncateAll(ctx.db)
})

const DAY = 24 * 60 * 60 * 1000
const inDays = (days: number) => new Date(Date.now() + days * DAY).toISOString()

const draft = (time: string) => repo.upsert({
  technologyName: 'Vue', time, rationale: 'why', migrationTarget: null, effectiveDate: null, expiryDate: null,
  userId: 'u', userName: 'User', realUserId: null, correlationId: 'c', changes: '{"time":{"before":null,"after":"x"}}'
})

const except = (values: Partial<Parameters<PgPolicyRepository['createException']>[0]> = {}) => repo.createException({
  technologyName: 'Vue', time: 'tolerate', reason: 'r', approver: 'a', scope: 'team', scopeName: 'Web', environment: null,
  effectiveDate: inDays(-1), expiresAt: inDays(1), userId: 'u', realUserId: null, correlationId: null, changes: '{}', ...values
})

const resolve = (values: Partial<Parameters<PgPolicyRepository['resolve']>[0]> = {}) =>
  repo.resolve({ technologyName: 'Vue', teamName: null, systemName: null, environment: null, ...values })

beforeEach(async () => {
  if (!ctx.available) return
  await add.technology('Vue')
})

describe('PgPolicyRepository', () => {
  describe('[contract] one active policy per technology (ADR-0008)', () => {
    it('edits the existing draft, and archives the old policy when a draft is activated', async () => {
      const first = await draft('invest')
      expect((await draft('migrate')).id).toBe(first.id)
      expect(await repo.findActive('Vue')).toBeNull()

      await repo.activate(first.id, 'u', null, null)
      const second = await draft('eliminate')
      const active = await repo.activate(second.id, 'u', null, null)

      expect(active).toMatchObject({ time: 'eliminate', status: 'active', createdByName: 'User' })
      expect((await repo.findActive('Vue'))!.id).toBe(second.id)
      expect((await repo.findHistory('Vue')).map(policy => policy.status)).toEqual(['active', 'archived'])
    })

    it('keeps the active policy when activation fails', async () => {
      const active = await draft('invest')
      await repo.activate(active.id, 'u', null, null)

      await expect(repo.activate(active.id, 'u', null, null)).rejects.toThrow()
      await expect(repo.activate('not-an-id', 'u', null, null)).rejects.toThrow()
      expect((await repo.findActive('Vue'))!.id).toBe(active.id)
    })

    it('activates a draft only once when two people do it at the same time', async () => {
      const { id } = await draft('invest')
      const results = await Promise.allSettled([repo.activate(id, 'a', null, null), repo.activate(id, 'b', null, null)])

      expect(results.map(result => result.status).sort()).toEqual(['fulfilled', 'rejected'])
      expect(await ctx.db.$count(technologyPolicies)).toBe(1)
    })
  })

  describe('[pin] archive()', () => {
    it('archives once, recording the previous status', async () => {
      const { id } = await draft('invest')
      expect((await repo.archive(id, 'u', null, null)).status).toBe('archived')
      await expect(repo.archive(id, 'u', null, null)).rejects.toThrow()

      const entries = await ctx.db.select().from(auditLogs).orderBy(auditLogs.timestamp)
      expect(entries).toMatchObject([
        { operation: 'CREATE', entityType: 'TechnologyPolicy', entityId: 'Vue', correlationId: 'c', changes: { time: { after: 'x' } } },
        { operation: 'UPDATE', changes: { status: { before: 'draft', after: 'archived' } } }
      ])
    })
  })

  describe('[contract] resolve() precedence (ADR-0008)', () => {
    it('prefers a system exception, then a team exception, then the policy', async () => {
      expect(await resolve()).toEqual({ time: 'unclassified', source: 'unclassified', policyId: null, exceptionId: null })

      const policyId = await add.policy('Vue', 'eliminate')
      expect(await resolve({ teamName: 'Web' })).toEqual({ time: 'eliminate', source: 'policy', policyId, exceptionId: null })

      const team = await except()
      expect(await resolve({ teamName: 'Web', systemName: 'Shop' })).toMatchObject({ time: 'tolerate', source: 'exception', exceptionId: team.id })
      expect(await resolve({ teamName: 'Other' })).toMatchObject({ source: 'policy' })

      const system = await except({ scope: 'system', scopeName: 'Shop', time: 'invest' })
      expect(await resolve({ teamName: 'Web', systemName: 'Shop' })).toMatchObject({ time: 'invest', exceptionId: system.id })
    })

    it('ignores exceptions that are revoked, expired, not started, or for another environment', async () => {
      await add.policy('Vue', 'eliminate')
      await repo.revokeException((await except()).id, 'u', null, null)
      await except({ expiresAt: inDays(-0.5) })
      await except({ effectiveDate: inDays(0.5) })
      await except({ environment: 'prod' })

      expect(await resolve({ teamName: 'Web', environment: 'dev' })).toMatchObject({ source: 'policy' })
      expect(await resolve({ teamName: 'Web', environment: 'prod' })).toMatchObject({ source: 'exception' })
    })
  })

  describe('[pin] exceptions', () => {
    it('are listed on the active policy until revoked', async () => {
      await add.policy('Vue', 'eliminate')
      const { id } = await except({ environment: 'prod' })
      expect((await repo.findActive('Vue'))!.exceptions).toMatchObject([{ id, scope: 'team', scopeName: 'Web', environment: 'prod', revokedAt: null }])

      expect(await repo.revokeException(id, 'boss', null, null)).toMatchObject({ id, revokedBy: 'boss' })
      expect((await repo.findActive('Vue'))!.exceptions).toEqual([])
      await expect(repo.revokeException(id, 'boss', null, null)).rejects.toThrow()
    })

    it('need an active policy', async () => {
      await expect(except()).rejects.toThrow()
      expect(await ctx.db.$count(policyExceptions)).toBe(0)
    })
  })

  describe('[pin] findReviewQueue()', () => {
    it('reports whether the technology still exists', async () => {
      const technologyId = await add.technology('React')
      await ctx.db.insert(policyReviewQueue).values([
        { id: '1', technologyName: 'React', technologyId, conflictingValues: ['invest', 'migrate'] },
        { id: '2', technologyName: 'Gone', conflictingValues: [] }
      ])
      expect(await repo.findReviewQueue()).toMatchObject([
        { technologyName: 'Gone', technologyExists: false }, { technologyName: 'React', technologyExists: true, reviewedAt: null }
      ])
    })
  })
})
