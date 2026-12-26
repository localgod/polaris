import { eq, sql } from 'drizzle-orm'
import { repositories, systemRepositories, systems } from '../../database/schema'
import type { Repository } from '~~/types/api'
import type { SourceRepositoryRepository } from '../source-repository.repository'
import { PgRepository, toIso, type RepositoryContract } from './base.repository'

const systemCount = sql<number>`(select count(*)::int from system_repositories x where x.repository_id = "repositories"."id")`

export class PgSourceRepositoryRepository extends PgRepository implements RepositoryContract<SourceRepositoryRepository> {
  async findAll(): Promise<Repository[]> {
    const rows = await this.db.select({ row: repositories, systemCount }).from(repositories)
      .orderBy(repositories.name, repositories.url)
    return rows.map(({ row, systemCount }) => toRepository(row, systemCount))
  }

  async findByUrl(url: string): Promise<Repository | null> {
    const [found] = await this.db.select({ row: repositories, systemCount }).from(repositories)
      .where(eq(repositories.url, url))
    return found ? toRepository(found.row, found.systemCount) : null
  }

  async updateLastScan(url: string): Promise<void> {
    await this.db.update(repositories).set({ lastSbomScanAt: sql`now()`, updatedAt: sql`now()` })
      .where(eq(repositories.url, url))
  }

  async createWithSystem(data: { url: string; name: string; systemName: string }): Promise<Repository> {
    return await this.db.transaction(async (tx) => {
      const [system] = await tx.select({ id: systems.id }).from(systems)
        .where(eq(systems.name, data.systemName)).for('key share')
      if (!system) throw new Error('Failed to create repository')

      const [row] = await tx.insert(repositories).values({ url: data.url, name: data.name }).returning()
      await tx.insert(systemRepositories).values({ systemId: system.id, repositoryId: row!.id })
      return toRepository(row!, 1)
    })
  }
}

function toRepository(row: typeof repositories.$inferSelect, systemCount: number): Repository {
  return {
    url: row.url,
    name: row.name,
    createdAt: toIso(row.createdAt),
    updatedAt: toIso(row.updatedAt),
    lastSbomScanAt: toIso(row.lastSbomScanAt),
    systemCount
  }
}
