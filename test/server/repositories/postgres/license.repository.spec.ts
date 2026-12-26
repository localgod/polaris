import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { auditLogs, licenses } from '../../../../server/database/schema'
import { PgLicenseRepository } from '../../../../server/repositories/postgres/license.repository'
import { PgWaiverRepository } from '../../../../server/repositories/postgres/waiver.repository'
import { factories } from '../../../fixtures/pg-factories'
import { getPgTestContext, truncateAll, type PgTestContext } from '../../../fixtures/pg-test-helper'

let ctx: PgTestContext
let repo: PgLicenseRepository
const add = factories(() => ctx.db)

beforeAll(async () => {
  ctx = await getPgTestContext()
  repo = new PgLicenseRepository(ctx.db)
})
afterAll(async () => { await ctx?.close() })
beforeEach(async (test) => {
  if (!ctx.available) return test.skip()
  await truncateAll(ctx.db)
})

const later = () => new Date(Date.now() + 60_000).toISOString()

describe('PgLicenseRepository', () => {
  describe('[contract] findAll()/count() with directOnly', () => {
    it('counts only direct use, and leaves out licences without any', async () => {
      await add.system('S')
      await add.license('MIT', await add.component('direct', { usedBy: { S: {} } }))
      await add.license('MIT', await add.component('transitive', { usedBy: { S: { isDirect: false } } }))
      await add.license('GPL', await add.component('gpl', { usedBy: { S: { isDirect: false } } }))
      const counts = async (directOnly?: boolean) => (await repo.findAll({ directOnly })).map(row => [row.id, row.componentCount])

      expect(await counts()).toEqual([['MIT', 2], ['GPL', 1]])
      expect(await repo.count()).toBe(2)
      expect(await counts(true)).toEqual([['MIT', 1]])
      expect(await repo.count({ directOnly: true })).toBe(1)
    })
  })

  describe('[contract] findViolations() treats unreviewed licences as not allowed (ADR-0005)', () => {
    beforeEach(async () => {
      if (!ctx.available) return
      await add.team('Web')
      await add.system('Shop', 'Web')
      await add.license('Denied', await add.component('a', { usedBy: { Shop: { scope: 'runtime' } } }), { allowed: false })
      await add.license('Unreviewed', await add.component('b', { usedBy: { Shop: { scope: 'dev', isDirect: false } } }))
      await add.license('Allowed', await add.component('c', { usedBy: { Shop: {} } }), { allowed: true })
    })
    const found = async (filters = {}) => {
      const { data, total } = await repo.findViolations(filters)
      return [data.map(row => row.licenseId), total]
    }

    it('reports denied and unreviewed licences, but not allowed ones', async () => {
      expect(await found()).toEqual([['Denied', 'Unreviewed'], 2])
      expect((await repo.findViolations()).data[0]).toMatchObject({ teamName: 'Web', systemName: 'Shop', componentName: 'a', waiver: null })
    })

    it('filters, sorts and pages', async () => {
      expect(await found({ directOnly: true })).toEqual([['Denied'], 1])
      expect(await found({ depScope: 'dev' })).toEqual([['Unreviewed'], 1])
      expect(await found({ search: 'UNREV' })).toEqual([['Unreviewed'], 1])
      expect(await found({ sortBy: 'licenseId', sortOrder: 'desc', limit: 1 })).toEqual([['Unreviewed'], 2])
    })

    it('hides waived violations unless asked for', async () => {
      const key = { systemName: 'Shop', componentPurl: 'pkg:npm/a@1.0.0', licenseId: 'Denied' }
      await new PgWaiverRepository(ctx.db).create('license', key, { reason: 'ok', expiresAt: later(), createdBy: 'u' })

      expect(await found()).toEqual([['Unreviewed'], 1])
      expect((await repo.findViolations({ includeWaived: true })).data[0]!.waiver).toMatchObject({ reason: 'ok' })
    })
  })

  describe('[contract] bulkUpdateAllowedStatus()', () => {
    beforeEach(async () => {
      if (!ctx.available) return
      await ctx.db.insert(licenses).values([{ id: 'A', name: 'A' }, { id: 'B', name: 'B', allowed: true }])
    })

    it('updates and audits every licence', async () => {
      expect(await repo.bulkUpdateAllowedStatus(['A', 'B', 'A'], true, 'u')).toBe(2)
      expect((await repo.getAllowedLicenses()).map(row => row.id)).toEqual(['A', 'B'])
      expect(await ctx.db.select().from(auditLogs).orderBy(auditLogs.entityId)).toMatchObject([
        { entityId: 'A', operation: 'ENABLE', previousStatus: 'disabled', newStatus: 'enabled', userId: 'u' },
        { entityId: 'B', previousStatus: 'enabled' }
      ])
      expect(await repo.bulkUpdateAllowedStatus(['A', 'B'], false)).toBe(2)
      expect(await repo.getAllowedLicenses()).toEqual([])
    })

    it('changes nothing when any licence does not exist', async () => {
      await expect(repo.bulkUpdateAllowedStatus(['A', 'Ghost'], true)).rejects.toThrow()
      expect((await repo.findById('A'))!.allowed).toBe(false)
      expect(await ctx.db.$count(auditLogs)).toBe(0)
      expect(await repo.bulkUpdateAllowedStatus([], true)).toBe(0)
    })
  })

  describe('[pin] reads and single updates', () => {
    it('filters, finds and summarizes', async () => {
      await ctx.db.insert(licenses).values([
        { id: 'MIT', name: 'MIT License', category: 'permissive', osiApproved: true, allowed: true, deprecated: false },
        { id: 'BSD', name: 'BSD', category: 'permissive', osiApproved: true, deprecated: true },
        { id: 'X', name: 'Custom' }
      ])
      const ids = async (filters: Parameters<PgLicenseRepository['findAll']>[0]) => (await repo.findAll(filters)).map(row => row.id)

      expect(await ids({ category: 'permissive' })).toEqual(['BSD', 'MIT'])
      expect(await ids({ osiApproved: true, deprecated: false })).toEqual(['MIT'])
      expect(await ids({ allowed: false })).toEqual(['BSD', 'X'])
      expect(await ids({ search: 'custom' })).toEqual(['X'])
      expect(await ids({ sortBy: 'name', sortOrder: 'desc', limit: 1, offset: 1 })).toEqual(['X'])
      expect(await repo.getStatistics()).toEqual({ total: 3, byCategory: { permissive: 2 }, osiApproved: 2, deprecated: 1 })
      expect(await repo.findById('nope')).toBeNull()
      expect(await repo.exists('MIT')).toBe(true)
      expect(await repo.updateAllowedStatus('nope', true)).toBe(false)
      expect(await repo.updateAllowedStatus('X', true)).toBe(true)
    })

    it('lists the components that use a licence', async () => {
      await add.system('S')
      await add.technology('T')
      await add.license('MIT', await add.component('b', { technology: 'T', usedBy: { S: {} } }))
      await add.license('MIT', await add.component('a'))

      const { data, total } = await repo.findComponentsByLicenseId('MIT', 1, 1)
      expect(total).toBe(2)
      expect(data).toMatchObject([{ name: 'b', systemCount: 1, technologyName: 'T' }])
    })
  })
})
