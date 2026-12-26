#!/usr/bin/env node

/**
 * Copy all data from Neo4j to an empty Postgres database (ADR-0009).
 *
 * Only reads from Neo4j. Stop everything that writes to it first. Create the
 * tables with `npm run db:migrate` before running this.
 *
 * Usage:
 *   npm run db:copy -- --dry-run                      # copy, check, then roll back
 *   npm run db:copy                                   # copy and keep
 *   npm run db:copy -- --steward "Vue=Frontend Team"  # pick one of several stewards
 *   npm run db:copy -- --ignore Component.oldField    # leave a property behind
 *
 * Connects with NEO4J_URI, NEO4J_USERNAME, NEO4J_PASSWORD and DATABASE_URL.
 */

import { existsSync } from 'node:fs'
import { loadEnvFile } from 'node:process'
import { parseArgs } from 'node:util'
import { getTableName } from 'drizzle-orm'
import neo4j, { type Driver } from 'neo4j-driver'
import { createDbConnection } from '../../server/utils/db'
import { planCopy, writeCopy, type Graph } from './graph-copy'

async function readGraph(driver: Driver): Promise<Graph> {
  const session = driver.session({ defaultAccessMode: neo4j.session.READ })
  try {
    // One transaction, so that nodes and links come from the same read.
    return await session.executeRead(async (tx) => {
      const nodes = await tx.run('MATCH (n) RETURN elementId(n) AS id, labels(n) AS labels, properties(n) AS properties')
      const links = await tx.run('MATCH (a)-[r]->(b) RETURN type(r) AS type, elementId(a) AS from, elementId(b) AS to, properties(r) AS properties')
      return {
        nodes: nodes.records.map(record => ({
          id: record.get('id'), label: record.get('labels').join(':'), properties: record.get('properties')
        })),
        links: links.records.map(record => record.toObject() as Graph['links'][number])
      }
    })
  } finally {
    await session.close()
  }
}

function parseStewards(values: string[]): Record<string, string> {
  return Object.fromEntries(values.map((value) => {
    const at = value.lastIndexOf('=')
    if (at < 1) throw new Error(`--steward must look like "Technology=Team", got '${value}'`)
    return [value.slice(0, at), value.slice(at + 1)]
  }))
}

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      'dry-run': { type: 'boolean', default: false },
      steward: { type: 'string', multiple: true, default: [] },
      ignore: { type: 'string', multiple: true, default: [] }
    }
  })
  if (existsSync('.env')) loadEnvFile('.env')
  const url = process.env.DATABASE_URL
  if (!url) throw new Error('DATABASE_URL is not set')
  const stewards = parseStewards(values.steward)

  const driver = neo4j.driver(
    process.env.NEO4J_URI || 'bolt://localhost:7687',
    neo4j.auth.basic(process.env.NEO4J_USERNAME || 'neo4j', process.env.NEO4J_PASSWORD || 'devpassword'),
    { disableLosslessIntegers: true }
  )
  const { db, close } = createDbConnection(url)
  try {
    const graph = await readGraph(driver)
    console.log(`Read ${graph.nodes.length} nodes and ${graph.links.length} links from Neo4j.`)

    const plan = planCopy(graph, { stewards, ignore: values.ignore })
    if (plan.notes.length > 0) console.log(`\nLeft out or filled in:\n${plan.notes.map(note => `  - ${note}`).join('\n')}`)
    if (plan.problems.length > 0) {
      console.error(`\nNothing was copied. Resolve these first:\n${plan.problems.map(problem => `  - ${problem}`).join('\n')}`)
      return 1
    }

    await writeCopy(db, plan, { dryRun: values['dry-run'] })
    console.log(`\nRows per table:\n${plan.tables.map(({ table, rows }) => `  ${getTableName(table).padEnd(34)}${rows.length}`).join('\n')}`)
    console.log(values['dry-run'] ? '\nDry run: everything fits. Nothing was kept.' : '\nDone. All rows were copied.')
    return 0
  } finally {
    await driver.close()
    await close()
  }
}

main().then((code) => { process.exitCode = code }, (error: unknown) => {
  const { message, cause } = error as Error
  // Drizzle puts the whole statement in the message, which can include personal data.
  console.error(cause instanceof Error ? cause.message : message)
  process.exitCode = 1
})
