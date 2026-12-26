import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { auditLogs, users } from '../../../../server/database/schema'
import { PgAuditLogRepository } from '../../../../server/repositories/postgres/audit-log.repository'
import { getPgTestContext, truncateAll, type PgTestContext } from '../../../fixtures/pg-test-helper'

let ctx: PgTestContext
let repo: PgAuditLogRepository

beforeAll(async () => {
  ctx = await getPgTestContext()
  repo = new PgAuditLogRepository(ctx.db)
})
afterAll(async () => { await ctx?.close() })
beforeEach(async (test) => {
  if (!ctx.available) return test.skip()
  await truncateAll(ctx.db)
})

const entry = (operation: string, day: number, values: Partial<typeof auditLogs.$inferInsert> = {}) => ({
  operation, entityType: 'Team', entityId: 'T', source: 'API', timestamp: new Date(Date.UTC(2026, 0, day)), ...values
})

describe('[pin] PgAuditLogRepository', () => {
  beforeEach(async () => {
    if (!ctx.available) return
    await ctx.db.insert(users).values({ id: 'u1', name: 'Ada', email: 'ada@example.com', provider: 'github' })
    await ctx.db.insert(auditLogs).values([
      entry('CREATE', 1, { userId: 'u1' }), entry('UPDATE', 3, { userId: 'gone' }), entry('DELETE', 2, { entityType: 'System' })
    ])
  })

  it('lists newest first, with the name of a user who still exists', async () => {
    const logs = await repo.findAll()

    expect(logs.map(log => [log.operation, log.userName])).toEqual([['UPDATE', null], ['DELETE', null], ['CREATE', 'Ada']])
    expect(logs[0]).toMatchObject({ timestamp: '2026-01-03T00:00:00.000Z', changedFields: [], changes: null })
  })

  it('filters, sorts and pages', async () => {
    const operations = async (filters: Parameters<PgAuditLogRepository['findAll']>[0]) =>
      (await repo.findAll(filters)).map(log => log.operation)

    expect(await operations({ entityType: 'Team', operation: 'CREATE', userId: 'u1' })).toEqual(['CREATE'])
    expect(await operations({ sortBy: 'operation', sortOrder: 'asc', limit: 1, offset: 1 })).toEqual(['DELETE'])
    expect(await repo.count({ entityType: 'Team' })).toBe(2)
    expect(await repo.getEntityTypes()).toEqual(['System', 'Team'])
    expect(await repo.getOperations()).toEqual(['CREATE', 'DELETE', 'UPDATE'])
  })

  it('stores a standalone entry', async () => {
    const changes = { name: { before: null, after: 'x' } }
    await repo.create({ operation: 'LOGIN', entityType: 'User', entityId: 'u1', entityLabel: 'Ada', userId: 'u1', changes })

    expect((await repo.findAll({ operation: 'LOGIN' }))[0]).toMatchObject({ source: 'API', changes })
  })
})
