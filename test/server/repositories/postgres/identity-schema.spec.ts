import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { eq, sql } from 'drizzle-orm'
import { apiTokens, teamManagers, teamMembers, teams, users } from '../../../../server/database/schema'
import { assertTestDatabase, getPgTestContext, truncateAll, type PgTestContext } from '../../../fixtures/pg-test-helper'

let ctx: PgTestContext

beforeAll(async () => { ctx = await getPgTestContext() })
afterAll(async () => { await ctx?.close() })
beforeEach(async (test) => {
  if (!ctx.available) return test.skip()
  await truncateAll(ctx.db)
})

/** One user who is a member and manager of one team and owns one token. */
async function seedUserWithTeam(userId: string) {
  await ctx.db.insert(users).values({ id: userId, email: 'user@example.com', provider: 'github' })
  const [team] = await ctx.db.insert(teams).values({ name: 'Platform' }).returning()
  await ctx.db.insert(teamMembers).values({ userId, teamId: team!.id })
  await ctx.db.insert(teamManagers).values({ userId, teamId: team!.id })
  await ctx.db.insert(apiTokens).values({ id: 'token-1', userId, tokenHash: 'hash-1' })
  return team!
}

describe('[contract] identity schema (ADR-0009)', () => {
  it('keeps memberships, management rights and tokens when an invite is claimed under a new user id', async () => {
    await seedUserWithTeam('invite-1')

    await ctx.db.update(users).set({ id: '12345' }).where(eq(users.id, 'invite-1'))

    expect(await ctx.db.select({ userId: teamMembers.userId }).from(teamMembers)).toEqual([{ userId: '12345' }])
    expect(await ctx.db.select({ userId: teamManagers.userId }).from(teamManagers)).toEqual([{ userId: '12345' }])
    expect(await ctx.db.select({ userId: apiTokens.userId }).from(apiTokens)).toEqual([{ userId: '12345' }])
  })

  it('deletes tokens and memberships with their user, but keeps the team', async () => {
    await seedUserWithTeam('user-1')

    await ctx.db.delete(users).where(eq(users.id, 'user-1'))

    expect(await ctx.db.$count(apiTokens)).toBe(0)
    expect(await ctx.db.$count(teamMembers)).toBe(0)
    expect(await ctx.db.$count(teamManagers)).toBe(0)
    expect(await ctx.db.$count(teams)).toBe(1)
  })

  it('deletes memberships with their team, but keeps the user and tokens', async () => {
    const team = await seedUserWithTeam('user-1')

    await ctx.db.delete(teams).where(eq(teams.id, team.id))

    expect(await ctx.db.$count(teamMembers)).toBe(0)
    expect(await ctx.db.$count(teamManagers)).toBe(0)
    expect(await ctx.db.$count(users)).toBe(1)
    expect(await ctx.db.$count(apiTokens)).toBe(1)
  })
})

describe('[contract] database locale (ADR-0009)', () => {
  it('sorts text by code point, as Neo4j does', async () => {
    await ctx.db.insert(teams).values(['b', 'a', 'B', 'Å', 'A'].map(name => ({ name })))

    const rows = await ctx.db.select({ name: teams.name }).from(teams).orderBy(teams.name)

    expect(rows.map(row => row.name)).toEqual(['A', 'B', 'a', 'b', 'Å'])
  })

  it('still lower-cases non-ASCII letters, which case-insensitive search relies on', async () => {
    const [row] = await ctx.db.execute<{ value: string }>(sql`select lower('ÅØ') as value`)
    expect(row!.value).toBe('åø')
  })
})

describe('[pin] assertTestDatabase()', () => {
  it('refuses a database whose name does not end in _test', () => {
    expect(() => assertTestDatabase('postgres://u:p@localhost:5432/polaris')).toThrow()
    expect(assertTestDatabase('postgres://u:p@localhost:5432/polaris_test')).toBe('polaris_test')
  })
})
