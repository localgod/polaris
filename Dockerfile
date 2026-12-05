FROM node:24-alpine AS builder

WORKDIR /app

# Copy package files first for layer caching
COPY package.json package-lock.json .npmrc ./

RUN npm ci

COPY . .

# Build args supply Neo4j connection so nuxt-neo4j module doesn't throw at build time.
# These values are overridden at runtime via the container's env_file.
ARG NEO4J_URI=bolt://neo4j:7687
ARG NEO4J_USERNAME=neo4j
ARG NEO4J_PASSWORD=placeholder
ARG APP_VERSION=dev

ENV APP_VERSION=$APP_VERSION

RUN npm run build

# ---

# cdxgen runs as a subprocess (not imported), so Nitro does not externalise it or its
# transitive dependencies. Install only cdxgen — everything else the server needs is
# already bundled into .output — at the version pinned in the root lockfile.
# Optional deps (plugin binaries, atom) are for container/OS and reachability scans,
# which the GitHub import does not use.
FROM node:24-alpine AS runtime-deps

WORKDIR /deps

COPY package-lock.json /tmp/package-lock.json

RUN CDXGEN_VERSION=$(node -p "require('/tmp/package-lock.json').packages['node_modules/@cyclonedx/cdxgen'].version") \
  && echo '{"private":true}' > package.json \
  && npm install --omit=dev --omit=optional --ignore-scripts --no-audit --no-fund "@cyclonedx/cdxgen@${CDXGEN_VERSION}" \
  && npm cache clean --force

# ---

# The migration scripts only need tsx and neo4j-driver, again at the lockfile's versions.
FROM node:24-alpine AS migrator-deps

WORKDIR /deps

COPY package-lock.json /tmp/package-lock.json

RUN LOCK=/tmp/package-lock.json \
  && TSX_VERSION=$(node -p "require('$LOCK').packages['node_modules/tsx'].version") \
  && NEO4J_VERSION=$(node -p "require('$LOCK').packages['node_modules/neo4j-driver'].version") \
  && echo '{"private":true}' > package.json \
  && npm install --omit=dev --ignore-scripts --no-audit --no-fund "tsx@${TSX_VERSION}" "neo4j-driver@${NEO4J_VERSION}" \
  && npm cache clean --force

# ---

FROM node:24-alpine AS runner

# git clones repositories for import; cdxgen invokes `mvn dependency:tree` to resolve
# Maven dependency graphs. Alpine's maven package depends on java-jdk, so a JRE alone
# would not save anything — pin the JDK so apk does not pick a provider for us.
RUN apk add --no-cache git openjdk21-jdk maven

WORKDIR /app

COPY package.json ./
COPY --from=runtime-deps /deps/node_modules ./node_modules

COPY --from=builder /app/.output ./output
# Cypher queries and JSON schemas are read at runtime via fs using process.cwd().
# process.cwd() is /app (WORKDIR), so copy files to match the expected paths.
COPY --from=builder /app/server/database/queries ./server/database/queries
COPY --from=builder /app/server/schemas ./server/schemas

ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=3000
ENV APP_VERSION=dev

EXPOSE 3000

CMD ["node", "output/server/index.mjs"]

# ---

FROM node:24-alpine AS migrator

WORKDIR /app

# package.json is kept for its migrate:* / seed scripts (npm run migrate:up)
COPY package.json .npmrc ./
COPY --from=migrator-deps /deps/node_modules ./node_modules

COPY --from=builder /app/schema ./schema

ENV NODE_ENV=production
