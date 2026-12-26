import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { eq } from 'drizzle-orm'
import { auditLogs, violations, waivers } from '../../../../server/database/schema'
import { PgViolationRepository } from '../../../../server/repositories/postgres/violation.repository'
import { PgWaiverRepository } from '../../../../server/repositories/postgres/waiver.repository'
import { factories } from '../../../fixtures/pg-factories'
import { getPgTestContext, truncateAll, type PgTestContext } from '../../../fixtures/pg-test-helper'

let ctx: PgTestContext
let repo: PgViolationRepository
let waiverRepo: PgWaiverRepository
const add = factories(() => ctx.db)

beforeAll(async () => {
  ctx = await getPgTestContext()
  repo = new PgViolationRepository(ctx.db)
  waiverRepo = new PgWaiverRepository(ctx.db)
})
afterAll(async () => { await ctx?.close() })
beforeEach(async (test) => {
  if (!ctx.available) return test.skip()
  await truncateAll(ctx.db)
})

const tomorrow = () => new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString()
const run = (day: number) => `2026-01-0${day}T00:00:00.000Z`
const license = { systemName: 'Shop', componentPurl: 'pkg:npm/a@1.0.0', licenseId: 'GPL' }
const constraint = { systemName: 'Shop', componentPurl: 'pkg:npm/a@1.0.0', constraintName: 'vue-3' }
const compliance = { teamName: 'Web', technologyName: 'Vue' }
const params = (values = {}) => ({ reason: 'ok', expiresAt: tomorrow(), createdBy: 'u', ...values })

describe('PgViolationRepository', () => {
  describe('[contract] reconcile', () => {
    it('opens on first sight, stays open, resolves when absent, and reopens when it returns', async () => {
      const state = async () => (await ctx.db.select().from(violations))[0]!

      expect(await repo.reconcileLicenseViolations([license, license], run(1))).toEqual({ touched: 1, resolved: 0 })
      expect(await repo.reconcileLicenseViolations([license], run(2))).toEqual({ touched: 1, resolved: 0 })
      expect(await state()).toMatchObject({ ...license, status: 'open', firstDetectedAt: new Date(run(1)), lastSeenAt: new Date(run(2)) })

      expect(await repo.reconcileLicenseViolations([], run(3))).toEqual({ touched: 0, resolved: 1 })
      expect(await state()).toMatchObject({ status: 'resolved', resolvedAt: new Date(run(3)) })

      await repo.reconcileLicenseViolations([license], run(4))
      expect(await state()).toMatchObject({ status: 'open', resolvedAt: null, firstDetectedAt: new Date(run(1)) })
    })

    it('does not resolve violations of another type', async () => {
      await repo.reconcileComplianceViolations([compliance], run(1))
      await repo.reconcileVersionConstraintViolations([constraint], run(1))

      expect(await repo.reconcileLicenseViolations([], run(2))).toEqual({ touched: 0, resolved: 0 })
      expect(await repo.reconcileComplianceViolations([], run(2))).toEqual({ touched: 0, resolved: 1 })
      expect(await repo.reconcileVersionConstraintViolations([], run(2))).toEqual({ touched: 0, resolved: 1 })
    })
  })

  describe('[contract] findActiveWaivedVersionConstraintKeys()', () => {
    it('returns only keys with a waiver that is neither revoked nor expired', async () => {
      const waive = (name: string, values = {}) => waiverRepo.create('version-constraint', { ...constraint, constraintName: name }, params(values))
      await waive('active')
      await waive('expired', { expiresAt: run(1) })
      await waiverRepo.revoke((await waive('revoked')).id, 'u')
      const key = (name: string) => `Shop|pkg:npm/a@1.0.0|${name}`

      const found = await repo.findActiveWaivedVersionConstraintKeys(['active', 'expired', 'revoked'].map(key))

      expect([...found.keys()]).toEqual([key('active')])
      expect(found.get(key('active'))).toMatchObject({ reason: 'ok' })
      expect(await repo.findActiveWaivedVersionConstraintKeys([])).toEqual(new Map())
    })
  })
})

describe('PgWaiverRepository', () => {
  describe('[contract] findOwningTeamForSystem()', () => {
    it('returns the owner, or null without one', async () => {
      await add.team('Web')
      await add.system('Shop', 'Web')
      await add.system('Orphan')
      expect(await waiverRepo.findOwningTeamForSystem('Shop')).toBe('Web')
      expect(await waiverRepo.findOwningTeamForSystem('Orphan')).toBeNull()
    })
  })

  describe('[contract] create()', () => {
    it('records a licence violation if needed, then waives it', async () => {
      const waiver = await waiverRepo.create('license', license, params())
      await waiverRepo.create('license', license, params())

      expect(await ctx.db.$count(violations)).toBe(1)
      expect(await ctx.db.$count(waivers)).toBe(2)
      expect((await ctx.db.select().from(auditLogs).where(eq(auditLogs.entityId, waiver.id)))[0]).toMatchObject({ operation: 'CREATE', entityType: 'Waiver', reason: 'ok' })
    })

    it('waives a detected compliance violation, but never invents one (#880)', async () => {
      await expect(waiverRepo.create('compliance', compliance, params())).rejects.toMatchObject({ statusCode: 404 })
      expect(await waiverRepo.findOwningTeamForCompliance('Web', 'Vue')).toBeNull()
      expect(await ctx.db.$count(violations)).toBe(0)

      await repo.reconcileComplianceViolations([compliance], run(1))
      expect(await waiverRepo.findOwningTeamForCompliance('Web', 'Vue')).toBe('Web')
      await expect(waiverRepo.create('compliance', compliance, params())).resolves.toMatchObject({ reason: 'ok', createdBy: 'u' })
    })
  })

  describe('[contract] findForRevoke() / revoke()', () => {
    it('finds the responsible team for each kind of waiver', async () => {
      await add.team('Platform')
      await add.system('Shop', 'Platform')
      await repo.reconcileComplianceViolations([compliance], run(1))
      const forLicense = await waiverRepo.create('license', license, params())
      const forCompliance = await waiverRepo.create('compliance', compliance, params())

      expect(await waiverRepo.findForRevoke(forLicense.id)).toEqual({ id: forLicense.id, revokedAt: null, violationType: 'LicenseViolation', teamName: 'Platform' })
      expect(await waiverRepo.findForRevoke(forCompliance.id)).toMatchObject({ violationType: 'ComplianceViolation', teamName: 'Web' })
    })

    it('revokes once, and reports it afterwards', async () => {
      const { id } = await waiverRepo.create('license', license, params())
      expect(await waiverRepo.revoke(id, 'boss')).toBe(true)
      expect((await waiverRepo.findForRevoke(id))!.revokedAt).not.toBeNull()
      expect(await waiverRepo.revoke(id, 'boss')).toBe(false)
      expect(await waiverRepo.revoke('not-an-id', 'boss')).toBe(false)
      expect(await waiverRepo.findForRevoke('not-an-id')).toBeNull()
    })
  })
})
