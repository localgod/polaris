import { and, desc, eq, gt, inArray, isNull, notInArray, or, sql } from 'drizzle-orm'
import { teamManagers, teamMembers, teams, users } from '../database/schema'
import type { Db, DbTransaction } from '../utils/db'
import type { SortParams } from '../utils/sorting'
import { containsText, orderByFrom, BaseRepository, toIso } from './base.repository'

export interface UserTeam {
  name: string
  email: string | null
}

export interface User {
  id: string
  email: string
  name: string | null
  role: string
  orgAdmin: boolean
  provider: string
  avatarUrl: string | null
  lastLogin: string | null
  createdAt: string | null
  teams: UserTeam[]
  canManage: string[]
}

export interface UserSummary {
  id: string
  email: string
  name: string | null
  role: string
  provider: string
  avatarUrl: string | null
  lastLogin: string | null
  createdAt: string | null
  teamCount: number
  status: string
  githubUsername: string | null
  inviteToken: string | null
}

export interface AssignTeamsParams {
  userId: string
  teams: string[]
  canManage?: string[]
  performedBy?: string
  realUserId?: string | null
}

export interface UpdateRoleParams {
  userId: string
  role: 'user' | 'superuser'
  performedBy: string
  realUserId?: string | null
}

export interface UpdateOrgAdminParams {
  userId: string
  orgAdmin: boolean
  performedBy: string
  realUserId?: string | null
}

export interface CreatePendingUserParams {
  id: string
  email: string
  name: string | null
  avatarUrl: string | null
  githubUsername: string
  inviteToken: string
  expiryDays: number | null
  createdBy: string
  realUserId?: string | null
}

export interface ClaimInviteParams {
  pendingId: string
  realId: string
  email: string
  name: string | null
  avatarUrl: string | null
  isSuperuser: boolean
}

export interface PendingUser {
  id: string
  email: string
  name: string | null
  provider: string
  role: string
  avatarUrl: string | null
  githubUsername: string
  status: string
  inviteToken: string | null
  inviteExpiresAt: string | null
  createdAt: string | null
}

export interface CreateOrUpdateUserParams {
  id: string
  email: string
  name: string | null
  provider: string
  avatarUrl: string | null
  isSuperuser: boolean
  role: string
}

export interface UserAuthData {
  role: string
  email: string
  orgAdmin: boolean
  teams: UserTeam[]
}


type UserRow = typeof users.$inferSelect
type Role = UserRow['role']

// Drizzle omits the table name from columns in a single-table select, so these
// subqueries name "users"."id" explicitly instead of interpolating users.id.
const memberTeams = sql<UserTeam[]>`(
  select coalesce(json_agg(json_build_object('name', t.name, 'email', t.email) order by t.name), '[]')
  from team_members m join teams t on t.id = m.team_id where m.user_id = "users"."id"
)`
const managedTeams = sql<string[]>`(
  select coalesce(json_agg(t.name order by t.name), '[]')
  from team_managers m join teams t on t.id = m.team_id where m.user_id = "users"."id"
)`
const teamCount = sql<number>`(select count(*)::int from team_members m where m.user_id = "users"."id")`

const userSelection = { row: users, teams: memberTeams, canManage: managedTeams }

const sortable = {
  name: users.name,
  provider: users.provider,
  role: users.role,
  teamCount,
  lastLogin: users.lastLogin,
  createdAt: users.createdAt
}

export class UserRepository extends BaseRepository {
  async findAll(): Promise<User[]> {
    const rows = await this.db.select(userSelection).from(users).orderBy(desc(users.createdAt), users.id)
    return rows.map(toUser)
  }

  async findAllSummary(sort?: SortParams, search?: string): Promise<UserSummary[]> {
    const rows = await this.db.select({ row: users, teamCount }).from(users)
      .where(search ? or(containsText(users.email, search), containsText(users.name, search)) : undefined)
      .orderBy(orderByFrom(sort ?? {}, sortable, desc(users.createdAt)), users.id)

    return rows.map(({ row, teamCount }) => ({
      id: row.id,
      email: row.email,
      name: row.name,
      provider: row.provider,
      role: row.role,
      avatarUrl: row.avatarUrl,
      lastLogin: toIso(row.lastLogin),
      createdAt: toIso(row.createdAt),
      teamCount,
      status: row.status,
      githubUsername: row.githubUsername,
      inviteToken: row.inviteToken
    }))
  }

  async findById(userId: string): Promise<User | null> {
    return await selectUser(this.db, userId)
  }

  async getAuthData(userId: string): Promise<UserAuthData | null> {
    const user = await this.findById(userId)
    return user && { role: user.role, email: user.email, orgAdmin: user.orgAdmin, teams: user.teams }
  }

  /** Sign-in. Refreshes the profile, but never takes away a superuser role already granted. */
  async createOrUpdateUser(params: CreateOrUpdateUserParams): Promise<void> {
    const profile = {
      email: params.email,
      name: params.name,
      provider: params.provider,
      avatarUrl: params.avatarUrl,
      lastLogin: sql`now()`
    }
    await this.db.insert(users)
      .values({ id: params.id, ...profile, role: params.isSuperuser ? 'superuser' : params.role as Role })
      .onConflictDoUpdate({
        target: users.id,
        set: params.isSuperuser ? { ...profile, role: 'superuser' } : profile
      })
  }

  /**
   * Replace a user's team memberships. Management rights in `canManage` are added
   * to the existing ones, never removed. Unknown team names are ignored.
   */
  async assignTeams(params: AssignTeamsParams): Promise<User> {
    const { userId, canManage = [] } = params
    return await this.db.transaction(async (tx) => {
      // Locking the user keeps concurrent assignments from interleaving.
      const [user] = await tx.select().from(users).where(eq(users.id, userId)).for('update')
      if (!user) throw new Error('User not found')

      const previous = await tx.select({ id: teams.id, name: teams.name }).from(teamMembers)
        .innerJoin(teams, eq(teams.id, teamMembers.teamId))
        .where(eq(teamMembers.userId, userId))
        .orderBy(teams.name)
      const next = await findTeams(tx, params.teams)
      const added = next.filter(team => !previous.some(other => other.id === team.id))
      const removed = previous.filter(team => !next.some(other => other.id === team.id))

      await tx.delete(teamMembers).where(and(
        eq(teamMembers.userId, userId),
        notInArray(teamMembers.teamId, next.map(team => team.id))
      ))
      if (added.length > 0) {
        await tx.insert(teamMembers).values(added.map(team => ({ userId, teamId: team.id })))
      }
      const managed = await findTeams(tx, canManage)
      if (managed.length > 0) {
        await tx.insert(teamManagers).values(managed.map(team => ({ userId, teamId: team.id }))).onConflictDoNothing()
      }

      const entry = (team: { id: string; name: string }, operation: string, reason: string) => ({
        operation,
        entityType: 'User',
        entityId: userId,
        entityLabel: user.name ?? user.email,
        relatedTeamId: team.id,
        newStatus: team.name,
        changedFields: ['teams'],
        reason: `${reason}: ${team.name}`,
        source: 'API',
        userId: params.performedBy || 'anonymous',
        realUserId: params.realUserId
      })
      await this.auditBestEffort(tx, [
        ...added.map(team => entry(team, 'ADD_TEAM_MEMBER', 'Added to team')),
        ...removed.map(team => entry(team, 'REMOVE_TEAM_MEMBER', 'Removed from team'))
      ])

      return (await selectUser(tx, userId))!
    })
  }

  async canManageTeam(userId: string, teamName: string): Promise<boolean> {
    const rows = await this.db.select({ teamId: teamManagers.teamId }).from(teamManagers)
      .innerJoin(teams, eq(teams.id, teamManagers.teamId))
      .where(and(eq(teamManagers.userId, userId), eq(teams.name, teamName)))
    return rows.length > 0
  }

  async createPendingUser(params: CreatePendingUserParams): Promise<PendingUser> {
    return await this.db.transaction(async (tx) => {
      const [row] = await tx.insert(users).values({
        id: params.id,
        email: params.email,
        name: params.name,
        provider: 'github',
        avatarUrl: params.avatarUrl,
        githubUsername: params.githubUsername,
        status: 'pending',
        inviteToken: params.inviteToken,
        inviteExpiresAt: params.expiryDays === null ? null : sql`now() + make_interval(days => ${params.expiryDays}::int)`
      }).returning()

      await this.auditBestEffort(tx, {
        operation: 'CREATE_INVITE',
        entityType: 'User',
        entityId: params.id,
        entityLabel: params.githubUsername,
        newStatus: 'pending',
        changedFields: ['status'],
        reason: `Invite created for GitHub user @${params.githubUsername}`,
        source: 'API',
        userId: params.createdBy,
        realUserId: params.realUserId
      })
      return toPendingUser(row!)
    })
  }

  async findByInviteToken(token: string): Promise<PendingUser | null> {
    const [row] = await this.db.select().from(users)
      .where(and(eq(users.inviteToken, token), eq(users.status, 'pending')))
    return row ? toPendingUser(row) : null
  }

  /** Ignores expired invites. */
  async findPendingByUsername(githubUsername: string): Promise<PendingUser | null> {
    const [row] = await this.db.select().from(users).where(and(
      eq(users.githubUsername, githubUsername),
      eq(users.status, 'pending'),
      or(isNull(users.inviteExpiresAt), gt(users.inviteExpiresAt, sql`now()`))
    )).orderBy(desc(users.createdAt)).limit(1)
    return row ? toPendingUser(row) : null
  }

  /** Swap the placeholder id for the real one. Foreign keys follow through ON UPDATE CASCADE. */
  async claimInvite(params: ClaimInviteParams): Promise<void> {
    await this.db.transaction(async (tx) => {
      const [claimed] = await tx.update(users).set({
        id: params.realId,
        email: params.email,
        name: params.name,
        avatarUrl: params.avatarUrl,
        status: 'active',
        lastLogin: sql`now()`,
        inviteToken: null,
        inviteExpiresAt: null,
        ...(params.isSuperuser && { role: 'superuser' as const })
      }).where(and(eq(users.id, params.pendingId), eq(users.status, 'pending'))).returning()
      if (!claimed) return

      await this.auditBestEffort(tx, {
        operation: 'CLAIM_INVITE',
        entityType: 'User',
        entityId: params.realId,
        entityLabel: params.name ?? params.email,
        previousStatus: 'pending',
        newStatus: 'active',
        changedFields: ['status', 'id'],
        reason: `Invite claimed by GitHub user @${claimed.githubUsername}`,
        source: 'OAuth'
      })
    })
  }

  async updateRole(params: UpdateRoleParams): Promise<User | null> {
    return await this.updateWithAudit(params, { role: params.role }, current => ({
      operation: 'CHANGE_ROLE',
      previousStatus: current.role,
      newStatus: params.role,
      changedFields: ['role'],
      reason: `Role changed from ${current.role} to ${params.role}`
    }))
  }

  async updateOrgAdmin(params: UpdateOrgAdminParams): Promise<User | null> {
    return await this.updateWithAudit(params, { orgAdmin: params.orgAdmin }, current => ({
      operation: 'CHANGE_ORG_ADMIN',
      previousStatus: String(current.orgAdmin),
      newStatus: String(params.orgAdmin),
      changedFields: ['orgAdmin'],
      reason: `orgAdmin changed to ${params.orgAdmin}`
    }))
  }

  /** Tokens and memberships go with the user through ON DELETE CASCADE. */
  async deleteUser(userId: string): Promise<boolean> {
    const deleted = await this.db.delete(users).where(eq(users.id, userId)).returning({ id: users.id })
    return deleted.length > 0
  }

  private async updateWithAudit(
    params: { userId: string; performedBy: string; realUserId?: string | null },
    changes: Partial<Pick<UserRow, 'role' | 'orgAdmin'>>,
    describe: (current: UserRow) => {
      operation: string; previousStatus: string; newStatus: string; changedFields: string[]; reason: string
    }
  ): Promise<User | null> {
    return await this.db.transaction(async (tx) => {
      const [current] = await tx.select().from(users).where(eq(users.id, params.userId)).for('update')
      if (!current) return null

      await tx.update(users).set(changes).where(eq(users.id, params.userId))
      await this.auditBestEffort(tx, {
        ...describe(current),
        entityType: 'User',
        entityId: params.userId,
        entityLabel: current.name ?? current.email,
        source: 'API',
        userId: params.performedBy,
        realUserId: params.realUserId
      })
      return await selectUser(tx, params.userId)
    })
  }
}

async function selectUser(db: Db | DbTransaction, userId: string): Promise<User | null> {
  const [found] = await db.select(userSelection).from(users).where(eq(users.id, userId))
  return found ? toUser(found) : null
}

async function findTeams(tx: DbTransaction, names: string[]) {
  return await tx.select({ id: teams.id, name: teams.name }).from(teams)
    .where(inArray(teams.name, names))
    .orderBy(teams.name)
}

function toUser({ row, teams, canManage }: { row: UserRow; teams: UserTeam[]; canManage: string[] }): User {
  return {
    id: row.id,
    email: row.email,
    name: row.name,
    role: row.role,
    orgAdmin: row.orgAdmin,
    provider: row.provider,
    avatarUrl: row.avatarUrl,
    lastLogin: toIso(row.lastLogin),
    createdAt: toIso(row.createdAt),
    teams,
    canManage
  }
}

function toPendingUser(row: UserRow): PendingUser {
  return {
    id: row.id,
    email: row.email,
    name: row.name,
    provider: row.provider,
    role: row.role,
    avatarUrl: row.avatarUrl,
    githubUsername: row.githubUsername ?? '',
    status: row.status,
    inviteToken: row.inviteToken,
    inviteExpiresAt: toIso(row.inviteExpiresAt),
    createdAt: toIso(row.createdAt)
  }
}
