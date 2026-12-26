import { and, asc, count, eq, inArray, isNotNull, isNull, max, sql, type SQL } from 'drizzle-orm'
import type { PgColumn, PgTable } from 'drizzle-orm/pg-core'
import {
  repositories, systemRepositories, systems, teamManagers, teamMembers, teams, technologies, users, versionConstraints, versionConstraintTeams
} from '../database/schema'
import { buildCreateChanges } from '../utils/audit-diff'
import type { SortParams } from '../utils/sorting'
import { containsText, orderByFrom, BaseRepository, toIso } from './base.repository'
import { activeException, activeWaiver, complianceViolationKey, licenseViolationKey } from './governance-sql'

export interface Team {
  name: string
  email: string | null
  responsibilityArea: string | null
  technologyCount: number
  systemCount: number
  usedTechnologyCount?: number
  memberCount?: number
  members?: TeamMember[]
  systems?: TeamSystemRef[]
  technologies?: TeamTechnologyRef[]
}

export interface TeamMember {
  name: string
  email: string
  role: 'Manager' | 'Member'
}

export interface TeamSystemRef {
  name: string
  businessCriticality: string | null
  environment: string | null
}

export interface TeamTechnologyRef {
  name: string
  type: string | null
  timeCategory: string | null
  relationship: 'Steward' | 'User'
}

export interface TeamConstraint {
  name: string
  description: string | null
  ruleType: string
  severity: string
  effectiveDate: string | null
  expiryDate: string | null
  scope: string
  status: string
  enforcedBy?: string | null
  governedTechnologies: string[]
}

export interface TeamConstraintsResult {
  team: string
  enforced: TeamConstraint[]
  subjectTo: TeamConstraint[]
  enforcedCount: number
  subjectToCount: number
}

export interface StewardshipGaps {
  unstewardedTechnologies: number
  sampleTechnologies: string[]
  unownedSystems: number
  sampleSystems: string[]
}

export interface TechnologyUsage {
  technology: string
  type: string | null
  domain: string | null
  vendor: string | null
  systemCount: number
  firstUsed: string | null
  lastVerified: string | null
  approvalStatus: string | null
  complianceStatus: string
}

export interface TeamUsageResult {
  team: string
  usage: TechnologyUsage[]
  summary: {
    totalTechnologies: number
    compliant: number
    unapproved: number
    violations: number
    migrationNeeded: number
  }
}

export interface TeamScorecardRaw {
  systemScans: Array<{ system: string; lastSbomScanAt: string | null }>
  licenseViolationCount: number
}

export interface ApprovalStatus {
  team: string
  technology: string
  type: string | null
  vendor: string | null
  approval: {
    level: 'technology' | 'default'
    time: string
    approvedAt?: string | null
    deprecatedAt?: string | null
    eolDate?: string | null
    migrationTarget?: string | null
    notes?: string | null
    approvedBy?: string | null
  }
}


// See the note in user.repository.ts on why "teams"."id" is written out.
const technologyCount = sql<number>`(select count(*)::int from technologies x where x.steward_team_id = "teams"."id")`
const systemCount = sql<number>`(select count(*)::int from systems x where x.owner_team_id = "teams"."id")`
const memberCount = sql<number>`(select count(*)::int from team_members x where x.team_id = "teams"."id")`

const sortable = { name: teams.name, responsibilityArea: teams.responsibilityArea, memberCount }

type CreateParams = {
  name: string
  email: string | null
  responsibilityArea: string | null
  userId: string
  realUserId?: string | null
}
type UpdateParams = {
  name: string
  newName: string
  email: string | null
  responsibilityArea: string | null
  changedFields: string[]
  changes: Record<string, { before: unknown; after: unknown }>
  userId: string
  realUserId?: string | null
}
type Changes = UpdateParams['changes']

export class TeamRepository extends BaseRepository {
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

  async findByName(name: string): Promise<Team | null> {
    const [team] = await this.db.select({
      id: teams.id,
      name: teams.name,
      email: teams.email,
      responsibilityArea: teams.responsibilityArea,
      technologyCount,
      systemCount,
      memberCount,
      usedTechnologyCount: sql<number>`(
        select count(distinct c.technology_id)::int from systems s
        join system_components u on u.system_id = s.id join components c on c.id = u.component_id
        where s.owner_team_id = "teams"."id"
      )`
    }).from(teams).where(eq(teams.name, name))
    if (!team) return null
    const { id, ...summary } = team

    const [owned, members, stewarded] = await Promise.all([
      this.db.select({ name: systems.name, businessCriticality: systems.businessCriticality, environment: systems.environment })
        .from(systems).where(eq(systems.ownerTeamId, id)).orderBy(systems.name),
      this.db.select({ name: users.name, email: users.email, managerId: teamManagers.userId }).from(teamMembers)
        .innerJoin(users, eq(users.id, teamMembers.userId))
        .leftJoin(teamManagers, and(eq(teamManagers.userId, users.id), eq(teamManagers.teamId, id)))
        .where(and(eq(teamMembers.teamId, id), isNotNull(users.name)))
        .orderBy(users.name, users.id),
      this.db.execute<{ name: string; type: string | null; time: string | null }>(sql`
        select tech.name, tech.type, coalesce(e.time, p.time) as time
        from technologies tech
        left join technology_policies p on p.technology_id = tech.id and p.status = 'active'
        left join lateral ${activeException({
          policyId: sql`p.id`, scope: 'team', scopeName: sql`${name}`, environment: sql`null`
        })} e on true
        where tech.steward_team_id = ${id}
        order by tech.name
      `)
    ])
    return {
      ...summary,
      systems: owned,
      members: members.map(member => ({ name: member.name!, email: member.email!, role: member.managerId ? 'Manager' : 'Member' })),
      technologies: stewarded.map(({ name, type, time }) => ({ name, type, timeCategory: time, relationship: 'Steward' }))
    }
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

  /**
   * `enforced` is always empty: the application has never recorded which team
   * enforces a constraint, or a constraint's rule type and dates.
   */
  async findConstraints(teamName: string): Promise<TeamConstraintsResult> {
    const rows = await this.db.select({
      name: versionConstraints.name,
      description: versionConstraints.description,
      severity: versionConstraints.severity,
      scope: versionConstraints.scope,
      status: versionConstraints.status,
      governedTechnologies: sql<string[]>`array(
        select t.name from version_constraint_technologies x join technologies t on t.id = x.technology_id
        where x.constraint_id = ${versionConstraints.id} order by t.name
      )`
    }).from(versionConstraints)
      .innerJoin(versionConstraintTeams, eq(versionConstraintTeams.constraintId, versionConstraints.id))
      .innerJoin(teams, eq(teams.id, versionConstraintTeams.teamId))
      .where(eq(teams.name, teamName))
      .orderBy(versionConstraints.name)
    const subjectTo = rows.map(row => ({
      ...row, ruleType: null as unknown as string, effectiveDate: null, expiryDate: null, enforcedBy: null
    }))
    return { team: teamName, enforced: [], subjectTo, enforcedCount: 0, subjectToCount: subjectTo.length }
  }

  /** What the organization decided about a technology, or the exception that applies to this team. */
  async checkApproval(team: string, technology: string, environment?: string | null): Promise<ApprovalStatus | null> {
    type Row = {
      team: string; technology: string; type: string | null; vendor: string | null
      policy_id: string | null; policy_time: string; rationale: string | null; migration_target: string | null
      exception_id: string | null; exception_time: string; reason: string
    }
    const [row] = await this.db.execute<Row>(sql`
      select t.name as team, tech.name as technology, tech.type, tech.vendor,
        p.id as policy_id, p.time as policy_time, p.rationale, p.migration_target,
        e.id as exception_id, e.time as exception_time, e.reason
      from teams t cross join technologies tech
      left join technology_policies p on p.technology_id = tech.id and p.status = 'active'
      left join lateral ${activeException({
        policyId: sql`p.id`, scope: 'team', scopeName: sql`t.name`, environment: sql`${environment ?? null}::text`
      })} e on true
      where t.name = ${team} and tech.name = ${technology}
    `)
    if (!row) return null

    const ids = { policyId: row.policy_id, exceptionId: row.exception_id }
    const approval = row.exception_id
      ? { level: 'exception', time: row.exception_time, migrationTarget: null, notes: row.reason, ...ids }
      : row.policy_id
        ? { level: 'policy', time: row.policy_time, migrationTarget: row.migration_target, notes: row.rationale, ...ids }
        : { level: 'unclassified', time: 'unclassified', migrationTarget: null, notes: 'No active organization policy for this technology', ...ids }
    return {
      team: row.team,
      technology: row.technology,
      type: row.type,
      vendor: row.vendor,
      // The declared levels predate ADR-0008.
      approval: approval as unknown as ApprovalStatus['approval']
    }
  }

  async findUsage(teamName: string): Promise<TeamUsageResult> {
    type Row = Omit<TechnologyUsage, 'complianceStatus'> & { waived: boolean }
    const rows = await this.db.execute<Row>(sql`
      select tech.name as technology, tech.type, tech.domain, tech.vendor, usage.system_count as "systemCount",
        usage.first_used as "firstUsed", usage.last_verified as "lastVerified",
        coalesce(e.time, p.time) as "approvalStatus", w.id is not null as waived
      from team_technology_usage usage
      join teams t on t.id = usage.team_id
      join technologies tech on tech.id = usage.technology_id
      left join technology_policies p on p.technology_id = tech.id and p.status = 'active'
      left join lateral ${activeException({
        policyId: sql`p.id`, scope: 'team', scopeName: sql`t.name`, environment: sql`null`
      })} e on true
      left join lateral ${activeWaiver('compliance', complianceViolationKey(sql`t.name`, sql`tech.name`))} w on true
      where t.name = ${teamName}
      order by usage.system_count desc, tech.name
    `)
    const usage = rows.map(({ waived, ...row }) => ({
      ...row,
      firstUsed: toIso(row.firstUsed ? new Date(row.firstUsed) : null),
      lastVerified: toIso(row.lastVerified ? new Date(row.lastVerified) : null),
      complianceStatus: waived ? 'compliant' : complianceStatus(row.approvalStatus)
    }))
    const count = (status: string) => usage.filter(row => row.complianceStatus === status).length
    return {
      team: teamName,
      usage,
      summary: {
        totalTechnologies: usage.length,
        compliant: count('compliant'),
        unapproved: count('unapproved'),
        violations: count('violation'),
        migrationNeeded: count('migration-needed')
      }
    }
  }

  async getScorecardRaw(name: string): Promise<TeamScorecardRaw> {
    const [scans, [licenses]] = await Promise.all([
      this.db.select({ system: systems.name, scannedAt: max(repositories.lastSbomScanAt) }).from(systems)
        .innerJoin(teams, eq(teams.id, systems.ownerTeamId))
        .leftJoin(systemRepositories, eq(systemRepositories.systemId, systems.id))
        .leftJoin(repositories, eq(repositories.id, systemRepositories.repositoryId))
        .where(eq(teams.name, name)).groupBy(systems.name).orderBy(systems.name),
      this.db.execute<{ total: number }>(sql`
        select count(distinct c.id)::int as total
        from teams t
        join systems s on s.owner_team_id = t.id
        join system_components u on u.system_id = s.id
        join components c on c.id = u.component_id
        join component_licenses cl on cl.component_id = c.id
        join licenses l on l.id = cl.license_id and l.allowed is not true
        where t.name = ${name} and not exists ${activeWaiver('license', licenseViolationKey(
          sql`s.name`, sql`coalesce(c.purl, c.name || '@' || c.version)`, sql`l.id`
        ))}
      `)
    ])
    return {
      systemScans: scans.map(scan => ({ system: scan.system, lastSbomScanAt: toIso(scan.scannedAt) })),
      licenseViolationCount: licenses!.total
    }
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

function complianceStatus(time: string | null): string {
  switch (time) {
    case null: return 'unapproved'
    case 'invest':
    case 'tolerate': return 'compliant'
    case 'migrate': return 'migration-needed'
    case 'eliminate': return 'violation'
    default: return 'unknown'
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
