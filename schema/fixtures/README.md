# Database Fixtures and Seeding

This directory contains fixture data for seeding the database.

## Overview

The seeding system has two complementary parts:

1. **Fixture seeding** (`npm run seed`) - Seeds the teams
2. **GitHub seeding** (`npm run seed:github`) - Seeds real-world data: systems, repositories, and components from actual GitHub repos

## Files

- `tech-catalog.json` - Teams, and the technologies to create from imported components
- `github-repos.json` - Configuration for GitHub repository SBOM seeding
- `../scripts/seed.ts` - Fixture seeding script
- `../scripts/seed-github.ts` - GitHub SBOM seeding script

## Usage

### Full Database Seeding (Recommended)

The `seed:github` command performs a complete seeding:
1. Seeds the teams
2. Clones GitHub repositories and generates SBOMs
3. Creates systems, repositories, and components

```bash
# First time setup: create a technical user and API token via the UI (/users)
# or via the API (POST /api/admin/users, POST /api/admin/users/<id>/tokens)
# Add the token to .env as SEED_API_TOKEN

# Full seed
npm run seed:github

# Full seed with database clear first
npm run seed:github -- --clear
```

### Governance Data Only

If you only need governance data without GitHub repositories:

```bash
npm run seed
```

### Reset Database

Clear all data and reseed:

```bash
npm run seed:github -- --clear
```

## Fixture Data Structure

- `teams`: added by `npm run seed`
- `component_technologies`: technologies that `npm run seed:github` creates, each from an imported component, with `ownerTeam` as its steward
- `github_systems`: which team owns each imported system

## What GitHub Seeding Adds

Running `npm run seed:github` adds:

- Systems and their repositories (from the configuration)
- Components, their licenses, and which system uses them (from the generated SBOMs)
- Technologies, from the components that match `component_technologies`

### GitHub API Integration

The seeding script automatically fetches metadata from the GitHub API for each repository:

- **Default branch** - Uses the actual default branch (main, master, etc.)
- **Description** - Gets the repository description
- **Visibility** - Detects if the repository is public or private

This means the `branch` and `description` values in `github-repos.json` are fallbacks that will be overridden by live GitHub data when available.

## Recommended Workflow

```bash
# 1. Run migrations (automatic on environment start)
npm run db:migrate

# 2. Full seed (teams + GitHub repos)
npm run seed:github
```

## Customizing Fixture Data

### Adding a New Team

```json
{
  "teams": [
    {
      "name": "Mobile Platform",
      "email": "mobile-platform@company.com",
      "responsibilityArea": "mobile"
    }
  ]
}
```

### Adding a New Technology

Add it to `component_technologies`. It is only created if an imported repository uses the component:

```json
{
  "component_technologies": [
    {
      "componentName": "react",
      "packageManager": "npm",
      "technology": { "name": "React", "type": "framework", "domain": "framework", "vendor": "Meta" },
      "ownerTeam": "Frontend Platform"
    }
  ]
}
```

## Idempotency

Both seed scripts can run several times. Existing teams are updated, and existing technologies are left as they are.

## Troubleshooting

### Seed script fails with connection error

Ensure PostgreSQL is running:

```bash
docker compose -f .devcontainer/docker-compose.yml ps postgres
```

### GitHub seeding fails with API error

1. Ensure the Nuxt dev server is running: `npm run dev`
2. Verify `SEED_API_TOKEN` is set in `.env`
3. Check the token hasn't expired

### Missing relationships

Ensure referenced entities exist. For example, an approval requires both the team and technology to exist in the fixture data.
