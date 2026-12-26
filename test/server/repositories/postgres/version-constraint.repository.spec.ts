import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { auditLogs, versionConstraints } from '../../../../server/database/schema'
import { PgVersionConstraintRepository } from '../../../../server/repositories/postgres/version-constraint.repository'
import { factories } from '../../../fixtures/pg-factories'
import { getPgTestContext, truncateAll, type PgTestContext } from '../../../fixtures/pg-test-helper'

let ctx: PgTestContext
let repo: PgVersionConstraintRepository
const add = factories(() => ctx.db)

beforeAll(async () => {
  ctx = await getPgTestContext()
  repo = new PgVersionConstraintRepository(ctx.db)
})
afterAll(async () => { await ctx?.close() })
beforeEach(async (test) => {
  if (!ctx.available) return test.skip()
  await truncateAll(ctx.db)
})

const create = (values: Partial<Parameters<PgVersionConstraintRepository['create']>[0]> = {}) =>
  repo.create({ name: 'vue-3', severity: 'warning', scope: 'organization', versionRange: '>=3', userId: 'u', ...values })

beforeEach(async () => {
  if (!ctx.available) return
  await add.team('Web')
  await add.team('Data')
  await add.technology('Vue')
})

describe('PgVersionConstraintRepository', () => {
  describe('[contract] create()', () => {
    it('applies an organization constraint to every team', async () => {
      const { constraint, relationshipsCreated } = await create({ governsTechnology: 'Vue', description: ' Upgrade ' })

      expect(relationshipsCreated).toBe(3)
      expect(constraint).toEqual({
        name: 'vue-3', description: 'Upgrade', severity: 'warning', scope: 'organization', subjectTeam: null, versionRange: '>=3',
        status: 'active', subjectTeams: ['Data', 'Web'], governedTechnologies: ['Vue'], technologyCount: 1
      })
    })

    it('applies a team constraint to that team, and can start as a draft', async () => {
      const { constraint } = await create({ scope: 'team', subjectTeam: 'Web', status: 'draft' })
      expect(constraint).toMatchObject({ status: 'draft', subjectTeams: ['Web'], governedTechnologies: [] })
    })
  })

  describe('[contract] updateStatus()', () => {
    it('changes the status, returns the previous one, and audits it', async () => {
      await create()
      const result = await repo.updateStatus('vue-3', { status: 'draft', reason: ' later ' }, 'admin')

      expect(result).toMatchObject({ previousStatus: 'active', constraint: { status: 'draft' } })
      expect((await repo.updateStatus('vue-3', { status: 'active' })).constraint.status).toBe('active')
      expect(await ctx.db.select().from(auditLogs).orderBy(auditLogs.timestamp)).toMatchObject([
        { operation: 'CREATE' },
        { operation: 'DEACTIVATE', previousStatus: 'active', newStatus: 'draft', reason: 'later', userId: 'admin' },
        { operation: 'ACTIVATE', userId: 'anonymous' }
      ])
    })

    it('fails for an unknown constraint', async () => {
      await expect(repo.updateStatus('ghost', { status: 'draft' })).rejects.toMatchObject({ statusCode: 404 })
    })
  })

  describe('[contract] update()', () => {
    it('updates the given fields and replaces teams and technologies', async () => {
      await create({ description: 'Keep' })
      const updated = await repo.update('vue-3', {
        severity: 'error', scope: 'team', subjectTeam: 'Web', governsTechnology: 'Vue', userId: 'u'
      })
      expect(updated).toMatchObject({
        description: 'Keep', severity: 'error', versionRange: '>=3', subjectTeams: ['Web'], governedTechnologies: ['Vue']
      })
      expect(await repo.update('vue-3', { governsTechnology: null, description: '', userId: 'u' }))
        .toMatchObject({ description: null, subjectTeams: ['Web'], governedTechnologies: [] })
    })
  })

  describe('[contract] findViolations()', () => {
    it('returns direct and scoped use by teams the constraint applies to', async () => {
      await add.system('Shop', 'Web')
      await add.system('Lake', 'Data')
      await add.component('vue', { technology: 'Vue', usedBy: { Shop: { scope: 'runtime' }, Lake: { scope: 'runtime' } } })
      await add.component('vue', { version: '2.0.0', technology: 'Vue', usedBy: { Shop: { scope: 'dev', isDirect: false } } })
      await create({ scope: 'team', subjectTeam: 'Web', governsTechnology: 'Vue' })
      await create({ name: 'inactive', status: 'draft', governsTechnology: 'Vue' })
      const versions = async (filters: Parameters<PgVersionConstraintRepository['findViolations']>[0]) =>
        (await repo.findViolations(filters)).map(row => `${row.system} ${row.componentVersion}`)

      expect(await versions({})).toEqual(['Shop 1.0.0', 'Shop 2.0.0'])
      expect(await versions({ directOnly: true })).toEqual(['Shop 1.0.0'])
      expect(await versions({ depScope: 'dev' })).toEqual(['Shop 2.0.0'])
      expect(await versions({ team: 'Data' })).toEqual([])
      expect(await versions({ severity: 'warning', team: 'Web', technology: 'Vue', system: 'Shop' })).toHaveLength(2)
      expect((await repo.findViolations({ directOnly: true }))[0]).toMatchObject({
        team: 'Web', component: 'vue', componentPurl: 'pkg:npm/vue@1.0.0', technology: 'Vue', waiver: null,
        constraint: { name: 'vue-3', severity: 'warning', versionRange: '>=3' }
      })
    })
  })

  describe('[pin] reads and delete()', () => {
    it('lists by severity, then name, and filters', async () => {
      await create({ name: 'b' })
      await create({ name: 'a' })
      await create({ name: 'z', severity: 'critical', status: 'draft', scope: 'team', subjectTeam: 'Web' })
      const names = async (filters = {}) => (await repo.findAll(filters)).data.map(row => row.name)

      expect(await names()).toEqual(['z', 'a', 'b'])
      expect(await names({ sortBy: 'name', sortOrder: 'desc' })).toEqual(['z', 'b', 'a'])
      expect(await names({ status: 'draft', scope: 'team', search: 'Z' })).toEqual(['z'])
      expect((await repo.findAll({ limit: 1 })).total).toBe(3)
    })

    it('deletes a constraint', async () => {
      await create()
      expect(await repo.getCreator('vue-3')).toBe('u')
      await repo.delete('vue-3', 'u')
      expect(await repo.exists('vue-3')).toBe(false)
      expect(await repo.findByName('vue-3')).toBeNull()
      expect(await repo.getCreator('vue-3')).toBeNull()
      expect(await ctx.db.$count(versionConstraints)).toBe(0)
    })
  })
})
