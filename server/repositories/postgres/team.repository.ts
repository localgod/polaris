import { and, asc, count, eq, inArray, isNull, sql, type SQL } from 'drizzle-orm'
import type { PgColumn, PgTable } from 'drizzle-orm/pg-core'
import { systems, teams, technologies } from '../../database/schema'
import { buildCreateChanges } from '../../utils/audit-diff'
import type { SortParams } from '../../utils/sorting'
import type { StewardshipGaps, Team, TeamRepository } from '../team.repository'
import { containsText, orderByFrom, PgRepository, type RepositoryContract } from './base.repository'

// See the note in user.repository.ts on why "teams"."id" is written out.
const technologyCount = sql<number>`(select count(*)::int from technologies x where x.steward_team_id = "teams"."id")`
const systemCount = sql<number>`(select count(*)::int from systems x where x.owner_team_id = "teams"."id")`
const memberCount = sql<number>`(select count(*)::int from team_members x where x.team_id = "teams"."id")`

const sortable = { name: teams.name, responsibilityArea: teams.responsibilityArea, memberCount }

/**
 * Methods that also read components, policies, constraints or licences are added
 * when those tables exist.
 */
type PortedMethods =
  | 'findAll' | 'findAllNames' | 'exists' | 'create' | 'update' | 'delete'
  | 'countOwnedSystems' | 'ownsSystem' | 'stewardsTechnology' | 'findStewardshipGaps'

type Contract = RepositoryContract<TeamRepository>
type CreateParams = Parameters<Contract['create']>[0]
type UpdateParams = Parameters<Contract['update']>[0]
type Changes = UpdateParams['changes']

export class PgTeamRepository extends PgRepository implements Pick<Contract, PortedMethods> {
  async findAll(sort?: SortParams, limit = 50, offset = 0, search?: string): Promise<{ data: Team[]; total: number }> {
    const rows = await this.db.select({
      name: teams.name,
      email: teams.email,
      responsibilityArea: teams.responsibilityArea,
      technologyCount,
      systemCount,
      memberCount,
      total: sql<number>`(count(*) over ())::int`
    }).from(teams)
      .where(search ? containsText(teams.name, search) : undefined)
      .orderBy(orderByFrom(sort ?? {}, sortable, asc(teams.name)), teams.name)
      .limit(limit)
      .offset(offset)

    return { data: rows.map(({ total: _total, ...team }) => team), total: rows[0]?.total ?? 0 }
  }

  async findAllNames(): Promise<string[]> {
    const rows = await this.db.select({ name: teams.name }).from(teams).orderBy(teams.name)
    return rows.map(row => row.name)
  }

  async exists(name: string): Promise<boolean> {
    return await this.db.$count(teams, eq(teams.name, name)) > 0
  }

  async create(params: CreateParams): Promise<string> {
    const { name, email, responsibilityArea } = params
    return await this.db.transaction(async (tx) => {
      await tx.insert(teams).values({ name, email, responsibilityArea })
      await this.auditBestEffort(tx, {
        ...auditFields(name, params),
        operation: 'CREATE',
        changedFields: ['name', 'email', 'responsibilityArea'],
        changes: buildCreateChanges({ name, email, responsibilityArea })
      })
      return name
    })
  }

  async update(params: UpdateParams): Promise<string> {
    return await this.db.transaction(async (tx) => {
      const [updated] = await tx.update(teams)
        .set({ name: params.newName, email: params.email, responsibilityArea: params.responsibilityArea })
        .where(eq(teams.name, params.name))
        .returning({ name: teams.name })
      if (!updated) throw new Error(`Team '${params.name}' not found`)

      await this.auditBestEffort(tx, {
        ...auditFields(updated.name, params),
        operation: 'UPDATE',
        changedFields: params.changedFields,
        changes: params.changes
      })
      return updated.name
    })
  }

  /** Memberships are removed with the team. Its systems and technologies stay, without an owner or steward. */
  async delete(name: string, userId: string, changes: Changes, realUserId?: string | null): Promise<void> {
    await this.db.transaction(async (tx) => {
      const deleted = await tx.delete(teams).where(eq(teams.name, name)).returning({ id: teams.id })
      if (deleted.length === 0) return
      await this.auditBestEffort(tx, { ...auditFields(name, { userId, realUserId }), operation: 'DELETE', changes })
    })
  }

  async countOwnedSystems(name: string): Promise<number> {
    const [row] = await this.db.select({ total: count() }).from(systems)
      .innerJoin(teams, eq(teams.id, systems.ownerTeamId))
      .where(eq(teams.name, name))
    return row!.total
  }

  async ownsSystem(teamNames: string[], systemName: string): Promise<boolean> {
    const rows = await this.db.select({ id: systems.id }).from(systems)
      .innerJoin(teams, eq(teams.id, systems.ownerTeamId))
      .where(and(eq(systems.name, systemName), inArray(teams.name, teamNames)))
    return rows.length > 0
  }

  async stewardsTechnology(teamNames: string[], technologyName: string): Promise<boolean> {
    const rows = await this.db.select({ id: technologies.id }).from(technologies)
      .innerJoin(teams, eq(teams.id, technologies.stewardTeamId))
      .where(and(eq(technologies.name, technologyName), inArray(teams.name, teamNames)))
    return rows.length > 0
  }

  async findStewardshipGaps(): Promise<StewardshipGaps> {
    const unassigned = async (table: PgTable, name: PgColumn, where: SQL) => ({
      total: await this.db.$count(table, where),
      sample: await this.db.select({ name }).from(table).where(where).orderBy(name).limit(5)
    })
    const [technology, system] = await Promise.all([
      unassigned(technologies, technologies.name, isNull(technologies.stewardTeamId)),
      unassigned(systems, systems.name, isNull(systems.ownerTeamId))
    ])
    return {
      unstewardedTechnologies: technology.total,
      sampleTechnologies: technology.sample.map(row => row.name as string),
      unownedSystems: system.total,
      sampleSystems: system.sample.map(row => row.name as string)
    }
  }
}

function auditFields(name: string, actor: { userId: string; realUserId?: string | null }) {
  return {
    entityType: 'Team',
    entityId: name,
    entityLabel: name,
    source: 'API',
    userId: actor.userId,
    realUserId: actor.realUserId
  }
}
