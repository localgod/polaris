import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { planCopy, writeCopy, type CopyOptions, type Graph } from '../../../../schema/scripts/graph-copy'
import * as t from '../../../../server/database/schema'
import { getPgTestContext, truncateAll, type PgTestContext } from '../../../fixtures/pg-test-helper'

let ctx: PgTestContext

beforeAll(async () => { ctx = await getPgTestContext() })
afterAll(async () => { await ctx?.close() })
beforeEach(async (test) => {
  if (!ctx.available) return test.skip()
  await truncateAll(ctx.db)
})

/** Builds a graph. Nodes are named by the caller, and links refer to those names. */
function graphOf(nodes: Record<string, [label: string, properties?: object]>, links: Array<[from: string, type: string, to: string, properties?: object]>): Graph {
  return {
    nodes: Object.entries(nodes).map(([id, [label, properties = {}]]) => ({ id, label, properties: { ...properties } })),
    links: links.map(([from, type, to, properties = {}]) => ({ from, type, to, properties: { ...properties } }))
  }
}

const vue = ['Component', { name: 'vue', version: '3.0.0', purl: 'pkg:npm/vue@3.0.0', createdAt: '2026-01-01T00:00:00.123000000Z' }] as [string, object]

/** A small graph that can be copied as it is. */
const valid = () => graphOf({
  web: ['Team', { name: 'Web' }],
  ada: ['User', { id: 'ada', email: 'ada@example.com', provider: 'github', role: 'user', orgAdmin: false }],
  shop: ['System', { name: 'Shop' }],
  tech: ['Technology', { name: 'Vue' }],
  vue,
  hash: ['Hash', { algorithm: 'SHA-1', value: 'abc' }],
  violation: ['LicenseViolation', {
    systemName: 'Shop', componentPurl: 'p', licenseId: 'GPL', naturalKey: 'Shop|p|GPL', status: 'open', firstDetectedAt: '2026-01-01T00:00:00Z', lastSeenAt: '2026-01-02T00:00:00Z'
  }],
  waiver: ['Waiver', { reason: 'ok', createdBy: 'ada', createdAt: '2026-01-01T00:00:00Z', expiresAt: '2027-01-01T00:00:00Z' }],
  log: ['AuditLog', { operation: 'ADD_MEMBER', entityType: 'User', entityId: 'ada', source: 'API', timestamp: '2026-01-01T00:00:00Z', changes: '{"a":{"before":1,"after":2}}' }],
  migration: ['Migration', { version: '1' }]
}, [
  ['ada', 'MEMBER_OF', 'web'],
  ['web', 'OWNS', 'shop'],
  ['web', 'STEWARDED_BY', 'tech'],
  ['web', 'APPROVES', 'tech', { time: 'invest', approvedBy: 'ada' }],
  ['web', 'USES', 'tech', { systemCount: 1, firstUsed: '2026-01-01T00:00:00Z', lastVerified: '2026-01-01T00:00:00Z' }],
  ['shop', 'USES', 'vue', { isDirect: true, scope: 'runtime' }],
  ['vue', 'IS_VERSION_OF', 'tech'],
  ['vue', 'HAS_HASH', 'hash'],
  ['waiver', 'WAIVES', 'violation'],
  ['log', 'AUDITS', 'ada'],
  ['log', 'AUDITS', 'web']
])

/** The valid graph with changes, and the problems that leaves. */
const problemsWith = (change: (graph: Graph) => void, options?: CopyOptions) => {
  const graph = valid()
  change(graph)
  return planCopy(graph, options).problems
}
const addNode = (id: string, label: string, properties: object = {}) => (graph: Graph) => { graph.nodes.push({ id, label, properties: { ...properties } }) }
const addLink = (from: string, type: string, to: string) => (graph: Graph) => { graph.links.push({ from, type, to, properties: {} }) }

describe('[contract] copying Neo4j to Postgres (ADR-0009)', () => {
  it('copies nodes, links and values', async () => {
    const plan = planCopy(valid())
    expect(plan.problems).toEqual([])
    await writeCopy(ctx.db, plan)

    const [team] = await ctx.db.select().from(t.teams)
    const [technology] = await ctx.db.select().from(t.technologies)
    const [component] = await ctx.db.select().from(t.components)
    const [violation] = await ctx.db.select().from(t.violations)
    expect(technology).toMatchObject({ name: 'Vue', stewardTeamId: team!.id })
    expect(component).toMatchObject({ purl: 'pkg:npm/vue@3.0.0', technologyId: technology!.id, createdAt: new Date('2026-01-01T00:00:00.123Z') })
    expect(violation).toMatchObject({ type: 'license', lastSeenAt: new Date('2026-01-02') })
    expect(await ctx.db.select().from(t.waivers)).toMatchObject([{ violationId: violation!.id, revokedAt: null }])
    expect(await ctx.db.select().from(t.systems)).toMatchObject([{ ownerTeamId: team!.id }])
    expect(await ctx.db.select().from(t.teamMembers)).toEqual([{ userId: 'ada', teamId: team!.id }])
    expect(await ctx.db.select().from(t.systemComponents)).toMatchObject([{ componentId: component!.id, isDirect: true, scope: 'runtime' }])
    expect(await ctx.db.select().from(t.componentHashes)).toEqual([{ componentId: component!.id, algorithm: 'SHA-1', value: 'abc' }])
    expect(await ctx.db.select().from(t.approvalsHistory)).toMatchObject([{ teamName: 'Web', technologyName: 'Vue', time: 'invest', approvedBy: 'ada' }])
    expect(await ctx.db.select().from(t.auditLogs)).toMatchObject([{ relatedTeamId: team!.id, changes: { a: { before: 1, after: 2 } } }])
  })

  it('does not invent a creation time', async () => {
    await writeCopy(ctx.db, planCopy(valid()))
    expect((await ctx.db.select().from(t.teams))[0]!.createdAt).toBeNull()
  })

  it('reports several stewards until one is chosen', () => {
    const second = (graph: Graph) => {
      addNode('data', 'Team', { name: 'Data' })(graph)
      addLink('data', 'STEWARDED_BY', 'tech')(graph)
    }
    expect(problemsWith(second)).toEqual([`Technology 'Vue' has several STEWARDED_BY links: Team 'Data', Team 'Web'`])
    expect(problemsWith(second, { stewards: { Vue: 'Nobody' } })).toHaveLength(1)
    expect(problemsWith(second, { stewards: { Vue: 'Data' } })).toEqual([])
    expect(problemsWith(() => {}, { stewards: { Typo: 'Web' } })).toHaveLength(1)
  })

  it.each([
    ['a label', addNode('x', 'Mystery')],
    ['a link', addLink('web', 'ENFORCES', 'tech')],
    ['a property', (graph: Graph) => { graph.nodes[0]!.properties.nickname = 'W' }],
    ['a property of a link', (graph: Graph) => { graph.links[0]!.properties.since = '2026' }],
    ['a value of the wrong type', (graph: Graph) => { graph.nodes.find(node => node.id === 'log')!.properties.changes = '{broken' }],
    ['a missing required value', (graph: Graph) => { Reflect.deleteProperty(graph.nodes.find(node => node.id === 'vue')!.properties, 'version') }],
    ['a missing required link', addNode('x', 'ApiToken', { id: 'x', tokenHash: 'h', createdAt: '2026-01-01T00:00:00Z' })],
    ['a technology without a component', addNode('x', 'Technology', { name: 'Empty' })],
    ['a component of two technologies', (graph: Graph) => {
      addNode('x', 'Technology', { name: 'Other' })(graph)
      addLink('vue', 'IS_VERSION_OF', 'x')(graph)
    }]
  ])('reports %s it cannot copy', (_what, change) => {
    expect(problemsWith(change)).not.toEqual([])
  })

  it('notes what it leaves out', () => {
    const graph = valid()
    addNode('x', 'HealthSnapshot', { componentPurl: 'gone', componentName: 'gone' })(graph)
    addLink('ada', 'MEMBER_OF', 'web')(graph)
    graph.nodes[0]!.properties.nickname = 'W'
    const { problems, notes } = planCopy(graph, { ignore: ['Team.nickname'] })

    expect(problems).toEqual([])
    for (const part of ['Migration:', 'HealthSnapshot:', 'MEMBER_OF', 'Team.nickname']) {
      expect(notes.some(note => note.includes(part)), part).toBe(true)
    }
  })

  it('keeps nothing after a dry run, a failure, or problems', async () => {
    await writeCopy(ctx.db, planCopy(valid()), { dryRun: true })
    expect(await ctx.db.$count(t.teams)).toBe(0)

    const duplicate = valid()
    addNode('x', 'Team', { name: 'Web' })(duplicate)
    await expect(writeCopy(ctx.db, planCopy(duplicate))).rejects.toThrow()
    expect(await ctx.db.$count(t.teams)).toBe(0)

    const incomplete = valid()
    addNode('x', 'Mystery')(incomplete)
    await expect(writeCopy(ctx.db, planCopy(incomplete))).rejects.toThrow()
  })

  it('refuses a database that already has data', async () => {
    await writeCopy(ctx.db, planCopy(valid()))
    await expect(writeCopy(ctx.db, planCopy(valid()))).rejects.toThrow('not empty')
    expect(await ctx.db.$count(t.teams)).toBe(1)
  })
})
