import { and, desc, eq } from 'drizzle-orm'
import { apiTokens, teamMembers, teams, users } from '../database/schema'
import { BaseRepository, toIso } from './base.repository'

/**
 * How the token is used, so audit entries can distinguish a human API call
 * from automation (e.g. "was this a CI/CD pipeline or a person?").
 */
export type TokenType = 'user' | 'ci-cd' | 'service-account'

export interface ApiToken {
  id: string
  tokenHash: string
  createdAt: string
  expiresAt: string | null
  revoked: boolean
  createdBy: string
  description: string | null
  type: TokenType
}

export interface CreateTokenParams {
  id: string
  tokenHash: string
  createdAt: string
  expiresAt: string | null
  createdBy: string
  description: string | null
  type: TokenType
}

export interface TokenWithUser {
  token: ApiToken
  user: {
    id: string
    email: string
    role: string
    orgAdmin: boolean
    teams: Array<{ name: string; email: string | null }>
  }
}


type TokenRow = typeof apiTokens.$inferSelect

export class TokenRepository extends BaseRepository {
  async create(params: CreateTokenParams): Promise<ApiToken> {
    return await this.db.transaction(async (tx) => {
      const [owner] = await tx.select({ id: users.id }).from(users).where(eq(users.id, params.createdBy)).for('key share')
      if (!owner) throw new Error('Failed to create token - user not found')

      const [row] = await tx.insert(apiTokens).values({
        id: params.id,
        userId: owner.id,
        tokenHash: params.tokenHash,
        description: params.description,
        type: params.type ?? 'user',
        createdAt: new Date(params.createdAt),
        expiresAt: params.expiresAt ? new Date(params.expiresAt) : null
      }).returning()
      return this.toToken(row!)
    })
  }

  async findByHash(tokenHash: string): Promise<TokenWithUser | null> {
    const [row] = await this.db.select().from(apiTokens)
      .innerJoin(users, eq(users.id, apiTokens.userId))
      .where(and(eq(apiTokens.tokenHash, tokenHash), eq(apiTokens.revoked, false)))
    if (!row) return null

    const userTeams = await this.db.select({ name: teams.name, email: teams.email }).from(teamMembers)
      .innerJoin(teams, eq(teams.id, teamMembers.teamId))
      .where(eq(teamMembers.userId, row.users.id))
      .orderBy(teams.name)

    const { id, email, role, orgAdmin } = row.users
    return { token: this.toToken(row.api_tokens), user: { id, email, role, orgAdmin, teams: userTeams } }
  }

  /** Returns false unless the token exists and belongs to userId. */
  async revoke(tokenId: string, userId: string): Promise<boolean> {
    const revoked = await this.db.update(apiTokens).set({ revoked: true })
      .where(and(eq(apiTokens.id, tokenId), eq(apiTokens.userId, userId)))
      .returning({ id: apiTokens.id })
    return revoked.length > 0
  }

  async countActive(userId: string): Promise<number> {
    return await this.db.$count(apiTokens, and(eq(apiTokens.userId, userId), eq(apiTokens.revoked, false)))
  }

  async listByUser(userId: string): Promise<Omit<ApiToken, 'tokenHash'>[]> {
    const rows = await this.db.select().from(apiTokens)
      .where(eq(apiTokens.userId, userId))
      .orderBy(desc(apiTokens.createdAt), apiTokens.id)
    return rows.map((row) => {
      const { tokenHash: _hash, ...token } = this.toToken(row)
      return token
    })
  }

  private toToken(row: TokenRow): ApiToken {
    return {
      id: row.id,
      tokenHash: row.tokenHash,
      createdAt: row.createdAt.toISOString(),
      expiresAt: toIso(row.expiresAt),
      revoked: row.revoked,
      createdBy: row.userId,
      description: row.description,
      type: row.type
    }
  }
}
