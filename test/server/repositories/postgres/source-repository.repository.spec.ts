import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { repositories } from '../../../../server/database/schema'
import { PgSourceRepositoryRepository } from '../../../../server/repositories/postgres/source-repository.repository'
import { factories } from '../../../fixtures/pg-factories'
import { getPgTestContext, truncateAll, type PgTestContext } from '../../../fixtures/pg-test-helper'

let ctx: PgTestContext
let repo: PgSourceRepositoryRepository
const add = factories(() => ctx.db)

beforeAll(async () => {
  ctx = await getPgTestContext()
  repo = new PgSourceRepositoryRepository(ctx.db)
})
afterAll(async () => { await ctx?.close() })
beforeEach(async (test) => {
  if (!ctx.available) return test.skip()
  await truncateAll(ctx.db)
})

describe('[pin] PgSourceRepositoryRepository', () => {
  it('creates a repository linked to a system, then finds it', async () => {
    await add.system('Shop')
    const created = await repo.createWithSystem({ url: 'https://example.com/shop', name: 'shop', systemName: 'Shop' })

    expect(created).toMatchObject({ url: 'https://example.com/shop', name: 'shop', lastSbomScanAt: null, systemCount: 1 })
    expect(await repo.findByUrl('https://example.com/shop')).toEqual(created)
    expect(await repo.findAll()).toEqual([created])
    expect(await repo.findByUrl('https://example.com/other')).toBeNull()
  })

  it('stores nothing when the system does not exist', async () => {
    await expect(repo.createWithSystem({ url: 'https://example.com/x', name: 'x', systemName: 'Ghost' })).rejects.toThrow()
    expect(await ctx.db.$count(repositories)).toBe(0)
  })

  it('records the time of the last scan', async () => {
    await ctx.db.insert(repositories).values({ url: 'https://example.com/shop', name: 'shop' })
    await repo.updateLastScan('https://example.com/shop')

    expect((await repo.findByUrl('https://example.com/shop'))!.lastSbomScanAt).not.toBeNull()
  })
})
