# syntax=docker/dockerfile:1
# Single GitAudience image (stack.md): entry points migrate, api and worker.

FROM node:26-slim AS build
RUN npm install --global pnpm@12.26.0
WORKDIR /repo
# Manifests first: the install layer is rebuilt only when a dependency changes.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/api/package.json apps/api/
COPY apps/console/package.json apps/console/
COPY packages/db/package.json packages/db/
COPY packages/fixtures/package.json packages/fixtures/
COPY packages/shared/package.json packages/shared/
RUN pnpm install --frozen-lockfile
COPY . .
RUN NODE_OPTIONS="--max-old-space-size=4096" pnpm exec turbo run build
# Only coverage builds need inline maps to resolve Chromium's offsets back to TypeScript.
ARG E2E_CONSOLE_SOURCEMAPS=0
RUN if [ "$E2E_CONSOLE_SOURCEMAPS" = 1 ]; then pnpm --filter @gitaudience/console exec vite build --sourcemap inline; fi
RUN pnpm --filter @gitaudience/api deploy --prod --legacy /out

# Fake GitHub for `make dev` and the e2e stack (never in production).
FROM build AS fake-github
ENV HOST=0.0.0.0 PORT=4010
EXPOSE 4010
CMD ["pnpm", "exec", "tsx", "test/fake-github/main.ts"]

# Fake check.gitaudience.com for `make dev` and the e2e stack (never in production).
FROM build AS fake-check
ENV HOST=0.0.0.0 PORT=4020
EXPOSE 4020 443
CMD ["pnpm", "exec", "tsx", "--conditions=gitaudience-source", "test/fake-check/main.ts"]

FROM node:26-slim AS runtime
ARG GIT_COMMIT=""
# Labels belong on the runtime image that ships: registry scanners read the final manifest.
LABEL org.opencontainers.image.title="GitAudience" \
      org.opencontainers.image.description="Self-hosted GitHub stargazer audience intelligence platform" \
      org.opencontainers.image.url="https://www.gitaudience.com" \
      org.opencontainers.image.source="https://github.com/Notifuse/gitaudience" \
      org.opencontainers.image.licenses="LicenseRef-GitAudience-ELv2-Hosting-1.0" \
      org.opencontainers.image.revision="${GIT_COMMIT}"
ENV NODE_ENV=production
# Patch base OS packages at build time so the shipped image does not carry CVEs already
# fixed upstream in Debian while waiting for the next node:26-slim rebuild.
RUN apt-get update \
  && apt-get upgrade -y --no-install-recommends \
  && rm -rf /var/lib/apt/lists/*
WORKDIR /app
# Ship the licence text in /licenses where registry scanners look for it.
COPY LICENSE /licenses/LICENSE
COPY LICENSE /app/LICENSE
COPY --from=build /out /app
COPY --from=build /repo/apps/console/dist /app/console
# `docker compose exec api gitaudience login-link <email>` (fiche 10): the command on the PATH.
RUN printf '#!/bin/sh\nexec node /app/dist/cli.js "$@"\n' > /usr/local/bin/gitaudience \
  && chmod 755 /usr/local/bin/gitaudience
USER node
EXPOSE 3000
ENTRYPOINT ["node", "/app/dist/cli.js"]
CMD ["api"]
