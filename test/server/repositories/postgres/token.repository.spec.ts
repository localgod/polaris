import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { teamMembers, teams, users } from '../../../../server/database/schema'
import { PgTokenRepository } from '../../../../server/repositories/postgres/token.repository'
import { getPgTestContext, truncateAll, type PgTestContext } from '../../../fixtures/pg-test-helper'

let ctx: PgTestContext
let repo: PgTokenRepository

beforeAll(async () => {
  ctx = await getPgTestContext()
  repo = new PgTokenRepository(ctx.db)
})
afterAll(async () => { await ctx?.close() })
beforeEach(async (test) => {
  if (!ctx.available) return test.skip()
  await truncateAll(ctx.db)
})

const token = (id: string, overrides: Partial<Parameters<PgTokenRepository['create']>[0]> = {}) => repo.create({
  id,
  tokenHash: `hash-${id}`,
  createdBy: 'owner',
  createdAt: '2026-01-01T00:00:00.000Z',
  expiresAt: '2026-02-01T00:00:00.000Z',
  description: null,
  type: 'user',
  ...overrides
})

beforeEach(async () => {
  if (!ctx.available) return
  await ctx.db.insert(users).values([
    { id: 'owner', email: 'owner@example.com', provider: 'github' },
    { id: 'other', email: 'other@example.com', provider: 'github' }
  ])
})

describe('PgTokenRepository', () => {
  describe('[pin] create()', () => {
    it('returns the stored token with ISO timestamps', async () => {
      expect(await token('t1', { description: 'CI', type: 'ci-cd' })).toEqual({
        id: 't1',
        tokenHash: 'hash-t1',
        createdBy: 'owner',
        createdAt: '2026-01-01T00:00:00.000Z',
        expiresAt: '2026-02-01T00:00:00.000Z',
        revoked: false,
        description: 'CI',
        type: 'ci-cd'
      })
    })

    it('fails when the owner does not exist', async () => {
      await expect(token('t1', { createdBy: 'nobody' })).rejects.toThrow()
    })
  })

  describe('[pin] findByHash()', () => {
    it('returns the token with its owner and their teams', async () => {
      await token('t1')
      const [team] = await ctx.db.insert(teams).values({ name: 'Platform', email: 'p@example.com' }).returning()
      await ctx.db.insert(teamMembers).values({ userId: 'owner', teamId: team!.id })

      const found = await repo.findByHash('hash-t1')

      expect(found!.token.id).toBe('t1')
      expect(found!.user).toEqual({
        id: 'owner', email: 'owner@example.com', role: 'user', orgAdmin: false,
        teams: [{ name: 'Platform', email: 'p@example.com' }]
      })
    })

    it('returns null for an unknown hash', async () => {
      expect(await repo.findByHash('nope')).toBeNull()
    })
  })

  describe('[contract] revoke()', () => {
    it('revokes a token for its owner, after which it no longer authenticates', async () => {
      await token('t1')

      expect(await repo.revoke('t1', 'owner')).toBe(true)
      expect(await repo.findByHash('hash-t1')).toBeNull()
      expect(await repo.countActive('owner')).toBe(0)
    })

    it('refuses to revoke a token that belongs to someone else', async () => {
      await token('t1')

      expect(await repo.revoke('t1', 'other')).toBe(false)
      expect(await repo.findByHash('hash-t1')).not.toBeNull()
    })
  })

  describe('[pin] listByUser()', () => {
    it("lists only that user's tokens, newest first and without hashes", async () => {
      await token('old', { createdAt: '2026-01-01T00:00:00.000Z' })
      await token('new', { createdAt: '2026-01-02T00:00:00.000Z' })
      await token('theirs', { createdBy: 'other' })

      const tokens = await repo.listByUser('owner')

      expect(tokens.map(t => t.id)).toEqual(['new', 'old'])
      expect(tokens[0]).not.toHaveProperty('tokenHash')
    })
  })
})
