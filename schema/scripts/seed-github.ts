#!/usr/bin/env node

/**
 * Seed Database from GitHub Repositories
 * 
 * This script performs a complete database seeding:
 * 1. Seeds the teams from fixtures
 * 2. Imports GitHub repositories through the admin import API
 * 3. Creates fixture-specific technology and ownership relationships
 * 
 * Usage:
 *   npm run seed:github                    # Full seed (fixtures + GitHub repos)
 *   npm run seed:github -- --clear         # Clear database first, then full seed
 *   npm run seed:github -- --repos="org/repo1,org/repo2"  # CLI repos
 * 
 * Requirements:
 *   - SEED_API_TOKEN environment variable (generate via UI or API)
 *   - Nuxt dev server running
 *   - Internet connection
 * 
 * Note: Repository metadata (default branch, description) is fetched from
 * the GitHub API by the import service.
 */

import { execSync } from 'child_process'
import { existsSync, readFileSync, writeFileSync } from 'fs'
import { join } from 'path'
import { loadEnvFile } from 'process'
import { randomBytes, createHash } from 'crypto'
import { and, eq } from 'drizzle-orm'
import { apiTokens, systems, teams, users } from '../../server/database/schema'
import type { Db } from '../../server/utils/db'
import { connectFromEnv } from './database'

// Variables already set win over .env
if (existsSync('.env')) loadEnvFile('.env')

interface RepositoryConfig {
  url: string
  branch: string
  system: {
    name: string
    domain: string
    ownerTeam: string
    businessCriticality: string
    environment: string
  }
  repository: {
    name: string
    description?: string
    isPublic: boolean
    requiresAuth: boolean
    scmType: string
    defaultBranch?: string
  }
}

interface GitHubReposConfig {
  repositories: RepositoryConfig[]
}

interface SeedOptions {
  clear: boolean
  repos?: string[]
}

const CONFIG_PATH = join(process.cwd(), 'schema', 'fixtures', 'github-repos.json')

/**
 * Return API base URL, preferring 127.0.0.1 over localhost to avoid
 * potential IPv6/hostname resolution issues when contacting the local dev server.
 */
function getApiBaseUrl(): string {
  const raw = process.env.NUXT_PUBLIC_API_BASE_URL || 'http://127.0.0.1:3000'
  if (raw.includes('localhost')) {
    const replaced = raw.replace(/localhost/g, '127.0.0.1')
    console.warn(`  ℹ️  Replacing localhost with 127.0.0.1 for API base URL: ${replaced}`)
    return replaced
  }
  return raw
}

/**
 * Process a single repository
 */
async function processRepository(config: RepositoryConfig, apiToken: string): Promise<void> {
  const repoName = config.url.split('/').pop() || 'unknown'
  
  console.log(`\n📦 Processing: ${config.url}`)
  
  try {
    const baseUrl = getApiBaseUrl()
    const response = await fetch(`${baseUrl}/api/admin/import/github`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${apiToken}`
      },
      body: JSON.stringify({
        repositoryUrl: config.url,
        systemName: config.system.name,
        domain: config.system.domain,
        ownerTeam: config.system.ownerTeam,
        businessCriticality: config.system.businessCriticality,
        environment: config.system.environment
      })
    })

    const result = await response.json().catch(() => null) as {
      data?: {
        systemName: string
        manifestsFound: number
        componentsAdded: number
        componentsUpdated: number
        relationshipsCreated: number
      }
      message?: string
      statusMessage?: string
    } | null

    if (!response.ok) {
      const message = result?.message || result?.statusMessage || response.statusText
      throw new Error(`Import API returned ${response.status}: ${message}. Is the Nuxt dev server running at ${baseUrl}?`)
    }

    console.log(`  ✅ Imported via GitHub import service`)
    console.log(`     System: ${result?.data?.systemName || config.system.name}`)
    console.log(`     Manifests found: ${result?.data?.manifestsFound ?? 0}`)
    console.log(`     Components added: ${result?.data?.componentsAdded ?? 0}`)
    console.log(`     Components updated: ${result?.data?.componentsUpdated ?? 0}`)
    console.log(`     Relationships created: ${result?.data?.relationshipsCreated ?? 0}`)
    
    console.log(`✅ Successfully processed ${repoName}\n`)
  } catch (error) {
    console.error(`❌ Error processing ${repoName}:`, error instanceof Error ? error.message : error)
    throw error
  }
}

/**
 * Run fixture seeding (teams)
 */
async function seedFixtures(clear: boolean): Promise<void> {
  console.log('\n📋 Seeding teams...\n')
  
  try {
    const clearFlag = clear ? ' -- --clear' : ''
    execSync(`npm run seed${clearFlag}`, {
      stdio: 'inherit'
    })
    console.log('\n✅ Teams seeded\n')
  } catch (error) {
    throw new Error(`Failed to seed fixtures: ${error instanceof Error ? error.message : error}`, { cause: error })
  }
}

/**
 * Ensure a technical user exists for seeding
 * Returns the user email
 */
async function ensureTechnicalUserExists(): Promise<string> {
  const { db, close } = connectFromEnv()
  
  try {
    // Check if any technical user exists
    const [existing] = await db.select({ id: users.id, email: users.email }).from(users)
      .where(eq(users.provider, 'technical')).limit(1)
    
    let userId: string
    let email: string
    
    if (existing) {
      email = existing.email ?? existing.id
      userId = existing.id
      console.log(`✅ Found existing technical user: ${email}\n`)
    } else {
      // No technical user exists, create one
      console.log('📝 No technical user found, creating one...\n')
      
      email = 'seed-bot@polaris.local'
      const name = 'Seed Bot'
      userId = `technical-${randomBytes(16).toString('hex')}`
      await db.insert(users).values({ id: userId, email, name, provider: 'technical', role: 'superuser' })
      
      console.log(`✅ Created technical user: ${email}`)
      console.log(`   Role: superuser`)
      console.log(`   Provider: technical\n`)
    }
    
    // Ensure a valid API token exists for this user
    await ensureApiToken(db, userId)
    
    return email
  } catch (error) {
    throw new Error(`Failed to ensure technical user exists: ${error instanceof Error ? error.message : error}`, { cause: error })
  } finally {
    await close()
  }
}

/**
 * Ensure a valid API token exists in the database for the given user.
 * If SEED_API_TOKEN is set, verify its hash exists. If not, generate
 * a new token, store it, and update .env.
 */
async function ensureApiToken(db: Db, userId: string): Promise<void> {
  const existingToken = process.env.SEED_API_TOKEN

  if (existingToken) {
    // Check if the hash of the current token exists in the database
    const tokenHash = createHash('sha256').update(existingToken, 'utf8').digest('hex')
    const valid = await db.$count(apiTokens, and(eq(apiTokens.tokenHash, tokenHash), eq(apiTokens.revoked, false)))

    if (valid > 0) {
      return // Token is valid and exists in the database
    }

    console.log('⚠️  SEED_API_TOKEN not found in database, creating it...\n')
  }

  // Generate a new token or store the existing one
  const plaintextToken = existingToken || randomBytes(32).toString('base64url')
  const tokenHash = createHash('sha256').update(plaintextToken, 'utf8').digest('hex')
  const tokenId = randomBytes(16).toString('hex')
  await db.insert(apiTokens).values({ id: tokenId, userId, tokenHash, description: 'Auto-generated seed token' })

  // Update .env if we generated a new token or need to persist the current one
  if (!existingToken) {
    const envPath = join(process.cwd(), '.env')
    if (existsSync(envPath)) {
      let envContent = readFileSync(envPath, 'utf-8')
      if (envContent.includes('SEED_API_TOKEN=')) {
        envContent = envContent.replace(/SEED_API_TOKEN=.*/, `SEED_API_TOKEN=${plaintextToken}`)
      } else {
        envContent += `\nSEED_API_TOKEN=${plaintextToken}\n`
      }
      writeFileSync(envPath, envContent)
    }
    process.env.SEED_API_TOKEN = plaintextToken
    console.log(`✅ Generated new API token and saved to .env\n`)
  } else {
    console.log(`✅ Stored existing SEED_API_TOKEN in database\n`)
  }
}

/**
 * Load repository configurations
 * Note: Branch and description will be fetched from GitHub API during processing
 */
function loadConfigurations(options: SeedOptions): RepositoryConfig[] {
  if (options.repos && options.repos.length > 0) {
    // Parse CLI repos (simplified - just URL)
    // Branch will be fetched from GitHub API during processing
    return options.repos.map(repo => {
      const url = repo.startsWith('http') ? repo : `https://github.com/${repo}`
      const name = repo.split('/').pop() || 'unknown'
      
      return {
        url,
        branch: 'main', // Will be overridden by GitHub API
        system: {
          name: name,
          domain: 'Development',
          ownerTeam: 'Platform Team',
          businessCriticality: 'medium',
          environment: 'dev'
        },
        repository: {
          name,
          isPublic: true,
          requiresAuth: false,
          scmType: 'git'
        }
      }
    })
  }
  
  // Load from config file
  if (!existsSync(CONFIG_PATH)) {
    throw new Error(`Configuration file not found: ${CONFIG_PATH}`)
  }
  
  const configContent = readFileSync(CONFIG_PATH, 'utf-8')
  const config: GitHubReposConfig = JSON.parse(configContent)
  
  return config.repositories
}

/**
 * Create team-system ownership relationships from fixture data
 * These link teams to systems created by GitHub seeding
 */
async function createTeamSystemRelationships(): Promise<void> {
  console.log('\n🔗 Creating team-system relationships...\n')
  
  const fixturesPath = join(process.cwd(), 'schema/fixtures/tech-catalog.json')
  if (!existsSync(fixturesPath)) {
    console.log('  ⚠️  Fixtures file not found, skipping team-system relationships')
    return
  }
  
  const fixtures = JSON.parse(readFileSync(fixturesPath, 'utf-8'))
  const teamSystems = fixtures.github_systems?.team_systems
  
  if (!teamSystems || teamSystems.length === 0) {
    console.log('  ℹ️  No team-system relationships defined in fixtures')
    return
  }
  
  const { db, close } = connectFromEnv()
  
  try {
    for (const rel of teamSystems) {
      const [team] = await db.select({ id: teams.id }).from(teams).where(eq(teams.name, rel.team))
      const updated = team
        ? await db.update(systems).set({ ownerTeamId: team.id }).where(eq(systems.name, rel.system)).returning({ id: systems.id })
        : []
      console.log(updated.length > 0
        ? `  ✅ ${rel.team} -> ${rel.system}`
        : `  ⚠️  Could not link ${rel.team} -> ${rel.system} (team or system not found)`)
    }
  } finally {
    await close()
  }
}

/**
 * Create technologies from SBOM-discovered components.
 *
 * Reads the component_technologies section from the fixture file and, for each
 * entry where the component actually exists in the database, creates a Technology
 * linked to all matching components, with ownerTeam as its steward.
 */
async function createTechnologiesFromComponents(apiToken: string): Promise<void> {
  console.log('\n🔧 Creating technologies from discovered components...\n')

  const fixturesPath = join(process.cwd(), 'schema/fixtures/tech-catalog.json')
  if (!existsSync(fixturesPath)) {
    console.log('  ⚠️  Fixtures file not found, skipping')
    return
  }

  const fixtures = JSON.parse(readFileSync(fixturesPath, 'utf-8'))
  const componentTechs = fixtures.component_technologies
  if (!componentTechs || componentTechs.length === 0) {
    console.log('  ℹ️  No component_technologies defined in fixtures')
    return
  }

  const baseUrl = getApiBaseUrl()

  // Create technologies via the API. This claims an existing,
  // currently-unlinked Component named ct.componentName -- if no such
  // Component exists (e.g. this repo doesn't actually depend on it), the
  // API 404s and the failure branch below skips it, which is correct: a
  // Technology can never be created without real SBOM evidence.
  for (const ct of componentTechs) {
    try {
      const response = await fetch(`${baseUrl}/api/technologies`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${apiToken}`
        },
        body: JSON.stringify({
          name: ct.technology.name,
          type: ct.technology.type,
          domain: ct.technology.domain,
          vendor: ct.technology.vendor,
          ownerTeam: ct.ownerTeam,
          componentName: ct.componentName,
          componentPackageManager: ct.packageManager
        })
      })

      if (response.ok) {
        console.log(`  ✅ Created technology: ${ct.technology.name} (from component: ${ct.componentName})`)
      } else if (response.status === 409) {
        console.log(`  ℹ️  Technology already exists: ${ct.technology.name}`)
      } else {
        const err = await response.json()
        console.warn(`  ⚠️  Failed to create ${ct.technology.name}: ${err.message || response.status}`)
        continue
      }
    } catch (error) {
      console.warn(`  ⚠️  Error creating ${ct.technology.name}: ${error instanceof Error ? error.message : error}`)
      continue
    }
  }
}

/**
 * Main seeding function
 */
async function seedFromGitHub(options: SeedOptions): Promise<void> {
  console.log('\n🌟 GitHub SBOM Seeding\n')
  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n')
  
  // Seed fixtures first (teams)
  // SBOM-discoverable technologies (React, Vue, etc.) are created later from components
  // This must run before ensureTechnicalUserExists because --clear empties every table
  await seedFixtures(options.clear)
  
  // Ensure a technical user and API token exist (after fixtures, which may clear the DB)
  const userEmail = await ensureTechnicalUserExists()
  
  // Check for API token
  const apiToken = process.env.SEED_API_TOKEN
  if (!apiToken) {
    console.log('⚠️  SEED_API_TOKEN not found in environment\n')
    console.log(`Please generate an API token for ${userEmail} via the UI (/users)`)
    console.log('or API (POST /api/admin/users/<userId>/tokens), then add to .env:')
    console.log('  SEED_API_TOKEN=your-token-here\n')
    process.exit(1)
  }
  
  try {
    // Load configurations
    const repositories = loadConfigurations(options)
    console.log(`📋 Found ${repositories.length} repositories to process\n`)
    
    // Process each repository
    let successCount = 0
    let failureCount = 0
    
    for (const config of repositories) {
      try {
        await processRepository(config, apiToken)
        successCount++
      } catch {
        failureCount++
        console.error(`\n❌ Failed to process ${config.url}\n`)
      }
    }
    
    // Create technologies, with their steward, from discovered components
    await createTechnologiesFromComponents(apiToken)
    
    // Create team-system relationships from fixtures
    // This links teams to the systems we just created from GitHub
    await createTeamSystemRelationships()
    
    // Summary
    console.log('\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━')
    console.log('📊 Summary:')
    console.log(`   ✅ Successful: ${successCount}`)
    console.log(`   ❌ Failed: ${failureCount}`)
    console.log(`   📦 Total: ${repositories.length}`)
    console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n')
    
    if (failureCount > 0) {
      process.exit(1)
    }
  } catch (error) {
    console.error('\n❌ Error:', error instanceof Error ? error.message : error)
    process.exit(1)
  }
}

// Parse command line arguments
const args = process.argv.slice(2)
const options: SeedOptions = {
  clear: args.includes('--clear'),
  repos: args.find(arg => arg.startsWith('--repos='))?.split('=')[1]?.split(',')
}

// Execute seeding
seedFromGitHub(options)
  .then(() => process.exit(0))
  .catch(error => {
    console.error('Unhandled error:', error)
    process.exit(1)
  })
