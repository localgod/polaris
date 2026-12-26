import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { auditLogs, systems, teamMembers, teams, technologies, users } from '../../../../server/database/schema'
import { PgTeamRepository } from '../../../../server/repositories/postgres/team.repository'
import { getPgTestContext, truncateAll, type PgTestContext } from '../../../fixtures/pg-test-helper'

let ctx: PgTestContext
let repo: PgTeamRepository

beforeAll(async () => {
  ctx = await getPgTestContext()
  repo = new PgTeamRepository(ctx.db)
})
afterAll(async () => { await ctx?.close() })
beforeEach(async (test) => {
  if (!ctx.available) return test.skip()
  await truncateAll(ctx.db)
})

async function addTeams(...names: string[]) {
  const rows = await ctx.db.insert(teams).values(names.map(name => ({ name }))).returning()
  return Object.fromEntries(rows.map(row => [row.name, row.id]))
}

describe('PgTeamRepository', () => {
  describe('[pin] findAll()', () => {
    it('counts members, systems and technologies separately', async () => {
      const team = await addTeams('Busy', 'Empty')
      await ctx.db.insert(users).values(['a', 'b'].map(id => ({ id, email: '', provider: 'github' })))
      await ctx.db.insert(teamMembers).values(['a', 'b'].map(userId => ({ userId, teamId: team.Busy! })))
      await ctx.db.insert(systems).values(['s1', 's2', 's3'].map(name => ({ name, ownerTeamId: team.Busy })))
      await ctx.db.insert(technologies).values({ name: 'Vue', stewardTeamId: team.Busy })

      const { data, total } = await repo.findAll()

      expect(total).toBe(2)
      expect(data).toEqual([
        { name: 'Busy', email: null, responsibilityArea: null, memberCount: 2, systemCount: 3, technologyCount: 1 },
        { name: 'Empty', email: null, responsibilityArea: null, memberCount: 0, systemCount: 0, technologyCount: 0 }
      ])
    })

    it('pages and searches, reporting the total before paging', async () => {
      await addTeams('Platform A', 'Platform B', 'Platform C', 'Design')

      const { data, total } = await repo.findAll({ sortBy: 'name', sortOrder: 'desc' }, 1, 1, 'PLATFORM')

      expect(data.map(team => team.name)).toEqual(['Platform B'])
      expect(total).toBe(3)
    })
  })

  describe('[pin] create(), update() and delete()', () => {
    it('writes an audit entry for each change', async () => {
      await repo.create({ name: 'Old', email: null, responsibilityArea: 'Web', userId: 'admin' })
      const changes = { name: { before: 'Old', after: 'New' } }
      const renamed = await repo.update({
        name: 'Old', newName: 'New', email: 'new@example.com', responsibilityArea: 'Web',
        changedFields: ['name'], changes, userId: 'admin', realUserId: 'real'
      })
      expect(renamed).toBe('New')
      expect(await repo.findAllNames()).toEqual(['New'])
      expect(await repo.exists('Old')).toBe(false)
      expect(await repo.exists('New')).toBe(true)

      await repo.delete('New', 'admin', {})
      expect(await repo.exists('New')).toBe(false)

      const entries = await ctx.db.select().from(auditLogs).orderBy(auditLogs.timestamp)
      expect(entries).toMatchObject([
        { operation: 'CREATE', entityType: 'Team', entityId: 'Old', changes: { responsibilityArea: { before: null, after: 'Web' } } },
        { operation: 'UPDATE', entityId: 'New', changedFields: ['name'], changes, realUserId: 'real' },
        { operation: 'DELETE', entityId: 'New', userId: 'admin' }
      ])
    })

    it('fails to update an unknown team', async () => {
      await expect(repo.update({
        name: 'Ghost', newName: 'Ghost', email: null, responsibilityArea: null, changedFields: [], changes: {}, userId: 'admin'
      })).rejects.toThrow()
    })

    it('leaves owned systems and stewarded technologies in place when their team is deleted', async () => {
      const team = await addTeams('Leaving')
      await ctx.db.insert(systems).values({ name: 'Shop', ownerTeamId: team.Leaving })
      await ctx.db.insert(technologies).values({ name: 'Vue', stewardTeamId: team.Leaving })

      await repo.delete('Leaving', 'admin', {})

      expect(await repo.findStewardshipGaps()).toEqual({
        unstewardedTechnologies: 1, sampleTechnologies: ['Vue'], unownedSystems: 1, sampleSystems: ['Shop']
      })
    })
  })

  describe('[pin] ownership and stewardship', () => {
    beforeEach(async () => {
      if (!ctx.available) return
      const team = await addTeams('Owner', 'Other')
      await ctx.db.insert(systems).values([{ name: 'Shop', ownerTeamId: team.Owner }, { name: 'Orphan' }])
      await ctx.db.insert(technologies).values([{ name: 'Vue', stewardTeamId: team.Owner }, { name: 'Loose' }])
    })

    it('checks whether any of the given teams owns a system or stewards a technology', async () => {
      expect(await repo.ownsSystem(['Other', 'Owner'], 'Shop')).toBe(true)
      expect(await repo.ownsSystem(['Other'], 'Shop')).toBe(false)
      expect(await repo.ownsSystem([], 'Shop')).toBe(false)
      expect(await repo.stewardsTechnology(['Other', 'Owner'], 'Vue')).toBe(true)
      expect(await repo.stewardsTechnology(['Other'], 'Vue')).toBe(false)
      expect(await repo.stewardsTechnology([], 'Vue')).toBe(false)
    })

    it('counts owned systems', async () => {
      expect(await repo.countOwnedSystems('Owner')).toBe(1)
      expect(await repo.countOwnedSystems('Other')).toBe(0)
    })

    it('reports only unassigned systems and technologies as gaps', async () => {
      expect(await repo.findStewardshipGaps()).toEqual({
        unstewardedTechnologies: 1, sampleTechnologies: ['Loose'], unownedSystems: 1, sampleSystems: ['Orphan']
      })
    })
  })
})
