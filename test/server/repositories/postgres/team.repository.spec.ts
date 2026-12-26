import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import {
  auditLogs, policyExceptions, repositories, systemRepositories, systems, teamManagers, teamMembers, teams, users, versionConstraints, versionConstraintTeams
} from '../../../../server/database/schema'
import { PgSBOMRepository } from '../../../../server/repositories/postgres/sbom.repository'
import { PgTeamRepository } from '../../../../server/repositories/postgres/team.repository'
import { PgViolationRepository } from '../../../../server/repositories/postgres/violation.repository'
import { PgWaiverRepository } from '../../../../server/repositories/postgres/waiver.repository'
import { factories } from '../../../fixtures/pg-factories'
import { getPgTestContext, truncateAll, type PgTestContext } from '../../../fixtures/pg-test-helper'

let ctx: PgTestContext
let repo: PgTeamRepository
const add = factories(() => ctx.db)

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
      await add.technology('Vue', 'Busy')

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
      await add.technology('Vue', 'Leaving')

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
      await add.technology('Vue', 'Owner')
      await add.technology('Loose')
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

  describe('[contract] checkApproval() (ADR-0008)', () => {
    beforeEach(async () => {
      if (!ctx.available) return
      await add.team('Web')
      await add.technology('Vue')
    })

    it('is unclassified without a policy, which differs from eliminate', async () => {
      expect((await repo.checkApproval('Web', 'Vue'))!.approval).toMatchObject({ level: 'unclassified', time: 'unclassified', policyId: null })
      const policyId = await add.policy('Vue', 'eliminate', { rationale: 'old' })
      expect(await repo.checkApproval('Web', 'Vue')).toMatchObject({
        team: 'Web', technology: 'Vue', approval: { level: 'policy', time: 'eliminate', notes: 'old', policyId, exceptionId: null }
      })
      expect(await repo.checkApproval('Web', 'Nope')).toBeNull()
    })

    it('applies an exception for this team in its environment', async () => {
      const policyId = await add.policy('Vue', 'eliminate')
      await ctx.db.insert(policyExceptions).values({
        policyId, time: 'tolerate', scope: 'team', scopeName: 'Web', environment: 'prod', reason: 'r', approver: 'a', expiresAt: new Date(Date.now() + 60_000)
      })
      const time = async (team: string, environment?: string) => (await repo.checkApproval(team, 'Vue', environment))!.approval.time

      await add.team('Data')
      expect(await time('Web', 'prod')).toBe('tolerate')
      expect(await time('Web')).toBe('tolerate')
      expect(await time('Web', 'dev')).toBe('eliminate')
      expect(await time('Data', 'prod')).toBe('eliminate')
    })
  })

  describe('[pin] what a team uses', () => {
    beforeEach(async () => {
      if (!ctx.available) return
      await add.team('Web')
      await add.system('Blog', 'Web')
      await add.system('Shop', 'Web')
      for (const [name, time] of [['Good', 'invest'], ['Moving', 'migrate'], ['New', null], ['Old', 'eliminate']] as const) {
        await add.technology(name, name === 'Old' ? 'Web' : undefined)
        await add.component(name.toLowerCase(), { technology: name, usedBy: { Shop: {}, ...(name === 'Good' && { Blog: {} }) } })
        if (time) await add.policy(name, time)
      }
      await new PgSBOMRepository(ctx.db).upsertTeamUsesTechnology('Shop')
    })

    it('classifies used technologies, and treats waived ones as compliant', async () => {
      const { usage, summary } = await repo.findUsage('Web')
      expect(usage.map(row => [row.technology, row.systemCount, row.approvalStatus, row.complianceStatus])).toEqual([
        ['Good', 2, 'invest', 'compliant'], ['Moving', 1, 'migrate', 'migration-needed'], ['New', 1, null, 'unapproved'], ['Old', 1, 'eliminate', 'violation']
      ])
      expect(summary).toEqual({ totalTechnologies: 4, compliant: 1, unapproved: 1, violations: 1, migrationNeeded: 1 })

      const key = { teamName: 'Web', technologyName: 'Old' }
      await new PgViolationRepository(ctx.db).reconcileComplianceViolations([key], new Date().toISOString())
      await new PgWaiverRepository(ctx.db).create('compliance', key, { reason: 'r', createdBy: 'u', expiresAt: new Date(Date.now() + 60_000).toISOString() })
      expect((await repo.findUsage('Web')).summary).toMatchObject({ compliant: 2, violations: 0 })
    })

    it('shows the team with its members, systems and technologies', async () => {
      await ctx.db.insert(users).values(['ada', 'bob'].map(name => ({ id: name, name, email: `${name}@example.com`, provider: 'github' })))
      const [team] = await ctx.db.select().from(teams)
      await ctx.db.insert(teamMembers).values(['ada', 'bob'].map(userId => ({ userId, teamId: team!.id })))
      await ctx.db.insert(teamManagers).values({ userId: 'ada', teamId: team!.id })

      expect(await repo.findByName('Web')).toEqual({
        name: 'Web', email: null, responsibilityArea: null, technologyCount: 1, systemCount: 2, usedTechnologyCount: 4, memberCount: 2,
        members: [{ name: 'ada', email: 'ada@example.com', role: 'Manager' }, { name: 'bob', email: 'bob@example.com', role: 'Member' }],
        systems: ['Blog', 'Shop'].map(name => ({ name, businessCriticality: null, environment: null })),
        technologies: [{ name: 'Old', type: null, timeCategory: 'eliminate', relationship: 'Steward' }]
      })
      expect(await repo.findByName('Nope')).toBeNull()
    })

    it('reports the latest scan of each system, and components with a disallowed licence', async () => {
      const [shop] = await ctx.db.select().from(systems).orderBy(systems.name).offset(1)
      for (const day of ['2026-01-01', '2026-01-02']) {
        const [repository] = await ctx.db.insert(repositories).values({ url: day, name: day, lastSbomScanAt: new Date(day) }).returning()
        await ctx.db.insert(systemRepositories).values({ systemId: shop!.id, repositoryId: repository!.id })
      }
      await add.license('GPL', await add.component('gpl', { usedBy: { Shop: {}, Blog: {} } }))
      await add.license('MIT', await add.component('mit', { usedBy: { Shop: {} } }), { allowed: true })

      expect(await repo.getScorecardRaw('Web')).toEqual({
        systemScans: [{ system: 'Blog', lastSbomScanAt: null }, { system: 'Shop', lastSbomScanAt: '2026-01-02T00:00:00.000Z' }],
        licenseViolationCount: 1
      })
    })

    it('lists the constraints the team is subject to', async () => {
      const [team] = await ctx.db.select().from(teams)
      const [constraint] = await ctx.db.insert(versionConstraints).values({ name: 'c', severity: 'error', scope: 'organization', status: 'active' }).returning()
      await ctx.db.insert(versionConstraintTeams).values({ constraintId: constraint!.id, teamId: team!.id })

      expect(await repo.findConstraints('Web')).toMatchObject({
        enforced: [], enforcedCount: 0, subjectToCount: 1, subjectTo: [{ name: 'c', severity: 'error', governedTechnologies: [] }]
      })
    })
  })
})
