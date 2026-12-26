import { and, eq, sql, type SQL } from 'drizzle-orm'
import {
  components, systemComponents, systems, teams, technologies, versionConstraints, versionConstraintTeams, versionConstraintTechnologies
} from '../database/schema'
import type { Db, DbTransaction } from '../utils/db'
import { containsText, orderByFrom, BaseRepository } from './base.repository'

export interface ViolationFilters {
  severity?: string
  team?: string
  technology?: string
  system?: string
  /** Restrict to direct dependencies only (USES {isDirect: true}) */
  directOnly?: boolean
  /** Restrict to a specific dependency scope on the USES edge */
  depScope?: string
  limit?: number
  offset?: number
  sortBy?: string
  sortOrder?: 'asc' | 'desc'
}

export interface VersionConstraintFilters {
  scope?: string
  status?: string
  search?: string
  sortBy?: string
  sortOrder?: 'asc' | 'desc'
  limit?: number
  offset?: number
}

export interface Violation {
  team: string
  system: string
  systemBusinessCriticality: string | null
  systemEnvironment: string | null
  component: string
  componentVersion: string
  componentPurl: string
  technology: string
  technologyType: string
  constraint: {
    name: string
    description: string
    severity: string
    versionRange: string | null
  }
  waiver: { id: string; reason: string; expiresAt: string } | null
}

export interface VersionConstraint {
  name: string
  description: string | null
  severity: string
  scope: string
  subjectTeam: string | null
  versionRange: string | null
  status: string
  subjectTeams: string[]
  governedTechnologies: string[]
  technologyCount: number
}

export interface CreateVersionConstraintInput {
  name: string
  description?: string
  severity: string
  scope?: string
  subjectTeam?: string
  versionRange: string
  governsTechnology?: string
  status?: string
  userId: string
  realUserId?: string | null
}

export interface CreateVersionConstraintResult {
  constraint: VersionConstraint
  relationshipsCreated: number
}

export interface UpdateStatusInput {
  status?: 'active' | 'draft' | 'archived'
  reason?: string
}

export interface UpdateVersionConstraintInput {
  description?: string
  severity?: string
  scope?: string
  subjectTeam?: string | null
  versionRange?: string | null
  governsTechnology?: string | null
  status?: string
  userId: string
  realUserId?: string | null
}

export interface UpdateStatusResult {
  constraint: VersionConstraint
  previousStatus: string
}


const severityRank = sql`array_position(array['critical', 'error', 'warning', 'info'], ${versionConstraints.severity})`

const sortable = {
  name: versionConstraints.name,
  severity: severityRank,
  scope: versionConstraints.scope,
  status: versionConstraints.status
}

const constraintSelection = {
  name: versionConstraints.name,
  description: versionConstraints.description,
  severity: versionConstraints.severity,
  scope: versionConstraints.scope,
  subjectTeam: versionConstraints.subjectTeam,
  versionRange: versionConstraints.versionRange,
  status: versionConstraints.status,
  subjectTeams: sql<string[]>`array(
    select t.name from version_constraint_teams x join teams t on t.id = x.team_id
    where x.constraint_id = "version_constraints"."id" order by t.name
  )`,
  governedTechnologies: sql<string[]>`array(
    select t.name from version_constraint_technologies x join technologies t on t.id = x.technology_id
    where x.constraint_id = "version_constraints"."id" order by t.name
  )`
}

export class VersionConstraintRepository extends BaseRepository {
  async findAll(filters: VersionConstraintFilters = {}): Promise<{ data: VersionConstraint[]; total: number }> {
    const rows = await this.db.select({ ...constraintSelection, total: sql<number>`(count(*) over ())::int` })
      .from(versionConstraints)
      .where(and(
        filters.search ? containsText(versionConstraints.name, filters.search) : undefined,
        filters.scope ? eq(versionConstraints.scope, filters.scope) : undefined,
        filters.status ? eq(versionConstraints.status, filters.status) : undefined
      ))
      .orderBy(orderByFrom(filters, sortable, severityRank), versionConstraints.name)
      .limit(filters.limit ?? 50)
      .offset(filters.offset ?? 0)
    return {
      data: rows.map(({ total: _total, ...row }) => withCount(row)),
      total: rows[0]?.total ?? 0
    }
  }

  /** Candidates only: the service checks each version against the range. */
  async findViolations(filters: ViolationFilters): Promise<Violation[]> {
    const rows = await this.db.select({
      team: teams.name,
      system: systems.name,
      systemBusinessCriticality: systems.businessCriticality,
      systemEnvironment: systems.environment,
      component: components.name,
      componentVersion: components.version,
      componentPurl: sql<string>`coalesce(${components.purl}, ${components.name} || '@' || ${components.version})`,
      technology: technologies.name,
      technologyType: technologies.type,
      constraint: {
        name: versionConstraints.name,
        description: versionConstraints.description,
        severity: versionConstraints.severity,
        versionRange: versionConstraints.versionRange
      }
    }).from(versionConstraints)
      .innerJoin(versionConstraintTechnologies, eq(versionConstraintTechnologies.constraintId, versionConstraints.id))
      .innerJoin(technologies, eq(technologies.id, versionConstraintTechnologies.technologyId))
      .innerJoin(components, eq(components.technologyId, technologies.id))
      .innerJoin(systemComponents, eq(systemComponents.componentId, components.id))
      .innerJoin(systems, eq(systems.id, systemComponents.systemId))
      .innerJoin(teams, eq(teams.id, systems.ownerTeamId))
      .innerJoin(versionConstraintTeams, and(
        eq(versionConstraintTeams.constraintId, versionConstraints.id),
        eq(versionConstraintTeams.teamId, teams.id)
      ))
      .where(and(
        eq(versionConstraints.status, 'active'),
        filters.directOnly ? eq(systemComponents.isDirect, true) : undefined,
        filters.depScope ? eq(systemComponents.scope, filters.depScope) : undefined,
        filters.severity ? eq(versionConstraints.severity, filters.severity) : undefined,
        filters.team ? eq(teams.name, filters.team) : undefined,
        filters.technology ? eq(technologies.name, filters.technology) : undefined,
        filters.system ? eq(systems.name, filters.system) : undefined
      ))
      .orderBy(severityRank, teams.name, systems.name, technologies.name, components.name, components.version, versionConstraints.name)

    return rows.map(row => ({
      ...row,
      technologyType: row.technologyType as string,
      constraint: { ...row.constraint, description: row.constraint.description as string },
      waiver: null
    }))
  }

  async findByName(name: string): Promise<VersionConstraint | null> {
    return await selectConstraint(this.db, name)
  }

  async exists(name: string): Promise<boolean> {
    return await this.db.$count(versionConstraints, eq(versionConstraints.name, name)) > 0
  }

  async getCreator(name: string): Promise<string | null> {
    const [row] = await this.db.select({ createdBy: versionConstraints.createdBy }).from(versionConstraints)
      .where(eq(versionConstraints.name, name))
    return row?.createdBy || null
  }

  async delete(name: string, userId: string, realUserId?: string | null): Promise<void> {
    await this.db.transaction(async (tx) => {
      const deleted = await tx.delete(versionConstraints).where(eq(versionConstraints.name, name)).returning({ id: versionConstraints.id })
      if (deleted.length === 0) return
      await this.auditBestEffort(tx, { ...auditFields(name, userId, realUserId), operation: 'DELETE' })
    })
  }

  async create(input: CreateVersionConstraintInput): Promise<CreateVersionConstraintResult> {
    return await this.db.transaction(async (tx) => {
      const [row] = await tx.insert(versionConstraints).values({
        name: input.name,
        description: input.description?.trim() || null,
        severity: input.severity,
        scope: input.scope || 'organization',
        subjectTeam: input.subjectTeam?.trim() || null,
        versionRange: input.versionRange,
        status: input.status || 'active',
        createdBy: input.userId
      }).returning({ id: versionConstraints.id })
      await this.auditBestEffort(tx, {
        ...auditFields(input.name, input.userId, input.realUserId),
        operation: 'CREATE',
        changedFields: ['name', 'severity', 'scope', 'status', 'versionRange']
      })

      const subjects = await linkSubjects(tx, row!.id, input)
      const governed = input.governsTechnology ? await linkTechnology(tx, row!.id, input.governsTechnology) : 0
      return { constraint: (await selectConstraint(tx, input.name))!, relationshipsCreated: subjects + governed }
    })
  }

  async updateStatus(name: string, input: UpdateStatusInput, userId?: string, realUserId?: string | null): Promise<UpdateStatusResult> {
    return await this.db.transaction(async (tx) => {
      const [current] = await tx.select().from(versionConstraints).where(eq(versionConstraints.name, name)).for('update')
      if (!current) throw createError({ statusCode: 404, message: `Version constraint '${name}' not found` })

      const status = input.status || current.status
      const reason = input.reason?.trim() || null
      await tx.update(versionConstraints).set({
        status, updatedAt: sql`now()`, statusChangedAt: sql`now()`, statusChangeReason: reason
      }).where(eq(versionConstraints.id, current.id))
      await this.auditBestEffort(tx, {
        ...auditFields(name, userId || 'anonymous', realUserId),
        operation: status === 'active' ? 'ACTIVATE' : status === 'archived' ? 'ARCHIVE' : 'DEACTIVATE',
        changedFields: ['status'],
        previousStatus: current.status,
        newStatus: status,
        reason
      })
      return { constraint: (await selectConstraint(tx, name))!, previousStatus: current.status }
    })
  }

  async update(name: string, input: UpdateVersionConstraintInput): Promise<VersionConstraint> {
    return await this.db.transaction(async (tx) => {
      const { description, severity, scope, subjectTeam, versionRange, status } = input
      // Fields left undefined are not changed.
      const [row] = await tx.update(versionConstraints).set({
        description: description === undefined ? undefined : description.trim() || null,
        severity, scope, subjectTeam, versionRange, status,
        updatedAt: sql`now()`
      }).where(eq(versionConstraints.name, name)).returning({ id: versionConstraints.id })
      if (!row) throw new Error('Failed to fetch updated version constraint')

      await this.auditBestEffort(tx, { ...auditFields(name, input.userId, input.realUserId), operation: 'UPDATE' })
      if (scope !== undefined) {
        await tx.delete(versionConstraintTeams).where(eq(versionConstraintTeams.constraintId, row.id))
        await linkSubjects(tx, row.id, input)
      }
      if (input.governsTechnology !== undefined) {
        await tx.delete(versionConstraintTechnologies).where(eq(versionConstraintTechnologies.constraintId, row.id))
        if (input.governsTechnology) await linkTechnology(tx, row.id, input.governsTechnology)
      }
      return (await selectConstraint(tx, name))!
    })
  }
}

/** Link the subject team, or every current team when the constraint isn't for one. */
async function linkSubjects(
  tx: DbTransaction, constraintId: string, input: { scope?: string; subjectTeam?: string | null }
): Promise<number> {
  const only: SQL | undefined = input.scope === 'team' && input.subjectTeam ? eq(teams.name, input.subjectTeam) : undefined
  const subjects = await tx.select({ teamId: teams.id }).from(teams).where(only)
  if (subjects.length > 0) {
    await tx.insert(versionConstraintTeams).values(subjects.map(({ teamId }) => ({ constraintId, teamId })))
  }
  return subjects.length
}

async function linkTechnology(tx: DbTransaction, constraintId: string, name: string): Promise<number> {
  const [technology] = await tx.select({ id: technologies.id }).from(technologies).where(eq(technologies.name, name))
  if (!technology) return 0
  await tx.insert(versionConstraintTechnologies).values({ constraintId, technologyId: technology.id })
  return 1
}

async function selectConstraint(db: Db | DbTransaction, name: string): Promise<VersionConstraint | null> {
  const [row] = await db.select(constraintSelection).from(versionConstraints).where(eq(versionConstraints.name, name))
  return row ? withCount(row) : null
}

function withCount(row: Omit<VersionConstraint, 'technologyCount'>): VersionConstraint {
  return { ...row, technologyCount: row.governedTechnologies.length }
}

function auditFields(name: string, userId: string, realUserId?: string | null) {
  return { entityType: 'VersionConstraint', entityId: name, entityLabel: name, source: 'API', userId, realUserId }
}
