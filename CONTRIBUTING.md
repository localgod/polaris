# Contributing to Polaris

Thank you for your interest in contributing to Polaris! This document provides guidelines for contributing to this Nuxt 4 + PostgreSQL project.

## Quick Start

### Prerequisites

- Node.js 24 (see `.nvmrc`)
- Docker and Docker Compose
- Git

### Setup

1. **Fork and clone the repository**:
   ```bash
   git clone https://github.com/YOUR_USERNAME/polaris.git
   cd polaris
   ```

2. **Open in Dev Container** (recommended):
   - Open in VS Code with Dev Containers extension
   - Reopen in Container when prompted
   - Everything starts automatically:
     - Yes PostgreSQL service
     - Yes Environment variables (`.env` created)
     - Yes Dependencies installed

3. **Verify setup**:
   ```bash
   # Create the tables and add sample teams
   npm run db:migrate
   npm run seed

   # Start Nuxt dev server
   npm run dev
   
   # Visit http://localhost:3000
   # Database status should show "Online"
   ```

### Manual Setup (without Dev Container)

```bash
# Start PostgreSQL
cd .devcontainer && docker compose up -d postgres && cd ..

# Create .env file
cp .env.example .env

# Install dependencies
npm install

# Run migrations
npm run db:migrate

# Start dev server
npm run dev
```

### Authentication Setup (Optional)

Authentication is optional for development. All data is publicly readable without authentication.

**To enable authentication:**

1. **Create GitHub OAuth App:**
   - Go to [GitHub Developer Settings](https://github.com/settings/developers)
   - Create new OAuth App
   - Set callback URL: `http://localhost:3000/api/auth/callback/github`
   - Copy Client ID and Client Secret

2. **Configure environment variables:**
   ```bash
   # Generate auth secret
   AUTH_SECRET=$(openssl rand -base64 32)
   
   # Add to .env
   GITHUB_CLIENT_ID=your_client_id
   GITHUB_CLIENT_SECRET=your_client_secret
   SUPERUSER_EMAILS=your.email@example.com
   ```

3. **Restart dev server:**
   ```bash
   npm run dev
   ```

4. **Sign in:**
   - Visit http://localhost:3000
   - Click "Sign In" and authenticate with GitHub
   - Your email (if in SUPERUSER_EMAILS) grants full access

**Authentication features:**
- Public read access (no auth required)
- OAuth-based write access (GitHub)
- Team-scoped permissions
- Superuser role for full access

## Project Structure

```
polaris/
├── app/                    # Nuxt application
│   ├── pages/             # Vue pages
│   └── app.vue            # Root component
├── server/                # Server-side code (3-layer architecture)
│   ├── api/               # API endpoints (HTTP layer)
│   ├── services/          # Business logic layer
│   ├── repositories/      # Data access layer
│   └── database/          # Table definitions and migrations
├── schema/                # Database management (standalone)
│   ├── scripts/          # Migration, seeding and data copy scripts
│   └── fixtures/         # Test data
├── test/                  # Test files (Gherkin-style BDD)
│   ├── api/              # API endpoint tests
│   ├── schema/           # Database migration tests
│   ├── app/              # Frontend/application tests
│   └── helpers/          # Test utilities
├── docs/                  # Documentation
│   └── architecture/     # Architecture decision records
└── .devcontainer/         # Dev container configuration
```

## Development Workflow

### 1. Create a Branch

```bash
git checkout -b feature/your-feature-name
```

### 2. Make Changes

**Frontend/API changes**: Edit files in `app/` or `server/`

**Database changes**: Edit `server/database/schema/`, then generate a migration
```bash
npm run db:generate -- --name your_migration_name
```

**Tests**: Add tests in `tests/features/`

### 3. Test Your Changes

Available test scripts are defined in `package.json`. Run `npm run` to list available scripts and execute the desired script by name. For example:

```bash
# List scripts
npm run

# Run the test script shown in package.json, e.g.:
# npm run <script-name>
```

### 4. Commit Changes

Use clear, descriptive commit messages:

```bash
git commit -m "Add: description of your changes"
```

**Commit prefixes:**
- `Add:` - New feature or content
- `Fix:` - Bug fix or correction
- `Update:` - Changes to existing content
- `Refactor:` - Code restructuring
- `Docs:` - Documentation changes
- `Test:` - Test-related changes

### 5. Submit Pull Request

**Important:** This repository requires all changes to go through Pull Requests. Direct pushes to `main` are blocked.

```bash
# Push to your fork
git push origin feature/your-feature-name

# Open PR on GitHub with:
# - Clear, descriptive title
# - Description of changes
# - Reference to related issues
# - Screenshots for visual changes
```

## Testing

Polaris uses a **three-layer testing strategy** that mirrors the service layer architecture:

```
API Layer Tests → Service Layer Tests → Repository Layer Tests
   (Mock Service)    (Mock Repository)    (Use Test Database)
```

### Quick Reference

| Layer      | Location                    | Mocks      | Database | Speed      | Focus           |
|------------|-----------------------------|-----------|---------|-----------|--------------------|
| API        | `test/server/api/`          | Service   | No       | ~10ms     | HTTP contracts     |
| Service    | `test/server/services/`     | Repository| No       | ~10ms     | Business logic     |
| Repository | `test/server/repositories/` | None      | Yes       | ~50-100ms | Data queries       |

### Complete Testing Documentation

**For comprehensive testing information, see:**

- **[Testing Documentation](test/README.md)** ⭐ - Start here
  - Complete testing guide
  - Three-layer strategy explained
  - Quick start and examples
  
- **[Backend Testing Guide](test/server/README.md)** - Detailed guide
  - Layer-by-layer examples
  - Best practices
  - Common patterns
  
- **[API Tests](test/server/api/README.md)** - API layer guide
- **[Service Tests](test/server/services/README.md)** - Service layer guide
- **[Repository Tests](test/server/repositories/README.md)** - Repository layer guide

### Test Structure

Each backend test layer follows a specific pattern:

```
test/server/
├── api/              # API endpoint tests (mock service)
│   ├── README.md     # API testing guide
│   └── *.spec.ts     # Test files
├── services/         # Service layer tests (mock repository)
│   ├── README.md     # Service testing guide
│   └── *.spec.ts     # Test files
└── repositories/     # Repository layer tests (use database)
    ├── README.md     # Repository testing guide
    └── *.spec.ts     # Test files
```

### Running Tests

Available test scripts are defined in `package.json`. Run `npm run` to list available scripts and run the desired test script by name.

```bash
# List scripts
npm run

# Run the script from package.json, e.g.:
# npm run <script-name>
```

### Writing Tests

When adding new tests, follow the three-layer pattern:

**1. API Layer Tests** - Mock service, test HTTP contracts
```typescript
import { vi } from 'vitest'
import { ComponentService } from '../../../server/services/component.service'

vi.mock('../../../server/services/component.service')
// Test API response structure
```

**2. Service Layer Tests** - Mock repository, test business logic
```typescript
import { vi } from 'vitest'
import { ComponentRepository } from '../../../server/repositories/component.repository'

vi.mock('../../../server/repositories/component.repository')
// Test business rules and data transformation
```

**3. Repository Layer Tests** - Use test database, test queries
```typescript
import { getPgTestContext, truncateAll } from '../../fixtures/pg-test-helper'
import { factories } from '../../fixtures/pg-factories'
// Runs against its own database, emptied before each test
```

**For complete examples and patterns, see:**
- [API Testing Guide](test/server/api/README.md)
- [Service Testing Guide](test/server/services/README.md)
- [Repository Testing Guide](test/server/repositories/README.md)

### Test Data Isolation

Repository specs use a separate database, so test data needs no prefixes. See the [Test Data Isolation](test/README.md#test-data-isolation) section for details.

## Database Management

### Schema Overview

- `server/database/schema/` defines the tables. It is the source of truth.
- `server/database/migrations/` holds the generated SQL migrations.
- `schema/scripts/` holds the migration, seeding and data copy scripts, and `schema/fixtures/` their data.

### Migrations

1. Change the tables in `server/database/schema/`.
2. Run `npm run db:generate -- --name describe_the_change` and review the generated SQL.
3. Run `npm run db:migrate` to apply it to `DATABASE_URL`.

Commit the schema change and its migration together. CI fails if they don't match.
There are no down migrations: undo a change with a new migration.

`schema/migrations/` holds the migrations of the former Neo4j database. Don't add to them
([ADR-0009](docs/architecture/decisions/0009-migrate-to-postgresql.md)).

### Database Seeding

Load realistic test data for development:

```bash
# Seed database (idempotent - safe to run multiple times)
npm run seed

# Clear all data and reseed (reset to known state)
npm run seed:clear
```

### Creating Technical Users

Technical users for CI/CD pipelines, testing, or maintenance are managed via the UI or API by superusers.

**Via the UI:**

1. Sign in as a superuser
2. Navigate to `/users`
3. Click "+ Create Technical User"
4. On the user detail page, click "Generate API Token"

**Via the API:**

```bash
# Create a technical user
curl -X POST /api/admin/users \
  -H "Authorization: Bearer <superuser-token>" \
  -d '{"email": "ci@example.com", "name": "CI Bot", "role": "user"}'

# Generate an API token
curl -X POST /api/admin/users/<userId>/tokens \
  -H "Authorization: Bearer <superuser-token>" \
  -d '{"name": "CI Token"}'
```

**Technical users:**

- Use the `technical` provider (not OAuth)
- Require API tokens for authentication
- Can be assigned to teams via the admin UI or API
- Support both regular user and superuser roles

The token will be displayed once and should be stored securely. Use it with the `Authorization: Bearer <token>` header for API requests.

**What Gets Seeded:**

- `npm run seed` adds the teams in `schema/fixtures/tech-catalog.json`.
- `npm run seed:github` also imports the repositories in `schema/fixtures/github-repos.json`, and creates technologies from the components it finds.

The seeding system is idempotent - you can run it multiple times without creating duplicates.

## API Development

### Database Connection

The application connects to `DATABASE_URL` through `useDb()` in `server/utils/db.ts`. Only repositories use it.

### Available Scripts

```bash
# Development
npm run dev              # Start dev server
npm run build            # Build for production
npm run preview          # Preview production build

# Database
npm run db:generate      # Generate a migration from the table definitions
npm run db:migrate       # Apply migrations
npm run seed             # Seed database with test data
npm run seed:clear       # Clear and reseed database

# Testing
# See `package.json` for test-related script names (run `npm run` to list available scripts)

# Code Quality
npm run lint             # Run ESLint
npm run lint:fix         # Fix ESLint issues
npm run typecheck        # Type-check app + server (nuxt typecheck / vue-tsc)
npm run mdlint           # Lint markdown files

# Git hooks: lefthook (lefthook.yml) installs a pre-commit hook on `npm ci` that
# lints staged files. Skip it once with `git commit --no-verify`.
```

### Querying the Database

Handlers call a service, and services call a repository. Only repositories build queries:

```typescript
// server/repositories/example.repository.ts
export class ExampleRepository extends BaseRepository {
  async findNames(): Promise<string[]> {
    const rows = await this.db.select({ name: teams.name }).from(teams).orderBy(teams.name)
    return rows.map(row => row.name)
  }
}
```

Drizzle passes values as parameters, also inside the `sql` template. Never build SQL from strings.

## Code Style

### Vue/TypeScript

- Use TypeScript for type safety
- Use Composition API (`<script setup>`) for Vue components
- Follow existing code patterns
- Keep components focused and single-purpose

### API Endpoints

- Use proper error handling with try-catch
- Return consistent response formats
- Reach the database through a service and its repository
- Document expected inputs/outputs
- Use parameterized queries

## CI/CD Pipeline

### Automated Checks

Every pull request runs:

1. **Lint** - ESLint and Markdown linting
2. **Test** - All tests with coverage reporting
3. **Build** - Production build verification

### Databases in CI

Repository, integration and end-to-end tests run against PostgreSQL 17. Neo4j also starts for the layers that still have specs of the former database.

### Coverage Reports

Pull requests automatically receive:
- Coverage report as PR comment
- Coverage in GitHub Actions step summary
- Coverage status indicators (informational — no thresholds are currently enforced)
- File-level coverage details

## Development Environment

### Dev Container Features

The dev container automatically provides:
- Node.js 24
- Docker CLI wired to the host daemon
- PostgreSQL 17 (auto-starts)
- Neo4j 5.26 (auto-starts), only to copy old data from
- Environment variables (`.env` auto-created)
- Dependencies (`npm ci`, auto-installed) and Playwright Chromium
- Claude Code CLI plus the MCP servers in `.mcp.json`
- VS Code extensions:
  - Claude Code
  - Vue (Official)
  - ESLint
  - Error Lens

### Database Access

`postgres://polaris:devpassword@localhost:5432/polaris`

```bash
docker compose -f .devcontainer/docker-compose.yml exec postgres psql -U polaris
```

### Manual Service Management

```bash
docker compose -f .devcontainer/docker-compose.yml up -d postgres      # start
docker compose -f .devcontainer/docker-compose.yml restart postgres    # restart
docker compose -f .devcontainer/docker-compose.yml logs postgres       # logs
```

## Troubleshooting

### Database Not Starting

If the dev container predates the `postgres` service, rebuild it. Otherwise check the logs, as above.
"Relation does not exist" means that the tables are missing: run `npm run db:migrate`.

### Tests Failing

**Repository tests skipped:** no PostgreSQL server is running on `localhost:5432`.

**Coverage notes:**
- If coverage is low for a component, consider adding targeted unit or integration tests to improve confidence.
- Coverage is collected and reported for information only; no thresholds are currently enforced. If you want to experiment with enforcing thresholds locally or in a feature branch, you can adjust `vitest.config.ts`, but this is not required for PRs.

**API tests skipping:**
- Expected behavior when Nuxt dev server isn't running
- Start dev server: `npm run dev`

### Build Errors

**Missing dependencies:**
```bash
npm install
```

**Stale build artifacts:**
```bash
rm -rf .nuxt .output node_modules
npm install
npm run build
```

## Documentation

When contributing, update relevant documentation:

**Project Documentation:**
- `README.md` - Project overview and quick start
- `CONTRIBUTING.md` - This file (contribution guidelines)

**Architecture Documentation:**
- `content/architecture/graph-model.md` - Complete graph model and concepts
- `docs/sbom-schema-design.md` - SBOM schema design and standards
- `docs/sbom-schema-migration-summary.md` - SBOM migration details

**Development Documentation:**
- `.devcontainer/README.md` - Dev container setup

**Code Comments:**
- Add comments only for complex logic
- Document "why" not "what"
- Keep comments up-to-date with code changes

## Pull Request Checklist

- Before submitting your PR, ensure:
- [ ] Code follows project conventions
- [ ] All tests pass (run the repository's test script listed in `package.json`)
- [ ] Coverage reviewed (coverage is reported for information; no thresholds are enforced)
- [ ] Linting passes (`npm run lint`)
- [ ] Build succeeds (`npm run build`)
- [ ] Migrations tested (if applicable)
- [ ] Documentation updated (if needed)
- [ ] Commit messages are clear
- [ ] No console errors or warnings

## Authentication & Authorization

Polaris uses OAuth-based authentication with team-scoped authorization.

### Access Model

**Public Read Access:**
- All data is publicly viewable without authentication
- No login required for browsing technologies, teams, systems

**Authenticated Write Access:**
- Users authenticate via GitHub OAuth
- Write access requires team membership
- Users can only modify resources owned by their teams

**Superuser Access:**
- Designated users (via SUPERUSER_EMAILS) have full access
- Can manage user permissions and team assignments

### User Roles

**Anonymous (Unauthenticated):**
- Read all data
- No write access

**Authenticated User (No Team):**
- Read all data
- No write access until assigned to a team

**Authorized User (Team Member):**
- Read all data
- Write access to resources owned by their team(s)
- Cannot modify other teams' resources

**Superuser:**
- Full read/write access
- Can manage users and team assignments
- Can grant team management permissions

### Configuration

**Environment Variables:**
```bash
# Required for authentication
AUTH_SECRET=<generate with: openssl rand -base64 32>
GITHUB_CLIENT_ID=<from GitHub OAuth app>
GITHUB_CLIENT_SECRET=<from GitHub OAuth app>

# Superuser configuration
SUPERUSER_EMAILS=admin@company.com,lead@company.com

# Optional - only needed behind a proxy or on a non-localhost URL
AUTH_ORIGIN=https://your-domain.com/api/auth
```

### GitHub OAuth Setup

1. Go to [GitHub Developer Settings](https://github.com/settings/developers)
2. Create new OAuth App
3. Set Authorization callback URL:
   - Local: `http://localhost:3000/api/auth/callback/github`
4. Copy Client ID and Client Secret to `.env`

### Protected API Endpoints

Use server-side utilities to protect endpoints:

```typescript
// Require authentication
const user = await requireAuth(event)

// Require authorization (auth + team membership)
const user = await requireAuthorization(event)

// Require superuser access
const user = await requireSuperuser(event)

// Require access to specific team
const user = await requireTeamAccess(event, 'Frontend Platform')

// Validate team ownership of resource
await validateTeamOwnership(event, 'System', 'Customer Portal')
```

**Example protected endpoint:**
```typescript
// server/api/systems/[name]/update.post.ts
export default defineEventHandler(async (event) => {
  const systemName = getRouterParam(event, 'name')
  
  // Require authorization
  await requireAuthorization(event)
  
  // Validate team ownership
  await validateTeamOwnership(event, 'System', systemName)
  
  // Proceed with update...
})
```

### Client-Side Usage

**Check authentication status:**
```vue
<script setup>
const { status, data: session } = useAuth()
</script>

<template>
  <div v-if="status === 'authenticated'">
    <p>Welcome, {{ session.user.name }}!</p>
    <p>Teams: {{ session.user.teams.map(t => t.name).join(', ') }}</p>
  </div>
</template>
```

**Sign in/out:**
```vue
<script setup>
const { signIn, signOut } = useAuth()
</script>

<template>
  <button @click="signIn('github')">Sign In with GitHub</button>
  <button @click="signOut()">Sign Out</button>
</template>
```

### User Management (Superuser Only)

**List all users:**
```bash
GET /api/admin/users
```

**Assign user to teams:**
```bash
POST /api/admin/users/{userId}/teams
Content-Type: application/json

{
  "teams": ["Frontend Platform", "Backend Platform"],
  "canManage": ["Frontend Platform"]
}
```

### Troubleshooting

**"Team membership required" error:**
- User is authenticated but not assigned to any team
- Superuser must assign user to a team via `/api/admin/users/{userId}/teams`

**"Access denied" error:**
- User trying to modify resource owned by another team
- Verify resource ownership or assign user to correct team

**User not showing as superuser:**
- Check email is in SUPERUSER_EMAILS (case-insensitive)
- Restart server after changing .env
- User must sign out and sign in again

## Data Model

The project implements a Technology Catalog with SBOM support.

### Core Entities

**Technology** - Governed software entities requiring approval
- Strategic architectural decisions
- Subject to policies and TIME framework
- Requires at least one linked Component (SBOM-observed evidence of real usage)
- Examples: React, Vue, TypeScript

**Version** - Specific versions with approval status
- Version numbers and release dates
- End-of-life tracking
- Security vulnerability scores (CVSS)

**Team** - Engineering teams with governance responsibilities
- Stewardship (technical governance)
- Ownership (operational responsibility)
- Approval (usage decisions)

**Policy** - Governance rules and compliance checks
- Severity levels (info, warning, error, critical)
- Effective date ranges
- Scoped enforcement (organization, domain, team)

**System** - Deployable applications and services
- Business domain and criticality
- Source code location
- Owned by teams

**Component** - Software artifacts discovered via SBOM scanning
- Concrete dependencies (npm packages, Maven artifacts)
- Package URLs (purl) for universal identification
- Multiple hashes, licenses, vulnerabilities
- May or may not map to a governed Technology — the relationship is asymmetric: a Component never requires a Technology, but a Technology always requires at least one Component

**Repository** - Source code repositories
- Links to multiple systems (monorepo support)
- SBOM ingestion updates all systems in repository

**User** - Authenticated users
- OAuth provider integration (GitHub)
- Team memberships
- Role-based access (user, superuser)

### SBOM-Related Entities

**Hash** - Cryptographic hashes for integrity verification
- Multiple algorithms per component (SHA-256, SHA-512)

**License** - Software licenses with SPDX identifiers
- License compliance tracking
- Multiple licenses per component (dual-licensed)

**External Reference** - External resources
- Source code, documentation, issue trackers
- Quick navigation to component information

**Vulnerability** - Known security vulnerabilities
- CVE, GHSA, OSV identifiers
- Severity ratings and CVSS scores
- Analysis state tracking

### Key Relationships

**Governance:**
- `(Team)-[:STEWARDED_BY]->(Technology)` - Technical governance
- `(Team)-[:OWNS]->(System)` - Operational ownership
- `(Team)-[:APPROVES]->(Technology|Version)` - Usage approval with TIME category
- `(Team)-[:USES]->(Technology)` - Actual usage (auto-inferred)
- `(Policy)-[:APPLIES_TO]->(Technology)` - Policy enforcement

**Structure:**
- `(Technology)-[:HAS_VERSION]->(Version)` - Version tracking
- `(Component)-[:IS_VERSION_OF]->(Technology)` - Component to Technology mapping
- `(System)-[:USES]->(Component)` - System dependencies
- `(System)-[:HAS_SOURCE_IN]->(Repository)` - Source code location

**SBOM:**
- `(Component)-[:HAS_HASH]->(Hash)` - Integrity verification
- `(Component)-[:HAS_LICENSE]->(License)` - License tracking
- `(Component)-[:HAS_EXTERNAL_REF]->(ExternalReference)` - External resources
- `(Component)-[:HAS_VULNERABILITY]->(Vulnerability)` - Security tracking

**Authorization:**
- `(User)-[:MEMBER_OF]->(Team)` - Team membership
- `(User)-[:CAN_MANAGE]->(Team)` - Team management permission

### Documentation

- `app/pages/docs/architecture/graph-model.vue` - Complete graph model documentation (in-app page, `/docs/architecture/graph-model`)
- `docs/architecture/decisions/0004-technology-requires-component.md` - Why Technology requires a Component
- `docs/architecture/decisions/0007-remove-platform-concept.md` - Why the (now-removed) Platform exception was dropped
- `docs/sbom-schema-design.md` - SBOM schema design
- `schema/fixtures/example-queries.cypher` - Query examples

## Architecture Principles

1. **Separation of Concerns** - Schema management is independent from application code
2. **Standalone Migrations** - Database schema managed via CLI tools
3. **Connection Available** - Neo4j accessible in Nuxt via `nuxt-neo4j` module
4. **Backend Service** - Neo4j runs as a backend service (Bolt protocol only)
5. **Idempotent Operations** - Migrations and seeding can run multiple times safely

## Architecture Decision Records (ADRs)

We use Architecture Decision Records (ADRs) to document significant architectural decisions.

### When to Create an ADR

Create an ADR when making decisions about:
- Database schema changes
- Technology choices (frameworks, libraries, tools)
- Architectural patterns (service layer, repository pattern, etc.)
- API design decisions
- Security or compliance approaches
- Performance optimization strategies

### How to Create an ADR

1. **Copy the template**:
   ```bash
   cp docs/architecture/decisions/0000-template.md \
      docs/architecture/decisions/NNNN-your-decision.md
   ```

2. **Use the next sequential number** (check existing ADRs)

3. **Fill in all sections**:
   - **Status**: Start with "Proposed"
   - **Context**: Explain the problem and constraints
   - **Decision**: Describe the solution and why
   - **Consequences**: List positive, negative, and neutral impacts

4. **Submit with your PR**: Include the ADR in the same PR as the implementation

5. **Update the index**: Add your ADR to the list in `docs/architecture/decisions/README.md`

### ADR Lifecycle

- **Proposed**: Under discussion (use in PR for review)
- **Accepted**: Approved and implemented
- **Deprecated**: No longer recommended but still in use
- **Superseded**: Replaced by a newer ADR (link to it)

### Example ADRs

See `docs/architecture/decisions/` for examples:
- ADR-0001: Use Neo4j for Graph Database
- ADR-0002: Implement Service Layer Pattern

### Benefits

- **Knowledge Sharing**: New team members understand why decisions were made
- **Historical Context**: Preserve reasoning for future reference
- **Prevent Rehashing**: Avoid revisiting settled discussions
- **Transparency**: Make decision-making process visible

## Getting Help

If you have questions:
- Open an issue with the "question" label
- Check existing issues and discussions
- Review documentation in `docs/`
- Check the README.md for setup issues

## Code of Conduct

This project adheres to a [Code of Conduct](CODE_OF_CONDUCT.md). By participating, you are expected to uphold this code.

## License

By contributing, you agree that your contributions will be licensed under the MIT License.

---

Thank you for contributing to Polaris! 🚀
