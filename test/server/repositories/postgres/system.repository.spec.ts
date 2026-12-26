import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { auditLogs, components, repositories } from '../../../../server/database/schema'
import { PgSystemRepository } from '../../../../server/repositories/postgres/system.repository'
import { PgHealthRefreshRepository } from '../../../../server/repositories/postgres/health-refresh.repository'
import { PgWaiverRepository } from '../../../../server/repositories/postgres/waiver.repository'
import { factories } from '../../../fixtures/pg-factories'
import { getPgTestContext, truncateAll, type PgTestContext } from '../../../fixtures/pg-test-helper'

let ctx: PgTestContext
let repo: PgSystemRepository
const add = factories(() => ctx.db)

beforeAll(async () => {
  ctx = await getPgTestContext()
  repo = new PgSystemRepository(ctx.db)
})
afterAll(async () => { await ctx?.close() })
beforeEach(async (test) => {
  if (!ctx.available) return test.skip()
  await truncateAll(ctx.db)
})

const create = (name: string, values: Partial<Parameters<PgSystemRepository['create']>[0]> = {}) => repo.create({
  name, domain: 'Sales', ownerTeam: 'Web', businessCriticality: 'high', environment: 'prod', repositories: [], userId: 'u', ...values
})
const componentNames = async () => (await ctx.db.select().from(components).orderBy(components.name)).map(row => row.name)

beforeEach(async () => {
  if (!ctx.available) return
  await add.team('Web')
})

describe('PgSystemRepository', () => {
  describe('[contract] delete()', () => {
    it('deletes components only this system used, but keeps shared and claimed ones (ADR-0004)', async () => {
      await add.system('Shop')
      await add.system('Blog')
      await add.technology('Vue')
      await add.component('own', { usedBy: { Shop: {} } })
      await add.component('shared', { usedBy: { Shop: {}, Blog: {} } })
      await add.component('claimed', { technology: 'Vue', usedBy: { Shop: {} } })
      await add.component('unrelated')

      await repo.delete('Shop', 'u', {})

      expect(await repo.exists('Shop')).toBe(false)
      expect(await componentNames()).toEqual(['claimed', 'shared', 'unrelated'])
      expect(await ctx.db.select().from(auditLogs)).toMatchObject([{ operation: 'DELETE', entityType: 'System', entityId: 'Shop' }])
    })

    it('does nothing for an unknown system', async () => {
      await repo.delete('Nope', 'u', {})
      expect(await ctx.db.$count(auditLogs)).toBe(0)
    })
  })

  describe('[contract] updatePatch()', () => {
    const patch = (name: string, values: Record<string, unknown>) =>
      repo.updatePatch(name, [], { ...values, changedFields: Object.keys(values), changes: '{"x":{"before":1,"after":2}}', userId: 'u' })

    it('changes only the given fields, and audits it', async () => {
      await create('Shop')
      expect(await patch('Shop', { environment: 'dev' })).toEqual({
        name: 'Shop', domain: 'Sales', businessCriticality: 'high', environment: 'dev', description: null, ownerTeam: 'Web'
      })
      expect(await ctx.db.select().from(auditLogs).where(eq(auditLogs.operation, 'UPDATE')))
        .toMatchObject([{ changedFields: ['environment'], changes: { x: { after: 2 } } }])
    })

    it('returns null for an unknown system, and refuses other fields', async () => {
      expect(await patch('Nope', { environment: 'dev' })).toBeNull()
      await expect(patch('Shop', { name: 'x' })).rejects.toThrow('name')
    })
  })

  describe('[contract] updatePut()', () => {
    const put = (name: string, ownerTeam = 'Data') => repo.updatePut({
      name, ownerTeam, domain: 'New', businessCriticality: 'low', environment: 'dev', description: 'd', userId: 'u', changes: '{}'
    })

    it('replaces every field and the owner, and audits it', async () => {
      await add.team('Data')
      await create('Shop')
      expect(await put('Shop')).toEqual({
        name: 'Shop', domain: 'New', businessCriticality: 'low', environment: 'dev', description: 'd', ownerTeam: 'Data'
      })
      expect(await ctx.db.$count(auditLogs, eq(auditLogs.operation, 'UPDATE'))).toBe(1)
    })

    it('returns null for an unknown system or team', async () => {
      await create('Shop')
      expect(await put('Nope', 'Web')).toBeNull()
      expect(await put('Shop', 'Nope')).toBeNull()
    })
  })

  describe('[pin] create() and repositories', () => {
    it('links repositories, reusing one that exists', async () => {
      await create('Shop', { repositories: [{ url: 'https://g/a', name: 'a' }] })
      await create('Blog', { repositories: [{ url: 'https://g/a', name: 'renamed' }] })
      await repo.addRepository('Shop', 'https://g/b', 'b', 'u')
      await repo.addRepository('Shop', 'https://g/b', 'ignored', 'u')

      expect((await repo.getRepositories('Shop')).map(row => row.name)).toEqual(['b', 'renamed'])
      expect(await repo.findByRepositoryUrl('https://g/b')).toEqual({ name: 'Shop' })
      expect(await repo.findByRepositoryUrl('https://g/x')).toBeNull()
      await expect(repo.addRepository('Nope', 'https://g/c', 'c', 'u')).rejects.toThrow()
      expect(await ctx.db.$count(repositories)).toBe(2)
    })

    it('needs an existing team', async () => {
      await expect(create('Shop', { ownerTeam: 'Nope' })).rejects.toThrow()
      expect(await repo.exists('Shop')).toBe(false)
    })
  })

  describe('[pin] reads', () => {
    it('lists systems with counts of direct components and repositories', async () => {
      await create('Shop', { repositories: [{ url: 'https://g/a', name: 'a' }] })
      await create('Blog', { businessCriticality: 'medium' })
      await add.component('a', { usedBy: { Shop: {} } })
      await add.component('b', { usedBy: { Shop: { isDirect: false } } })
      await ctx.db.update(repositories).set({ lastSbomScanAt: new Date('2026-01-01') })

      const { data, total } = await repo.findAll()
      expect(total).toBe(2)
      expect(data).toMatchObject([{ name: 'Blog' }, { name: 'Shop', ownerTeam: 'Web', componentCount: 1, repositoryCount: 1 }])
      expect((await repo.findAll({ sortBy: 'componentCount', sortOrder: 'desc' }, 1, 0, 'o')).data.map(row => row.name)).toEqual(['Shop'])
      expect(await repo.findByName('Shop')).toMatchObject({ componentCount: 1, description: null, lastSbomScanAt: '2026-01-01T00:00:00.000Z' })
      expect(await repo.findByName('Nope')).toBeNull()
      expect(await repo.getCurrentState('Shop')).toEqual({ description: null, domain: 'Sales', businessCriticality: 'high', environment: 'prod' })
      expect(await repo.getCurrentStateFull('Shop')).toMatchObject({ ownerTeam: 'Web' })
      expect(await repo.getCurrentState('Nope')).toBeNull()
    })

    it('graphs components with dependencies inside the same system only', async () => {
      await create('Shop')
      await add.technology('Vue')
      const a = await add.component('a', { technology: 'Vue', usedBy: { Shop: { scope: 'runtime' } } })
      const b = await add.component('b', { usedBy: { Shop: { isDirect: false } } })
      await add.dependsOn(a, b, await add.component('elsewhere'))
      await add.license('MIT', a)

      expect(await repo.getGraph('Shop')).toMatchObject([
        { name: 'a', scope: 'runtime', technologyName: 'Vue', direct: true, dependsOnPurls: ['pkg:npm/b@1.0.0'], licenses: [{ id: 'MIT', allowed: null }] },
        { name: 'b', technologyName: null, direct: false, dependsOnPurls: [], licenses: [] }
      ])
      expect(await repo.getGraph('Nope')).toBeNull()
      await create('Empty')
      expect(await repo.getGraph('Empty')).toEqual([])
    })
  })

  describe('[pin] getIssues() and getScorecardRaw()', () => {
    const waive = async (type: 'license', key: { systemName: string; componentPurl: string; licenseId: string }) =>
      await new PgWaiverRepository(ctx.db).create(type, key, { reason: 'r', createdBy: 'u', expiresAt: new Date(Date.now() + 60_000).toISOString() })

    beforeEach(async () => {
      if (!ctx.available) return
      await create('Shop')
      await add.component('fine', { usedBy: { Shop: {} } })
      await add.component('stale', { usedBy: { Shop: { isDirect: false } } })
      const licensed = await add.component('licensed', { usedBy: { Shop: {} } })
      await add.license('GPL', licensed, { category: 'copyleft' })
      await add.component('vulnerable', { usedBy: { Shop: {} } })
      const health = new PgHealthRefreshRepository(ctx.db)
      await health.upsertHealthSnapshot({ componentPurl: 'pkg:npm/stale@1.0.0', componentName: 'stale', values: { maintenanceStatus: 'stale' } })
      await health.upsertHealthSnapshot({
        componentPurl: 'pkg:npm/vulnerable@1.0.0', componentName: 'vulnerable', values: { eolStatus: 'active' },
        advisories: [{
          id: 'X', aliases: [], summary: 's', cvssVector: null, cvssScore: 5, advisoryUrl: 'https://osv.dev', publishedAt: '2026-01-01T00:00:00Z', modifiedAt: null, source: 'OSV.dev'
        }]
      })
    })

    it('lists components with a problem, leaving out waived licences', async () => {
      const issues = await repo.getIssues('Shop')
      expect(issues).toMatchObject([
        { componentName: 'vulnerable', advisories: [{ id: 'X', cvssScore: 5, publishedAt: '2026-01-01T00:00:00.000Z' }], disallowedLicenses: [] },
        { componentName: 'licensed', disallowedLicenses: [{ id: 'GPL', category: 'copyleft' }] },
        { componentName: 'stale', isDirect: false, maintenanceStatus: 'stale' }
      ])

      await waive('license', { systemName: 'Shop', componentPurl: 'pkg:npm/licensed@1.0.0', licenseId: 'GPL' })
      expect((await repo.getIssues('Shop')).map(issue => issue.componentName)).toEqual(['vulnerable', 'stale'])
    })

    it('counts direct technologies and licences for the scorecard', async () => {
      for (const [name, time] of [['New', null], ['Old', 'eliminate'], ['Good', 'invest']] as const) {
        await add.technology(name)
        await add.component(name.toLowerCase(), { technology: name, usedBy: { Shop: {} } })
        if (time) await add.policy(name, time)
      }
      await add.technology('Indirect')
      await add.component('indirect', { technology: 'Indirect', usedBy: { Shop: { isDirect: false } } })

      expect(await repo.getScorecardRaw('Shop')).toEqual({
        lastSbomScanAt: null, usedTechnologyCount: 3, unclassifiedCount: 1, eliminateCount: 1, licenseViolationCount: 1
      })
      await waive('license', { systemName: 'Shop', componentPurl: 'pkg:npm/licensed@1.0.0', licenseId: 'GPL' })
      expect(await repo.getScorecardRaw('Shop')).toMatchObject({ licenseViolationCount: 0 })
    })
  })
})
