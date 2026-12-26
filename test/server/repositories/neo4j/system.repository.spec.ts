import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest'
import { SystemRepository } from '../../../../server/repositories/neo4j/system.repository'
import { getTestContext, cleanupTestData, seed, type TestContext } from '../../../fixtures/neo4j-test-helper'
import type { Session } from 'neo4j-driver'

const PREFIX = 'test_system_repo_'
let ctx: TestContext
let repo: SystemRepository
let session: Session

beforeAll(async () => { ctx = await getTestContext() })
afterAll(async () => { if (ctx.neo4jAvailable) await cleanupTestData(ctx.driver, { prefix: PREFIX }) })

beforeEach(async () => {
  if (!ctx.neo4jAvailable) return
  await cleanupTestData(ctx.driver, { prefix: PREFIX })
  repo = new SystemRepository(ctx.driver)
  session = ctx.driver.session()
})

afterEach(async () => { if (session) await session.close() })

describe('SystemRepository', () => {
  describe('[pin] findAll()', () => {
    it('should return systems with required properties', async () => {
      if (!ctx.neo4jAvailable) return
      await seed(ctx.driver, `
        CREATE (:System {
          name: $name, domain: 'Platform', ownerTeam: 'Platform Team',
          businessCriticality: 'high', environment: 'prod'
        })
      `, { name: `${PREFIX}polaris-api` })

      const { data } = await repo.findAll()
      const sys = data.find(s => s.name === `${PREFIX}polaris-api`)

      expect(sys).toBeDefined()
      expect(sys!).toHaveProperty('name')
      expect(sys!).toHaveProperty('domain')
      expect(sys!).toHaveProperty('businessCriticality')
      expect(sys!).toHaveProperty('componentCount')
      expect(sys!).toHaveProperty('repositoryCount')
    })

    it('should return multiple systems', async () => {
      if (!ctx.neo4jAvailable) return
      await seed(ctx.driver, `
        CREATE (:System { name: $n1, domain: 'Test', businessCriticality: 'low' })
        CREATE (:System { name: $n2, domain: 'Test', businessCriticality: 'critical' })
        CREATE (:System { name: $n3, domain: 'Test', businessCriticality: 'high' })
      `, { n1: `${PREFIX}low`, n2: `${PREFIX}critical`, n3: `${PREFIX}high` })

      const { data } = await repo.findAll()
      const test = data.filter(s => s.name.startsWith(PREFIX))

      expect(test.length).toBe(3)
    })

    it('should count only direct components', async () => {
      if (!ctx.neo4jAvailable) return
      await seed(ctx.driver, `
        CREATE (s:System { name: $system, domain: 'Platform', businessCriticality: 'medium' })
        CREATE (direct:Component { name: $direct, version: '1.0.0' })
        CREATE (transitive:Component { name: $transitive, version: '2.0.0' })
        CREATE (s)-[:USES { isDirect: true }]->(direct)
        CREATE (s)-[:USES { isDirect: false }]->(transitive)
      `, {
        system: `${PREFIX}direct-count`,
        direct: `${PREFIX}direct-component`,
        transitive: `${PREFIX}transitive-component`
      })

      const { data } = await repo.findAll()
      const sys = data.find(s => s.name === `${PREFIX}direct-count`)

      expect(sys).toBeDefined()
      expect(sys!.componentCount).toBe(1)
    })
  })

  describe('[pin] findByName()', () => {
    it('should return null for non-existent system', async () => {
      if (!ctx.neo4jAvailable) return
      expect(await repo.findByName(`${PREFIX}nonexistent`)).toBeNull()
    })

    it('should return system with team and counts', async () => {
      if (!ctx.neo4jAvailable) return
      await seed(ctx.driver, `
        MERGE (team:Team { name: $team })
        CREATE (s:System { name: $name, domain: 'Platform', businessCriticality: 'medium', environment: 'dev' })
        CREATE (team)-[:OWNS]->(s)
        CREATE (c1:Component { name: $c1, version: '1.0.0' })
        CREATE (c2:Component { name: $c2, version: '2.0.0' })
        MERGE (r:Repository { url: $url }) ON CREATE SET r.name = 'repo'
        CREATE (s)-[:USES { isDirect: true }]->(c1)
        CREATE (s)-[:USES { isDirect: false }]->(c2)
        CREATE (s)-[:HAS_SOURCE_IN]->(r)
      `, {
        name: `${PREFIX}test-system`, team: `${PREFIX}Platform Team`,
        c1: `${PREFIX}comp1`, c2: `${PREFIX}comp2`,
        url: `https://github.com/test/${PREFIX}repo`
      })

      const sys = await repo.findByName(`${PREFIX}test-system`)

      expect(sys).not.toBeNull()
      expect(sys!.name).toBe(`${PREFIX}test-system`)
      expect(sys!.ownerTeam).toBe(`${PREFIX}Platform Team`)
      expect(sys!.componentCount).toBe(1)
      expect(sys!.repositoryCount).toBe(1)
    })
  })

  describe('[pin] exists()', () => {
    it('should return false for non-existent system', async () => {
      if (!ctx.neo4jAvailable) return
      expect(await repo.exists(`${PREFIX}nonexistent`)).toBe(false)
    })

    it('should return true for existing system', async () => {
      if (!ctx.neo4jAvailable) return
      await seed(ctx.driver, `CREATE (:System { name: $name, domain: 'Test' })`, { name: `${PREFIX}exists` })

      expect(await repo.exists(`${PREFIX}exists`)).toBe(true)
    })
  })

  describe('[pin] create()', () => {
    it('should create a system and return its name', async () => {
      if (!ctx.neo4jAvailable) return
      await seed(ctx.driver, `MERGE (:Team { name: $t })`, { t: `${PREFIX}Platform Team` })
      const name = await repo.create({
        name: `${PREFIX}new-system`, domain: 'Platform',
        ownerTeam: `${PREFIX}Platform Team`, businessCriticality: 'high',
        environment: 'prod', repositories: [], userId: 'test-user'
      })

      expect(name).toBe(`${PREFIX}new-system`)
      expect(await repo.exists(`${PREFIX}new-system`)).toBe(true)
    })

    it('should create system with all properties', async () => {
      if (!ctx.neo4jAvailable) return
      await seed(ctx.driver, `MERGE (:Team { name: $t })`, { t: `${PREFIX}Customer Team` })

      await repo.create({
        name: `${PREFIX}full`, domain: 'Customer',
        ownerTeam: `${PREFIX}Customer Team`, businessCriticality: 'critical',
        environment: 'staging', repositories: [], userId: 'test-user'
      })

      const sys = await repo.findByName(`${PREFIX}full`)

      expect(sys).not.toBeNull()
      expect(sys!.domain).toBe('Customer')
      expect(sys!.ownerTeam).toBe(`${PREFIX}Customer Team`)
      expect(sys!.businessCriticality).toBe('critical')
    })
  })

  describe('[contract] delete()', () => {
    it('should delete an existing system', async () => {
      if (!ctx.neo4jAvailable) return
      await seed(ctx.driver, `CREATE (:System { name: $name, domain: 'Test' })`, { name: `${PREFIX}to-delete` })

      expect(await repo.exists(`${PREFIX}to-delete`)).toBe(true)
      await repo.delete(`${PREFIX}to-delete`, 'test-user', {})
      expect(await repo.exists(`${PREFIX}to-delete`)).toBe(false)
    })

    it('should delete components that are only used by the deleted system', async () => {
      if (!ctx.neo4jAvailable) return
      await seed(ctx.driver, `
        CREATE (s:System { name: $sys, domain: 'Test' })
        CREATE (c:Component { name: $comp, version: '1.0.0', purl: $purl })
        CREATE (s)-[:USES]->(c)
      `, { sys: `${PREFIX}sys-rels`, comp: `${PREFIX}comp`, purl: `pkg:npm/${PREFIX}comp@1.0.0` })

      await repo.delete(`${PREFIX}sys-rels`, 'test-user', {})

      const result = await session.run(
        `MATCH (c:Component { name: $comp }) RETURN c`,
        { comp: `${PREFIX}comp` }
      )
      expect(result.records.length).toBe(0)
    })

    it('should keep components that are still used by another system', async () => {
      if (!ctx.neo4jAvailable) return
      await seed(ctx.driver, `
        CREATE (s1:System { name: $sys1, domain: 'Test' })
        CREATE (s2:System { name: $sys2, domain: 'Test' })
        CREATE (c:Component { name: $comp, version: '1.0.0', purl: $purl })
        CREATE (s1)-[:USES]->(c)
        CREATE (s2)-[:USES]->(c)
      `, {
        sys1: `${PREFIX}sys-shared-1`,
        sys2: `${PREFIX}sys-shared-2`,
        comp: `${PREFIX}shared-comp`,
        purl: `pkg:npm/${PREFIX}shared-comp@1.0.0`
      })

      await repo.delete(`${PREFIX}sys-shared-1`, 'test-user', {})

      const result = await session.run(
        `MATCH (c:Component { name: $comp }) RETURN c`,
        { comp: `${PREFIX}shared-comp` }
      )
      expect(result.records.length).toBe(1)
    })
  })

  describe('[pin] getCurrentState() / getCurrentStateFull()', () => {
    it('should return null for a non-existent system', async () => {
      if (!ctx.neo4jAvailable) return
      expect(await repo.getCurrentState(`${PREFIX}nonexistent`)).toBeNull()
      expect(await repo.getCurrentStateFull(`${PREFIX}nonexistent`)).toBeNull()
    })

    it('should return current mutable properties', async () => {
      if (!ctx.neo4jAvailable) return
      await seed(ctx.driver, `
        MERGE (team:Team { name: $team })
        CREATE (s:System { name: $name, domain: 'Platform', businessCriticality: 'medium', environment: 'dev', description: 'orig' })
        CREATE (team)-[:OWNS]->(s)
      `, { name: `${PREFIX}state`, team: `${PREFIX}Owner Team` })

      const props = await repo.getCurrentState(`${PREFIX}state`)
      expect(props).toMatchObject({ domain: 'Platform', businessCriticality: 'medium', environment: 'dev', description: 'orig' })

      const fullProps = await repo.getCurrentStateFull(`${PREFIX}state`)
      expect(fullProps).toMatchObject({ domain: 'Platform', businessCriticality: 'medium', environment: 'dev', ownerTeam: `${PREFIX}Owner Team` })
    })
  })

  describe('[contract] updatePatch()', () => {
    it('should apply only the given SET clauses and write an audit entry', async () => {
      if (!ctx.neo4jAvailable) return
      await seed(ctx.driver, `CREATE (:System { name: $name, domain: 'Platform', businessCriticality: 'medium', environment: 'dev' })`, { name: `${PREFIX}patch-me` })

      const result = await repo.updatePatch(
        `${PREFIX}patch-me`,
        ['s.environment = $environment'],
        { environment: 'prod', userId: 'test-user', realUserId: null, changes: '{}', changedFields: ['environment'] }
      ) as { environment: string; businessCriticality: string }

      expect(result.environment).toBe('prod')
      expect(result.businessCriticality).toBe('medium')

      const auditResult = await session.run(
        `MATCH (a:AuditLog)-[:AUDITS]->(s:System { name: $name }) RETURN a.operation as operation`,
        { name: `${PREFIX}patch-me` }
      )
      expect(auditResult.records.map(r => r.get('operation'))).toContain('UPDATE')
    })

    it('should return null for a non-existent system', async () => {
      if (!ctx.neo4jAvailable) return
      const result = await repo.updatePatch(
        `${PREFIX}nonexistent`,
        ['s.environment = $environment'],
        { environment: 'prod', userId: 'test-user', realUserId: null, changes: '{}', changedFields: ['environment'] }
      )
      expect(result).toBeNull()
    })
  })

  describe('[contract] updatePut()', () => {
    it('should replace all fields, reassign owner team, and write an audit entry', async () => {
      if (!ctx.neo4jAvailable) return
      await seed(ctx.driver, `
        MERGE (oldTeam:Team { name: $oldTeam })
        MERGE (newTeam:Team { name: $newTeam })
        CREATE (s:System { name: $name, domain: 'Old', businessCriticality: 'low', environment: 'dev' })
        CREATE (oldTeam)-[:OWNS]->(s)
      `, { name: `${PREFIX}put-me`, oldTeam: `${PREFIX}Old Team`, newTeam: `${PREFIX}New Team` })

      const result = await repo.updatePut({
        name: `${PREFIX}put-me`,
        domain: 'New',
        ownerTeam: `${PREFIX}New Team`,
        businessCriticality: 'critical',
        environment: 'prod',
        description: 'replaced',
        userId: 'test-user',
        realUserId: null,
        changes: '{}'
      }) as { domain: string; ownerTeam: string; businessCriticality: string; environment: string }

      expect(result.domain).toBe('New')
      expect(result.ownerTeam).toBe(`${PREFIX}New Team`)
      expect(result.businessCriticality).toBe('critical')
      expect(result.environment).toBe('prod')

      const oldOwnsResult = await session.run(
        `MATCH (:Team { name: $oldTeam })-[:OWNS]->(:System { name: $name }) RETURN count(*) as c`,
        { oldTeam: `${PREFIX}Old Team`, name: `${PREFIX}put-me` }
      )
      expect(oldOwnsResult.records[0]!.get('c').toNumber()).toBe(0)

      const auditResult = await session.run(
        `MATCH (a:AuditLog)-[:AUDITS]->(s:System { name: $name }) RETURN a.operation as operation`,
        { name: `${PREFIX}put-me` }
      )
      expect(auditResult.records.map(r => r.get('operation'))).toContain('UPDATE')
    })

    it('should return null for a non-existent system', async () => {
      if (!ctx.neo4jAvailable) return
      await seed(ctx.driver, `MERGE (:Team { name: $t })`, { t: `${PREFIX}Some Team` })
      const result = await repo.updatePut({
        name: `${PREFIX}nonexistent`,
        domain: 'New',
        ownerTeam: `${PREFIX}Some Team`,
        businessCriticality: 'critical',
        environment: 'prod',
        description: null,
        userId: 'test-user',
        realUserId: null,
        changes: '{}'
      })
      expect(result).toBeNull()
    })
  })

})
