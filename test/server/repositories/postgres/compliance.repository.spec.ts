import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { policyExceptions, systems } from '../../../../server/database/schema'
import { PgComplianceRepository } from '../../../../server/repositories/postgres/compliance.repository'
import { PgSBOMRepository } from '../../../../server/repositories/postgres/sbom.repository'
import { PgViolationRepository } from '../../../../server/repositories/postgres/violation.repository'
import { PgWaiverRepository } from '../../../../server/repositories/postgres/waiver.repository'
import { factories } from '../../../fixtures/pg-factories'
import { getPgTestContext, truncateAll, type PgTestContext } from '../../../fixtures/pg-test-helper'

let ctx: PgTestContext
let repo: PgComplianceRepository
const add = factories(() => ctx.db)

beforeAll(async () => {
  ctx = await getPgTestContext()
  repo = new PgComplianceRepository(ctx.db)
})
afterAll(async () => { await ctx?.close() })
beforeEach(async (test) => {
  if (!ctx.available) return test.skip()
  await truncateAll(ctx.db)
})

const later = new Date(Date.now() + 60_000)

/** Vue is used by two systems of team Web. */
beforeEach(async () => {
  if (!ctx.available) return
  await add.team('Web')
  await add.system('Blog', 'Web')
  await add.system('Shop', 'Web')
  await ctx.db.update(systems).set({ environment: 'prod' }).where(eq(systems.name, 'Shop'))
  await ctx.db.update(systems).set({ environment: 'dev' }).where(eq(systems.name, 'Blog'))
  await add.technology('Vue')
  await add.component('vue', { technology: 'Vue', usedBy: { Shop: { scope: 'runtime' }, Blog: { scope: 'dev', isDirect: false } } })
  await new PgSBOMRepository(ctx.db).upsertTeamUsesTechnology('Shop')
})

describe('[contract] PgComplianceRepository.findViolations() (ADR-0008)', () => {
  it('reports a technology without a policy as unapproved', async () => {
    expect(await repo.findViolations()).toEqual([{
      team: 'Web', technology: 'Vue', type: null, systemCount: 2, systems: ['Blog', 'Shop'], violationType: 'unapproved',
      notes: null, migrationTarget: null, waiver: null
    }])
  })

  it('reports only technologies to eliminate once there is a policy', async () => {
    await add.policy('Vue', 'eliminate', { rationale: 'old', migrationTarget: 'Vue 3' })
    expect(await repo.findViolations()).toMatchObject([{ violationType: 'eliminated', notes: 'old', migrationTarget: 'Vue 3' }])
  })

  it.each(['invest', 'tolerate', 'migrate'])('accepts a technology classified as %s', async (time) => {
    await add.policy('Vue', time)
    expect(await repo.findViolations()).toEqual([])
  })

  it('applies a team exception only in its environment', async () => {
    const policyId = await add.policy('Vue', 'eliminate')
    const exception = { policyId, time: 'tolerate', reason: 'r', approver: 'a', scope: 'team' as const, scopeName: 'Web', expiresAt: later }
    await ctx.db.insert(policyExceptions).values({ ...exception, environment: 'prod' })
    expect(await repo.findViolations()).toHaveLength(1)

    await ctx.db.insert(policyExceptions).values(exception)
    expect(await repo.findViolations()).toEqual([])
  })

  it('hides waived violations unless asked for', async () => {
    await new PgViolationRepository(ctx.db).reconcileComplianceViolations([{ teamName: 'Web', technologyName: 'Vue' }], new Date().toISOString())
    await new PgWaiverRepository(ctx.db).create('compliance', { teamName: 'Web', technologyName: 'Vue' }, { reason: 'ok', expiresAt: later.toISOString(), createdBy: 'u' })

    expect(await repo.findViolations()).toEqual([])
    expect(await repo.findViolations({ includeWaived: true })).toMatchObject([{ waiver: { reason: 'ok', expiresAt: later.toISOString() } }])
  })

  it('can be limited to direct use or one scope', async () => {
    expect(await repo.findViolations({ directOnly: true })).toMatchObject([{ systems: ['Shop'] }])
    expect(await repo.findViolations({ depScope: 'dev' })).toMatchObject([{ systems: ['Blog'] }])
    expect(await repo.findViolations({ depScope: 'test' })).toEqual([])
  })
})
