import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { auditLogs, components, policyExceptions, systems, technologies, versionConstraints, versionConstraintTechnologies } from '../../../../server/database/schema'
import { PgTechnologyRepository } from '../../../../server/repositories/postgres/technology.repository'
import { factories } from '../../../fixtures/pg-factories'
import { getPgTestContext, truncateAll, type PgTestContext } from '../../../fixtures/pg-test-helper'

let ctx: PgTestContext
let repo: PgTechnologyRepository
const add = factories(() => ctx.db)

beforeAll(async () => {
  ctx = await getPgTestContext()
  repo = new PgTechnologyRepository(ctx.db)
})
afterAll(async () => { await ctx?.close() })
beforeEach(async (test) => {
  if (!ctx.available) return test.skip()
  await truncateAll(ctx.db)
})

const actor = { userId: 'u', realUserId: null }
const create = (values: Partial<Parameters<PgTechnologyRepository['createFromComponent']>[0]> = {}) => repo.createFromComponent({
  name: 'Vue', type: 'framework', domain: null, vendor: '', ownerTeam: null, componentName: 'vue', componentPackageManager: 'npm', ...actor, ...values
})
const claimedBy = async (technology: string) => {
  const rows = await ctx.db.select({ name: components.name, version: components.version }).from(components)
    .innerJoin(technologies, eq(technologies.id, components.technologyId)).where(eq(technologies.name, technology))
  return rows.map(row => `${row.name}@${row.version}`).sort()
}

describe('PgTechnologyRepository', () => {
  describe('[contract] a technology always has a component (ADR-0004)', () => {
    it('is enforced by the database', async () => {
      await expect(ctx.db.insert(technologies).values({ name: 'Empty' })).rejects.toMatchObject({ cause: { code: '23514' } })

      await add.technology('Vue')
      const only = await add.component('vue', { technology: 'Vue' })
      await expect(ctx.db.update(components).set({ technologyId: null }).where(eq(components.id, only))).rejects.toThrow()
      await expect(ctx.db.delete(components).where(eq(components.id, only))).rejects.toThrow()
      expect(await claimedBy('Vue')).toEqual(['vue@1.0.0'])
    })

    it('holds when two transactions each remove one of the last two components', async () => {
      await add.technology('Vue')
      const ids = [await add.component('a', { technology: 'Vue' }), await add.component('b', { technology: 'Vue' })]

      const results = await Promise.allSettled(ids.map(id => ctx.db.delete(components).where(eq(components.id, id))))

      expect(results.map(result => result.status).sort()).toEqual(['fulfilled', 'rejected'])
      expect(await claimedBy('Vue')).toHaveLength(1)
    })
  })

  describe('[contract] createFromComponent()', () => {
    it('claims every unclaimed version of the package', async () => {
      await add.team('Web')
      await add.component('vue')
      await add.component('vue', { version: '3.0.0' })

      expect(await create({ ownerTeam: 'Web' })).toBe('Vue')

      expect(await claimedBy('Vue')).toEqual(['vue@1.0.0', 'vue@3.0.0'])
      expect(await repo.findOwnerTeam('Vue')).toEqual({ name: 'Vue', ownerTeam: 'Web' })
      expect(await ctx.db.select().from(auditLogs)).toMatchObject([
        { operation: 'CREATE', entityType: 'Technology', entityId: 'Vue', changes: { componentName: { before: null, after: 'vue' } } }
      ])
    })

    it('fails without creating anything when no unclaimed component matches', async () => {
      await expect(create()).rejects.toMatchObject({ statusCode: 404 })

      await add.technology('Existing')
      await add.component('vue', { technology: 'Existing' })
      await expect(create()).rejects.toMatchObject({ statusCode: 404 })
      expect(await repo.exists('Vue')).toBe(false)
    })

    it('leaves packages with the same name in another scope alone', async () => {
      await add.component('ui', { group: '@nuxt' })
      const other = await add.component('ui', { group: '@vitest', purl: 'pkg:npm/%40vitest/ui@1.0.0' })
      await create({ name: 'Nuxt UI', componentName: 'ui', componentGroup: '@nuxt' })

      expect((await ctx.db.select().from(components).where(eq(components.id, other)))[0]!.technologyId).toBeNull()
    })
  })

  describe('[contract] link operations', () => {
    beforeEach(async () => {
      if (!ctx.available) return
      await add.system('Shop')
      await add.system('Blog')
      await add.technology('Vue')
      await add.component('vue', { usedBy: { Shop: {} } })
      await add.component('vue', { version: '3.0.0', usedBy: { Blog: {}, Shop: {} } })
    })

    it('links one version', async () => {
      const identity = { componentName: 'vue', componentVersion: '1.0.0', componentPackageManager: 'npm' }
      expect(await repo.linkComponent({ technologyName: 'Vue', ...identity, ...actor })).toEqual({ technologyName: 'Vue', componentName: 'vue', componentVersion: '1.0.0' })
      expect(await claimedBy('Vue')).toContain('vue@1.0.0')
      await expect(repo.linkComponent({ technologyName: 'Nope', ...identity, ...actor })).rejects.toThrow()
    })

    it('links by purl and returns the systems affected', async () => {
      expect(await repo.linkComponentByPurl({ technologyName: 'Vue', purl: 'pkg:npm/vue@3.0.0', ...actor }))
        .toEqual({ technologyName: 'Vue', name: 'vue', purl: 'pkg:npm/vue@3.0.0', affectedSystems: ['Blog', 'Shop'] })
      await expect(repo.linkComponentByPurl({ technologyName: 'Vue', purl: 'pkg:npm/x@1', ...actor })).rejects.toMatchObject({ statusCode: 404 })
    })

    it('links every version by name once, and audits it', async () => {
      const link = () => repo.linkComponentsByName({ technologyName: 'Vue', componentName: 'vue', componentPackageManager: 'npm', ...actor })

      expect(await link()).toEqual({ technologyName: 'Vue', name: 'vue', count: 2, affectedSystems: ['Blog', 'Shop'] })
      await expect(link()).rejects.toMatchObject({ statusCode: 404 })
      expect(await ctx.db.select().from(auditLogs)).toMatchObject([
        { operation: 'LINK', entityType: 'TechnologyComponent', entityId: 'Vue', entityLabel: 'vue -> Vue', userId: 'u' }
      ])
    })

    it('moves a component, but never the last one of another technology', async () => {
      await add.technology('Other')
      await add.component('a', { technology: 'Other' })
      await add.component('b', { technology: 'Other' })
      const move = (name: string) => repo.linkComponentByPurl({ technologyName: 'Vue', purl: `pkg:npm/${name}@1.0.0`, ...actor })

      await move('a')
      await expect(move('b')).rejects.toMatchObject({ statusCode: 409 })
      expect(await claimedBy('Other')).toEqual(['b@1.0.0'])
    })
  })

  describe('[contract] getGraph() resolution', () => {
    const except = async (policyId: string, scopeName: string, time: string, environment: string | null = null) => {
      await ctx.db.insert(policyExceptions).values({
        policyId, time, scopeName, environment, scope: 'team', reason: 'r', approver: 'a', expiresAt: new Date(Date.now() + 60_000)
      })
    }
    const times = async () => (await repo.getGraph('Vue'))!.map(row => [row.systemName, row.approved, row.time])

    beforeEach(async () => {
      if (!ctx.available) return
      await add.team('Web')
      await add.system('Dev', 'Web')
      await add.system('Prod', 'Web')
      await ctx.db.update(systems).set({ environment: 'dev' }).where(eq(systems.name, 'Dev'))
      await ctx.db.update(systems).set({ environment: 'prod' }).where(eq(systems.name, 'Prod'))
      await add.technology('Vue')
      await add.component('vue', { technology: 'Vue', usedBy: { Dev: {}, Prod: {} } })
    })

    it('is not approved when nothing was decided', async () => {
      expect(await times()).toEqual([['Dev', false, null], ['Prod', false, null]])
    })

    it('uses the owning team, not another team', async () => {
      const policy = await add.policy('Vue', 'tolerate')
      await except(policy, 'Other', 'eliminate')
      expect(await times()).toEqual([['Dev', true, 'tolerate'], ['Prod', true, 'tolerate']])
    })

    it('prefers a decision for the environment over a general one', async () => {
      const policy = await add.policy('Vue', 'tolerate')
      await except(policy, 'Web', 'eliminate', 'prod')
      await except(policy, 'Web', 'invest')
      expect(await times()).toEqual([['Dev', true, 'invest'], ['Prod', true, 'eliminate']])
    })
  })

  describe('[pin] reads', () => {
    it('lists technologies with their steward and counts', async () => {
      await add.team('Web')
      await add.technology('Vue', 'Web')
      await add.component('a', { technology: 'Vue' })
      await add.component('b', { technology: 'Vue' })
      await add.technology('React')
      const names = async (...args: Parameters<PgTechnologyRepository['findAll']>) => (await repo.findAll(...args)).data.map(row => row.name)

      expect((await repo.findAll()).data[1]).toMatchObject({ name: 'Vue', stewardTeamName: 'Web', componentCount: 2, constraintCount: 0 })
      expect(await names({ sortBy: 'name', sortOrder: 'desc' })).toEqual(['Vue', 'React'])
      expect(await names(undefined, 50, 0, ' vu ')).toEqual(['Vue'])
      expect(await repo.findAll(undefined, 1, 5)).toEqual({ data: [], total: 2 })
      expect(await repo.findForRadar()).toMatchObject([{ name: 'React', policyTime: null }, { name: 'Vue' }])
    })

    it('shows who uses each version, and the constraints', async () => {
      await add.system('Shop')
      const technologyId = await add.technology('Vue')
      await add.component('vue', { technology: 'Vue', usedBy: { Shop: { isDirect: false } } })
      await add.component('vue', { version: '3.0.0', technology: 'Vue', usedBy: { Shop: {} } })
      const [constraint] = await ctx.db.insert(versionConstraints)
        .values({ name: 'c', severity: 'error', scope: 'organization', status: 'active', versionRange: '>=3' }).returning()
      await ctx.db.insert(versionConstraintTechnologies).values({ constraintId: constraint!.id, technologyId })

      expect(await repo.findByName('Vue')).toMatchObject({
        components: [
          { version: '1.0.0', isDirect: false, systems: [{ name: 'Shop', isDirect: false }] },
          { version: '3.0.0', isDirect: true, systems: [{ name: 'Shop', isDirect: true }] }
        ],
        systems: [{ name: 'Shop', isDirect: true }],
        constraints: [{ name: 'c', severity: 'error', versionRange: '>=3', status: 'active' }]
      })
      expect(await repo.findByName('Nope')).toBeNull()
      expect((await repo.getGraph('Vue'))![0]!.versions).toEqual(['1.0.0', '3.0.0'])
      await add.technology('Unused')
      expect(await repo.getGraph('Unused')).toEqual([])
      expect(await repo.getGraph('Nope')).toBeNull()
    })
  })

  describe('[pin] update() and delete()', () => {
    it('replaces the fields but keeps the review date unless given', async () => {
      await add.team('Web')
      await add.technology('Vue', 'Web')
      const update = (values: object) => repo.update({
        name: 'Vue', type: 'library', domain: null, vendor: null, ownerTeam: 'Web', lastReviewed: null, changes: {}, ...actor, ...values
      })
      await update({ lastReviewed: '2026-01-02' })
      await update({ ownerTeam: null })

      expect(await repo.findByName('Vue')).toMatchObject({ type: 'library', lastReviewed: '2026-01-02', stewardTeamName: null })
      await expect(update({ name: 'Nope' })).rejects.toMatchObject({ statusCode: 404 })
    })

    it('deletes a technology and releases its components', async () => {
      await add.technology('Vue')
      const id = await add.component('vue', { technology: 'Vue' })
      await repo.delete('Vue', 'u', {})

      expect(await repo.exists('Vue')).toBe(false)
      expect((await ctx.db.select().from(components).where(eq(components.id, id)))[0]!.technologyId).toBeNull()
      expect(await ctx.db.$count(auditLogs, eq(auditLogs.operation, 'DELETE'))).toBe(1)
    })
  })
})
