# Dev Container Setup

This project uses a dev container with a local PostgreSQL instance for development.

## Automatic Setup

PostgreSQL is a service in the same compose project as the dev container, so opening
the container starts it — `postCreateCommand` does not.

`postCreateCommand` (`scripts/post-create.sh`) then:
1. Marks `/workspaces/polaris` as a git `safe.directory`
2. Creates `.env` from `.env.example` if it doesn't exist
3. Runs `npm ci` in the repo root and in `.claude/mcp` (local-model MCP server)
4. Installs Playwright Chromium with its system dependencies
5. Installs `uv`, then `code-review-graph` + `sentence-transformers` (CPU-only torch) as an isolated uv tool
6. Builds (first run) or incrementally updates the code knowledge graph

The Claude Code CLI comes from the `claude-code` devcontainer feature. MCP servers
are registered in the project's `.mcp.json`, not by the script.

PostgreSQL is then running, but empty. Create the tables with `npm run db:migrate`, and add
sample teams with `npm run seed`.

## Services

### PostgreSQL Database

The application's database. It connects with `DATABASE_URL` from `.env`.

- **Version**: 17
- **Port**: 5432, published on localhost only
- **Default Credentials**: `polaris` / `devpassword`
- **Databases**: `polaris`, and `polaris_test`, which the tests create on first use
- **Data**: the `postgres-data` Docker volume

If your dev container predates this service, rebuild it to start Postgres. An old `polaris-neo4j` container and
`.data/neo4j` are no longer used, and you can delete them.

## Compose file

`docker-compose.yml` defines all services and is used by `devcontainer.json`. The `app` service uses
`network_mode: host`, so it reaches Postgres on `localhost:5432`.

## Rebuilding the Container

If you need to rebuild the dev container:
1. Open Command Palette (Ctrl+Shift+P / Cmd+Shift+P)
2. Select "Dev Containers: Rebuild Container"

### Host Browser Access (Linux)

When using this devcontainer on Linux with `network_mode: host`:
- Prefer `http://127.0.0.1:3000` for the Nuxt dev server from the host browser.
- VS Code may also forward port `3000` for host browser access, depending on your environment.

If `http://localhost:3000` hangs while `http://127.0.0.1:3000` works, the host machine is likely resolving `localhost` to IPv6 loopback (`::1`) while the reachable forwarded endpoint is bound on IPv4 (`127.0.0.1`). In that case, use `http://127.0.0.1:3000`.

## Managing PostgreSQL

```bash
docker compose -f .devcontainer/docker-compose.yml up -d postgres     # start
docker compose -f .devcontainer/docker-compose.yml restart postgres   # restart
docker compose -f .devcontainer/docker-compose.yml ps                 # status
docker logs --tail 100 polaris-postgres                               # logs
```

### Reset database

This deletes all local data. Stop the dev server first:

```bash
docker compose -f .devcontainer/docker-compose.yml exec postgres psql -U polaris -d postgres \
  -c 'drop database polaris with (force)' -c 'create database polaris'
npm run db:migrate
npm run seed
```
