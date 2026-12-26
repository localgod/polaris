import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { componentAdvisories, healthRefreshJobItems, healthSnapshots, systems } from '../../../../server/database/schema'
import { PgHealthRefreshRepository } from '../../../../server/repositories/postgres/health-refresh.repository'
import { PgDashboardRepository } from '../../../../server/repositories/postgres/dashboard.repository'
import { factories } from '../../../fixtures/pg-factories'
import { getPgTestContext, truncateAll, type PgTestContext } from '../../../fixtures/pg-test-helper'

let ctx: PgTestContext
let repo: PgHealthRefreshRepository
const add = factories(() => ctx.db)

beforeAll(async () => {
  ctx = await getPgTestContext()
  repo = new PgHealthRefreshRepository(ctx.db)
})
afterAll(async () => { await ctx?.close() })
beforeEach(async (test) => {
  if (!ctx.available) return test.skip()
  await truncateAll(ctx.db)
})

const purl = (name: string) => `pkg:npm/${name}@1.0.0`
const snapshot = (name: string, values: Record<string, unknown>, advisories?: string[]) => repo.upsertHealthSnapshot({
  componentPurl: purl(name),
  componentName: name,
  values,
  advisories: advisories?.map(id => ({
    id, aliases: [`CVE-${id}`], summary: 's', cvssVector: null, cvssScore: 9.8, advisoryUrl: 'https://osv.dev',
    publishedAt: '2026-05-01T00:00:00Z', modifiedAt: null, source: 'OSV.dev'
  }))
})

/** Shop uses a and b directly, and c through another package. Nothing uses d. */
beforeEach(async () => {
  if (!ctx.available) return
  await add.system('Shop')
  await add.system('Blog')
  await add.component('a', { usedBy: { Shop: {}, Blog: {} } })
  await add.component('b', { usedBy: { Shop: {} } })
  await add.component('c', { usedBy: { Shop: { isDirect: false } } })
  await add.component('d')
})

describe('PgHealthRefreshRepository', () => {
  describe('[contract] enqueueForSystem() and upsertHealthSnapshot()', () => {
    it('adds one item for each component the system uses', async () => {
      const job = (await repo.findById(await repo.enqueueForSystem('Blog', 'corr')))!

      expect(job).toMatchObject({ status: 'queued', trigger: 'sbom_import', systemName: 'Blog', totalItems: 1, correlationId: 'corr' })
      expect(job.items).toMatchObject([{ componentPurl: purl('a'), componentVersion: '1.0.0', status: 'pending', failedSources: [] }])
    })

    it('adds every component in use once when no system is given', async () => {
      const job = (await repo.findById(await repo.enqueueAll()))!
      expect(job).toMatchObject({ trigger: 'scheduled', systemName: null, totalItems: 3 })
      expect(job.items.map(item => item.componentName)).toEqual(['a', 'b', 'c'])
    })

    it('updates the given values and replaces the advisories', async () => {
      await snapshot('a', { eolStatus: 'active', vulnerabilityTotal: 1, eolRefreshedAt: '2026-01-01T00:00:00.000Z' }, ['old'])
      await snapshot('a', { vulnerabilityTotal: 2 }, ['new', 'new'])
      await snapshot('a', { isDeprecated: true })

      expect(await ctx.db.select().from(healthSnapshots)).toMatchObject([
        { eolStatus: 'active', vulnerabilityTotal: 2, isDeprecated: true, eolRefreshedAt: new Date('2026-01-01') }
      ])
      expect((await ctx.db.select().from(componentAdvisories)).map(row => row.advisoryId)).toEqual(['new'])

      await snapshot('a', {}, [])
      expect(await ctx.db.$count(componentAdvisories)).toBe(0)
    })

    it('ignores components that no longer exist, and rejects values it cannot store', async () => {
      await snapshot('gone', { eolStatus: 'active' })
      expect(await ctx.db.$count(healthSnapshots)).toBe(0)
      await expect(snapshot('a', { typo: 1 })).rejects.toThrow('typo')
    })
  })

  describe('[pin] claimNextQueuedJob()', () => {
    it('gives each job to one worker, oldest first', async () => {
      const first = await repo.enqueueForSystem('Shop')
      const second = await repo.enqueueForSystem('Blog')

      const claimed = await Promise.all([repo.claimNextQueuedJob(), repo.claimNextQueuedJob()])

      expect(claimed.sort()).toEqual([first, second].sort())
      expect(await repo.claimNextQueuedJob()).toBeNull()
      expect(await repo.findById(first)).toMatchObject({ status: 'running', error: null })
    })
  })

  describe('[pin] job progress', () => {
    it('counts finished items, and completes only when none are left', async () => {
      const id = await repo.enqueueForSystem('Shop')
      const [a, b, c] = await repo.getPendingItems(id)
      await repo.markItemRunning(id, a!.id)
      await repo.markItemFinished(id, a!.id, 'failed', { failedSources: ['OSV.dev'], failedFields: ['x'], errorSummary: 'boom' })
      await repo.markItemFinished(id, b!.id, 'refreshed')
      await repo.markJobCompletedIfDone(id)

      expect(await repo.findById(id)).toMatchObject({ status: 'queued', completedItems: 2, failedItems: 1 })
      expect((await repo.getPendingItems(id, 5)).map(item => item.id)).toEqual([c!.id])

      await repo.markItemFinished(id, c!.id, 'skipped')
      await repo.markJobCompletedIfDone(id)
      const done = (await repo.findById(id))!
      expect(done).toMatchObject({ status: 'completed', completedItems: 3 })
      expect(done.items[0]).toMatchObject({ status: 'failed', failedSources: ['OSV.dev'], failedFields: ['x'], errorSummary: 'boom' })
    })

    it('cancels an unfinished job with its items, but not a finished one', async () => {
      const id = await repo.enqueueForSystem('Shop')
      await repo.markCancelled(id)
      await repo.cancelPendingItems(id)
      const cancelled = (await repo.findById(id))!
      expect(cancelled.status).toBe('cancelled')
      expect(cancelled.items.every(item => item.status === 'skipped' && item.finishedAt)).toBe(true)

      const empty = await repo.enqueueForSystem('Unknown')
      await repo.markJobCompletedIfDone(empty)
      await repo.markCancelled(empty)
      expect(await repo.getStatus(empty)).toBe('completed')
    })

    it('lists, filters and deletes jobs', async () => {
      const shop = await repo.enqueueForSystem('Shop')
      const blog = await repo.enqueueForSystem('Blog')
      await repo.markJobFailed(blog, 'boom')
      const ids = async (filters = {}) => (await repo.findAll(filters)).jobs.map(job => job.id)

      expect(await ids()).toEqual([blog, shop])
      expect(await ids({ statuses: ['failed'] })).toEqual([blog])
      expect(await ids({ search: 'SHO' })).toEqual([shop])
      expect(await repo.findAll({ limit: 1 })).toMatchObject({ total: 2, jobs: [{ id: blog, error: 'boom' }] })

      await repo.delete(shop)
      expect(await repo.findById(shop)).toBeNull()
      expect(await ctx.db.$count(healthRefreshJobItems, eq(healthRefreshJobItems.jobId, shop))).toBe(0)
      expect(await repo.getStatus('not-an-id')).toBeNull()
    })
  })

  describe('[pin] dashboards', () => {
    beforeEach(async () => {
      if (!ctx.available) return
      await ctx.db.update(systems).set({ businessCriticality: 'critical' }).where(eq(systems.name, 'Shop'))
      await snapshot('a', { vulnerabilityTotal: 3, vulnerabilityCritical: 1, vulnerabilityHigh: 2, vulnerabilityRefreshedAt: new Date().toISOString() }, ['X'])
      await snapshot('b', { eolStatus: 'unsupported', eolRefreshedAt: '2026-01-01T00:00:00.000Z', vulnerabilityRefreshedAt: new Date().toISOString() })
      await snapshot('c', { eolStatus: 'approaching_eol', vulnerabilityTotal: 1 })
      await snapshot('d', { eolStatus: 'unsupported' })
    })

    it('summarizes health across systems', async () => {
      expect(await repo.getDashboardSummary()).toEqual({
        vulnerabilityExposure: {
          vulnerableComponents: 2, criticalComponents: 1, highComponents: 1, affectedSystems: 2, criticalVulnerabilities: 1, highVulnerabilities: 2
        },
        advisoryHotspots: [{ id: 'X', aliases: ['CVE-X'], summary: 's', cvssScore: 9.8, affectedComponents: 1, affectedSystems: 2 }],
        refreshCoverage: { totalComponents: 2, refreshedComponents: 2, staleComponents: 1, neverCheckedComponents: 0, failedItems: 0 },
        criticalSystemsAtRisk: { systems: 1, criticalSystems: 1, highSystems: 0, affectedComponents: 2 },
        eolExposure: { total: 1, topItems: [{ name: 'b', version: '1.0.0', systemCount: 1 }] }
      })
    })

    it('counts what the front page shows', async () => {
      await add.component('b', { version: '2.0.0', usedBy: { Blog: {} } })
      await add.license('MIT', await add.component('e'), { category: 'permissive' })

      expect(await new PgDashboardRepository(ctx.db).getCounts()).toEqual({
        technologies: 0, systems: 2, components: 2, versionConstraints: 0,
        criticality: { critical: 1, high: 0, medium: 0, low: 0 },
        licenses: { total: 1, permissive: 1, copyleft: 0 },
        lifecycle: { unsupported: 2, approaching: 1, systems: 1 }
      })
    })
  })
})
