import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { eq } from 'drizzle-orm'
import { apiTokens, auditLogs, teamManagers, teamMembers, teams, users } from '../../../../server/database/schema'
import { PgUserRepository } from '../../../../server/repositories/postgres/user.repository'
import { getPgTestContext, truncateAll, type PgTestContext } from '../../../fixtures/pg-test-helper'

let ctx: PgTestContext
let repo: PgUserRepository

beforeAll(async () => {
  ctx = await getPgTestContext()
  repo = new PgUserRepository(ctx.db)
})
afterAll(async () => { await ctx?.close() })
beforeEach(async (test) => {
  if (!ctx.available) return test.skip()
  await truncateAll(ctx.db)
})

const DAY = 24 * 60 * 60 * 1000

const addUser = (id: string, values: Partial<typeof users.$inferInsert> = {}) =>
  ctx.db.insert(users).values({ id, email: `${id}@example.com`, name: id, provider: 'github', ...values })

async function addTeams(...names: string[]) {
  const rows = await ctx.db.insert(teams).values(names.map(name => ({ name }))).returning()
  return Object.fromEntries(rows.map(row => [row.name, row.id]))
}

const signIn = (overrides: Partial<Parameters<PgUserRepository['createOrUpdateUser']>[0]> = {}) =>
  repo.createOrUpdateUser({
    id: 'u1', email: 'u1@example.com', name: 'User One', provider: 'github',
    avatarUrl: null, isSuperuser: false, role: 'user', ...overrides
  })

const invite = (overrides: Partial<Parameters<PgUserRepository['createPendingUser']>[0]> = {}) =>
  repo.createPendingUser({
    id: 'invite-1', email: 'new@example.com', name: null, avatarUrl: null, githubUsername: 'octocat',
    inviteToken: 'secret', expiryDays: 7, createdBy: 'admin', ...overrides
  })

describe('PgUserRepository', () => {
  describe('[pin] createOrUpdateUser()', () => {
    it('creates a user, then refreshes the profile on the next sign-in', async () => {
      await signIn()
      const created = await repo.findById('u1')
      await signIn({ email: 'changed@example.com', name: 'Changed' })
      const updated = await repo.findById('u1')

      expect(created).toMatchObject({ role: 'user', orgAdmin: false, teams: [], canManage: [] })
      expect(updated).toMatchObject({ email: 'changed@example.com', name: 'Changed', createdAt: created!.createdAt })
      expect(updated!.lastLogin).not.toBeNull()
    })

    it('grants superuser, and keeps it when a later sign-in is not a configured superuser', async () => {
      await signIn()
      await signIn({ isSuperuser: true })
      expect((await repo.findById('u1'))!.role).toBe('superuser')

      await signIn({ isSuperuser: false })
      expect((await repo.findById('u1'))!.role).toBe('superuser')
    })
  })

  describe('[pin] findById() and getAuthData()', () => {
    it('returns teams and management rights independently', async () => {
      await addUser('u1')
      const team = await addTeams('A', 'B')
      await ctx.db.insert(teamMembers).values([{ userId: 'u1', teamId: team.A! }, { userId: 'u1', teamId: team.B! }])
      await ctx.db.insert(teamManagers).values({ userId: 'u1', teamId: team.A! })

      const user = await repo.findById('u1')

      expect(user!.teams).toEqual([{ name: 'A', email: null }, { name: 'B', email: null }])
      expect(user!.canManage).toEqual(['A'])
      expect(await repo.getAuthData('u1')).toEqual({
        role: 'user', email: 'u1@example.com', orgAdmin: false, teams: user!.teams
      })
    })

    it('returns null for an unknown user', async () => {
      expect(await repo.findById('nobody')).toBeNull()
      expect(await repo.getAuthData('nobody')).toBeNull()
    })
  })

  describe('[pin] findAll() and findAllSummary()', () => {
    beforeEach(async () => {
      if (!ctx.available) return
      await addUser('old', { createdAt: new Date('2026-01-01'), name: 'Zoe 100%' })
      await addUser('new', { createdAt: new Date('2026-01-02'), name: 'Adam' })
      const team = await addTeams('A')
      await ctx.db.insert(teamMembers).values({ userId: 'old', teamId: team.A! })
    })

    it('lists the newest users first by default', async () => {
      expect((await repo.findAll()).map(u => u.id)).toEqual(['new', 'old'])
      expect((await repo.findAllSummary()).map(u => u.id)).toEqual(['new', 'old'])
    })

    it('sorts by allowed fields only', async () => {
      const ids = async (sortBy: string, sortOrder: 'asc' | 'desc') =>
        (await repo.findAllSummary({ sortBy, sortOrder })).map(u => u.id)

      expect(await ids('teamCount', 'desc')).toEqual(['old', 'new'])
      expect(await ids('name', 'asc')).toEqual(['new', 'old'])
      expect(await ids('constructor', 'asc')).toEqual(['new', 'old'])
    })

    it('searches name and email without case, treating % literally', async () => {
      const ids = async (search: string) => (await repo.findAllSummary(undefined, search)).map(u => u.id)

      expect(await ids('ADAM')).toEqual(['new'])
      expect(await ids('OLD@example')).toEqual(['old'])
      expect(await ids('%')).toEqual(['old'])
    })
  })

  describe('[pin] canManageTeam()', () => {
    it('requires a management right, not just membership', async () => {
      await addUser('u1')
      const team = await addTeams('Managed', 'Joined')
      await ctx.db.insert(teamManagers).values({ userId: 'u1', teamId: team.Managed! })
      await ctx.db.insert(teamMembers).values({ userId: 'u1', teamId: team.Joined! })

      expect(await repo.canManageTeam('u1', 'Managed')).toBe(true)
      expect(await repo.canManageTeam('u1', 'Joined')).toBe(false)
    })
  })

  describe('[contract] assignTeams()', () => {
    it('replaces memberships and audits each change against the user and the team', async () => {
      await addUser('u1')
      const team = await addTeams('Old', 'Kept', 'New')
      await ctx.db.insert(teamMembers).values([{ userId: 'u1', teamId: team.Old! }, { userId: 'u1', teamId: team.Kept! }])

      const user = await repo.assignTeams({ userId: 'u1', teams: ['Kept', 'New'], performedBy: 'admin' })

      expect(user.teams.map(t => t.name)).toEqual(['Kept', 'New'])
      const entries = await ctx.db.select().from(auditLogs).orderBy(auditLogs.operation)
      expect(entries).toHaveLength(2)
      expect(entries[0]).toMatchObject({
        operation: 'ADD_TEAM_MEMBER', entityType: 'User', entityId: 'u1',
        relatedTeamId: team.New, newStatus: 'New', userId: 'admin'
      })
      expect(entries[1]).toMatchObject({
        operation: 'REMOVE_TEAM_MEMBER', entityId: 'u1', relatedTeamId: team.Old, newStatus: 'Old', userId: 'admin'
      })
    })

    it('writes no audit entries when memberships are unchanged', async () => {
      await addUser('u1')
      const team = await addTeams('Same')
      await ctx.db.insert(teamMembers).values({ userId: 'u1', teamId: team.Same! })

      await repo.assignTeams({ userId: 'u1', teams: ['Same'], performedBy: 'admin' })

      expect(await ctx.db.$count(auditLogs)).toBe(0)
    })

    it('removes every membership when given no teams', async () => {
      await addUser('u1')
      const team = await addTeams('Old')
      await ctx.db.insert(teamMembers).values({ userId: 'u1', teamId: team.Old! })

      expect((await repo.assignTeams({ userId: 'u1', teams: [] })).teams).toEqual([])
    })
  })

  describe('[pin] assignTeams() details', () => {
    it('adds management rights without removing existing ones', async () => {
      await addUser('u1')
      const team = await addTeams('A', 'B')
      await ctx.db.insert(teamManagers).values({ userId: 'u1', teamId: team.A! })

      const user = await repo.assignTeams({ userId: 'u1', teams: [], canManage: ['A', 'B'] })

      expect(user.canManage).toEqual(['A', 'B'])
    })

    it('ignores unknown teams and does not audit them', async () => {
      await addUser('u1')

      expect((await repo.assignTeams({ userId: 'u1', teams: ['Ghost'] })).teams).toEqual([])
      expect(await ctx.db.$count(auditLogs)).toBe(0)
    })

    it('fails for an unknown user', async () => {
      await expect(repo.assignTeams({ userId: 'nobody', teams: [] })).rejects.toThrow()
    })
  })

  describe('[pin] invites', () => {
    it('can be found by token or username until claimed, then becomes an active user', async () => {
      const pending = await invite()
      const team = await addTeams('A')
      await ctx.db.insert(teamMembers).values({ userId: 'invite-1', teamId: team.A! })

      const daysLeft = (Date.parse(pending.inviteExpiresAt!) - Date.now()) / DAY
      expect(daysLeft).toBeGreaterThan(6.9)
      expect(daysLeft).toBeLessThan(7.1)
      expect((await repo.findByInviteToken('secret'))!.id).toBe('invite-1')
      expect((await repo.findPendingByUsername('octocat'))!.id).toBe('invite-1')

      await repo.claimInvite({
        pendingId: 'invite-1', realId: '42', email: 'real@example.com', name: 'Octo', avatarUrl: null, isSuperuser: false
      })

      expect(await repo.findByInviteToken('secret')).toBeNull()
      expect(await repo.findPendingByUsername('octocat')).toBeNull()
      expect(await repo.findById('invite-1')).toBeNull()
      expect(await repo.findById('42')).toMatchObject({ email: 'real@example.com', teams: [{ name: 'A', email: null }] })
      const operations = await ctx.db.select({ operation: auditLogs.operation }).from(auditLogs).orderBy(auditLogs.timestamp)
      expect(operations.map(row => row.operation)).toEqual(['CREATE_INVITE', 'CLAIM_INVITE'])
    })

    it('does not match an expired invite by username, but does match one without expiry', async () => {
      await invite({ expiryDays: null })
      expect(await repo.findPendingByUsername('octocat')).not.toBeNull()

      await ctx.db.update(users).set({ inviteExpiresAt: new Date(Date.now() - DAY) })
      expect(await repo.findPendingByUsername('octocat')).toBeNull()
    })
  })

  describe('[pin] updateRole() and updateOrgAdmin()', () => {
    it('updates the user and audits the previous and new value', async () => {
      await addUser('u1')

      expect((await repo.updateRole({ userId: 'u1', role: 'superuser', performedBy: 'admin' }))!.role).toBe('superuser')
      expect((await repo.updateOrgAdmin({ userId: 'u1', orgAdmin: true, performedBy: 'admin' }))!.orgAdmin).toBe(true)

      const entries = await ctx.db.select().from(auditLogs).orderBy(auditLogs.timestamp)
      expect(entries).toMatchObject([
        { operation: 'CHANGE_ROLE', previousStatus: 'user', newStatus: 'superuser' },
        { operation: 'CHANGE_ORG_ADMIN', previousStatus: 'false', newStatus: 'true' }
      ])
    })

    it('returns null for an unknown user', async () => {
      expect(await repo.updateRole({ userId: 'nobody', role: 'user', performedBy: 'admin' })).toBeNull()
      expect(await repo.updateOrgAdmin({ userId: 'nobody', orgAdmin: true, performedBy: 'admin' })).toBeNull()
    })
  })

  describe('[pin] deleteUser()', () => {
    it('deletes the user with their tokens and reports whether anything was deleted', async () => {
      await addUser('u1')
      await ctx.db.insert(apiTokens).values({ id: 't1', userId: 'u1', tokenHash: 'h' })

      expect(await repo.deleteUser('u1')).toBe(true)
      expect(await ctx.db.$count(apiTokens)).toBe(0)
      expect(await repo.deleteUser('u1')).toBe(false)
    })
  })

  describe('[contract] audit writes are best-effort (ADR-0009)', () => {
    it('keeps the change when its audit entry cannot be written', async () => {
      await addUser('u1')

      // Postgres rejects NUL characters in text, so only the audit insert fails.
      const user = await repo.updateRole({ userId: 'u1', role: 'superuser', performedBy: 'bad\u0000id' })

      expect(user!.role).toBe('superuser')
      const [stored] = await ctx.db.select().from(users).where(eq(users.id, 'u1'))
      expect(stored!.role).toBe('superuser')
      expect(await ctx.db.$count(auditLogs)).toBe(0)
    })
  })
})
