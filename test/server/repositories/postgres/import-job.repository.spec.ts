import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { importJobItems } from '../../../../server/database/schema'
import { PgImportJobRepository } from '../../../../server/repositories/postgres/import-job.repository'
import { getPgTestContext, truncateAll, type PgTestContext } from '../../../fixtures/pg-test-helper'

let ctx: PgTestContext
let repo: PgImportJobRepository

beforeAll(async () => {
  ctx = await getPgTestContext()
  repo = new PgImportJobRepository(ctx.db)
})
afterAll(async () => { await ctx?.close() })
beforeEach(async (test) => {
  if (!ctx.available) return test.skip()
  await truncateAll(ctx.db)
})

const create = (organization = 'acme') =>
  repo.create({ type: 'github-org', requestedBy: 'u', organization, filters: { language: 'Vue' }, dryRun: true })
const item = (name: string) => ({ repositoryFullName: `acme/${name}`, repositoryUrl: `https://github.com/acme/${name}` })

describe('[pin] PgImportJobRepository', () => {
  it('follows a job from start to finish', async () => {
    const job = await create()
    expect(job).toMatchObject({ status: 'queued', filters: { language: 'Vue' }, dryRun: true, total: 0, startedAt: null, items: [] })

    await repo.markRunning(job.id)
    await repo.createItems(job.id, [item('b'), item('a'), { ...item('c'), status: 'skipped', message: 'Exists' }])
    await repo.markItemRunning(job.id, 'acme/a')
    await repo.markItemFinished(job.id, 'acme/a', 'imported', { systemName: 'a', manifestsFound: 2, componentsAdded: 3 })
    await repo.markItemFinished(job.id, 'acme/b', 'failed', { message: 'No access' })
    await repo.markItemFinished(job.id, 'acme/unknown', 'failed', {})
    await repo.markCompleted(job.id)

    const found = (await repo.findById(job.id))!
    expect(found).toMatchObject({ status: 'completed', total: 3, completed: 2, failed: 1, skipped: 0 })
    expect(found.startedAt).not.toBeNull()
    expect(found.finishedAt).not.toBeNull()
    expect(found.items).toMatchObject([
      { repositoryFullName: 'acme/a', status: 'imported', systemName: 'a', manifestsFound: 2, componentsAdded: 3, componentsUpdated: 0 },
      { repositoryFullName: 'acme/b', status: 'failed', message: 'No access', startedAt: null },
      { repositoryFullName: 'acme/c', status: 'skipped', message: 'Exists' }
    ])
    expect(found.items[2]!.finishedAt).not.toBeNull()
  })

  it('records why a job failed', async () => {
    const { id } = await create()
    await repo.createItems(id, [])
    await repo.markFailed(id, 'boom')
    expect(await repo.findById(id)).toMatchObject({ status: 'failed', error: 'boom', total: 0 })
  })

  it('cancels an unfinished job with its remaining items, but not a finished one', async () => {
    const { id } = await create()
    await repo.createItems(id, [item('a'), item('b')])
    await repo.markItemFinished(id, 'acme/a', 'imported', {})
    await repo.markCancelled(id)
    await repo.cancelPendingItems(id)

    const found = (await repo.findById(id))!
    expect(found).toMatchObject({ status: 'cancelled', error: 'Cancelled by admin', skipped: 1 })
    expect(found.items.map(row => row.status)).toEqual(['imported', 'skipped'])

    const done = await create()
    await repo.markCompleted(done.id)
    await repo.markCancelled(done.id)
    expect(await repo.getStatus(done.id)).toBe('completed')
  })

  it('lists newest first, filtered and paged', async () => {
    const first = await create('Acme')
    const second = await create('Other')
    await repo.markRunning(second.id)
    const ids = async (filters = {}) => (await repo.findAll(filters)).jobs.map(job => job.id)

    expect(await ids()).toEqual([second.id, first.id])
    expect(await ids({ statuses: ['running', 'failed'] })).toEqual([second.id])
    expect(await ids({ search: ' acme ' })).toEqual([first.id])
    expect(await ids({ skip: 1, limit: 1 })).toEqual([first.id])
    expect((await repo.findAll({ limit: 1 })).total).toBe(2)
  })

  it('deletes a job with its items, and copes with unknown ids', async () => {
    const { id } = await create()
    await repo.createItems(id, [item('a')])
    await repo.delete(id)

    expect(await repo.findById(id)).toBeNull()
    expect(await ctx.db.$count(importJobItems)).toBe(0)
    expect(await repo.getStatus('not-an-id')).toBeNull()
    await expect(repo.delete('not-an-id')).resolves.toBeUndefined()
  })
})
