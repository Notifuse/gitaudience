# GitAudience: every command goes through make; the CI calls the same targets (local and CI).
SHELL := /bin/bash
.DEFAULT_GOAL := help

-include .env
export

PNPM := pnpm
VITEST := $(PNPM) exec vitest run
# Vitest and bundled browser code assign different branch and function IDs to the same source.
# Keep the full local reports and upload only executable line records for a comparable metric.
LCOV_LINES := awk '!/^(FN|BR)/'
DEV_COMPOSE_PROJECT ?= gitaudience_dev_v17
DEV_POSTGRES_PORT ?= 56432
DEV_SMTP_PORT ?= 56025
DEV_MAILPIT_UI_PORT ?= 56080
DEV_FAKE_GITHUB_PORT ?= 56010
DEV_FAKE_CHECK_PORT ?= 56020
DEV_API_PORT ?= 56300
DEV_CONSOLE_PORT ?= 56173
FAKE_CHECK_URL ?= http://127.0.0.1:$(DEV_FAKE_CHECK_PORT)
VITE_DEV_CHECK_URL ?= http://localhost:$(DEV_FAKE_CHECK_PORT)
DEV_COMPOSE := docker compose -p $(DEV_COMPOSE_PROJECT) -f deploy/dev/compose.yaml --env-file .env
UP_COMPOSE := docker compose -f deploy/compose.yaml --env-file .env.up
DEMO_COMPOSE := docker compose -f deploy/demo/compose.yaml --env-file deploy/demo/.env
# The dev .env is exported to every recipe, and docker compose prefers the shell
# environment to --env-file: make up, make down and make demo load their own
# env file over it first, so that the stack never runs with the dev values
# (same fix as test/e2e).
UP_ENV := set -a && . ./.env.up && set +a &&
DEMO_ENV := set -a && . ./deploy/demo/.env && set +a &&
LOCAL_IMAGE := gitaudience:local

.PHONY: help setup build playwright-install dev dev-api dev-worker dev-console up down \
	test-unit test-int coverage-unit coverage-int coverage-e2e test-arch test-e2e perf lint typecheck check-licenses \
	db-generate db-migrate db-reset seed seed-github login-link demo check-fast check check-full not-yet

help: ## List the targets
	@grep -E '^[a-z-]+:.*## ' $(firstword $(MAKEFILE_LIST)) | awk -F':.*## ' '{printf "  %-14s %s\n", $$1, $$2}'

setup: ## Install the dependencies (pnpm) and prepare the dev .env
	$(PNPM) install --frozen-lockfile
	@test -f .env || (cp .env.example .env && echo "created .env from .env.example")

build: ## Build the shared packages, API and console
	$(PNPM) run build

playwright-install: ## Install Chromium and its system dependencies for CI
	$(PNPM) exec playwright install --with-deps chromium

dev: ## Postgres + Mailpit + fake GitHub + fake-check in Docker, then api, worker (test/dev/cli.ts) and console in watch mode
	$(DEV_COMPOSE) up -d --build --wait
	$(MAKE) db-migrate
	$(MAKE) -j3 dev-api dev-worker dev-console

# .env is exported to every recipe: each process drops the secret it must not hold.
# api and worker run via `test/dev/cli.ts` (outside apps/api/src, never in the production image)
# so `checkEndpoint` points to the local fake-check without touching `apps/api/src/cli.ts`.
dev-api:
	env -u POSTGRES_PASSWORD PORT="$(DEV_API_PORT)" DATABASE_URL="$(DATABASE_URL)" FAKE_CHECK_URL="$(FAKE_CHECK_URL)" \
		$(PNPM) exec tsx watch --tsconfig tsconfig.base.json --conditions=gitaudience-source test/dev/cli.ts api

dev-worker:
	env -u POSTGRES_PASSWORD DATABASE_URL="$(DATABASE_URL)" FAKE_CHECK_URL="$(FAKE_CHECK_URL)" \
		$(PNPM) exec tsx watch --tsconfig tsconfig.base.json --conditions=gitaudience-source test/dev/cli.ts worker

dev-console:
	DEV_CONSOLE_PORT="$(DEV_CONSOLE_PORT)" GITAUDIENCE_DEV_API_URL="http://localhost:$(DEV_API_PORT)" \
		VITE_DEV_CHECK_URL="$(VITE_DEV_CHECK_URL)" $(PNPM) --filter @gitaudience/console run dev

up: ## Full stack in Docker, as in production (with migrate); settings in .env.up
	@test -f .env.up || (echo "make up: copy .env.up.example to .env.up and set its values" && exit 1)
	docker build -t $(LOCAL_IMAGE) .
	$(UP_ENV) GITAUDIENCE_IMAGE=$(LOCAL_IMAGE) $(UP_COMPOSE) up -d --wait

down: ## Stop the Docker stack of make up (the data volume is kept)
	$(UP_ENV) GITAUDIENCE_IMAGE=$(LOCAL_IMAGE) $(UP_COMPOSE) down

test-unit: ## Unit tests (Vitest)
	$(VITEST) --project unit

test-int: ## Integration tests (Vitest + Testcontainers, Postgres 18)
	$(VITEST) --project int

coverage-unit: ## Unit tests with LCOV coverage
	$(VITEST) --project unit --coverage --coverage.reportsDirectory=coverage/unit
	$(LCOV_LINES) coverage/unit/lcov.info > coverage/unit/lcov-lines.info

coverage-int: ## Integration tests with LCOV coverage
	$(VITEST) --project int --coverage --coverage.reportsDirectory=coverage/integration
	$(LCOV_LINES) coverage/integration/lcov.info > coverage/integration/lcov-lines.info

test-arch: ## Dependency and write-ownership rules (dependency-cruiser)
	$(VITEST) --project arch
	$(PNPM) exec depcruise apps packages test scripts --config .dependency-cruiser.mjs

test-e2e: ## End-to-end on the Docker stack (parallel slots via E2E_JOBS=2, filter via E2E_SUITES="mcp-tools")
	test/e2e/stack-smoke.sh

coverage-e2e: ## End-to-end on the Docker stack with browser LCOV coverage
	@set -e; \
		rm -f coverage/e2e/lcov.info coverage/e2e/lcov-lines.info; \
		export E2E_COVERAGE_DIR=$$(mktemp -d); \
		trap 'rm -rf "$$E2E_COVERAGE_DIR"' EXIT; \
		E2E_IMAGE="$${E2E_IMAGE:-gitaudience:e2e-coverage}" test/e2e/stack-smoke.sh; \
		node test/e2e/browser-coverage.ts; \
		mkdir -p coverage/e2e; \
		mv "$$E2E_COVERAGE_DIR/lcov.info" coverage/e2e/lcov.info
	$(LCOV_LINES) coverage/e2e/lcov.info > coverage/e2e/lcov-lines.info

perf: ## 100,000-people CI set (gitaudience seed --scenario perf, cached by key): plans (blocking) and times (reported, .perf/report.md)
	test/perf/run.sh

lint: ## Biome, and Lingui catalogs up to date
	$(PNPM) exec biome check .
	scripts/i18n-check.sh

typecheck: ## TypeScript strict
	$(PNPM) exec turbo run typecheck
	$(PNPM) exec tsc -p test/tsconfig.json

check-licenses: ## Audit dependency and workspace licenses (no GPL/AGPL, ELv2 with hosting permission, #155)
	@node scripts/check-licenses.mjs

db-migrate: ## gitaudience migrate on the dev database
	env -u POSTGRES_PASSWORD DATABASE_URL="$(DATABASE_URL)" $(PNPM) --filter @gitaudience/api run migrate:dev

db-generate: ## Generate a Drizzle migration (NAME describes the change)
	$(PNPM) --filter @gitaudience/db run generate --name=$(NAME)

db-reset: ## Empty dev database (recreated as after roles.sql), then migrate
	$(DEV_COMPOSE) exec -T postgres psql -v ON_ERROR_STOP=1 -U postgres -d postgres \
		-c "DROP DATABASE IF EXISTS gitaudience WITH (FORCE)" -c "CREATE DATABASE gitaudience OWNER gitaudience"
	$(MAKE) db-migrate

# gitaudience seed (fiche 23): SCENARIO (dev, demo or perf), SEED, STAGE (day1, calibration or full), RESET=1.
SCENARIO ?= dev
SEED ?= 1
STAGE ?= full
RESET ?=
SEED_ARGS = --scenario $(SCENARIO) --seed $(SEED) --stage $(STAGE)
FAKE_GITHUB_WORLD := .fake-github/world.json

seed: ## gitaudience seed: coherent fictitious data (fiche 23; SCENARIO, SEED, RESET=1, STAGE), worker role
	env -u POSTGRES_PASSWORD DATABASE_URL="$(DATABASE_URL)" $(PNPM) --filter @gitaudience/api run seed:dev $(SEED_ARGS) $(if $(filter 1,$(RESET)),--reset,)

seed-github: ## The same world written as the fake GitHub state (--to fake-github), loaded into the fake GitHub of make dev
	@mkdir -p $(dir $(FAKE_GITHUB_WORLD))
	$(PNPM) --filter @gitaudience/api run seed:dev $(SEED_ARGS) --to fake-github --out $(CURDIR)/$(FAKE_GITHUB_WORLD)
	curl -fsS -X PUT -H 'content-type: application/json' --data-binary @$(FAKE_GITHUB_WORLD) \
		http://localhost:$(DEV_FAKE_GITHUB_PORT)/__fake/scenario
	@echo "fake GitHub of make dev loaded with the $(SCENARIO) world (seed $(SEED))"

login-link: ## gitaudience login-link EMAIL=<address>: a login link without SMTP (fiche 10), on the dev database
	@test -n "$(EMAIL)" || (echo "make login-link: set EMAIL=<address>" && exit 2)
	env -u POSTGRES_PASSWORD DATABASE_URL="$(DATABASE_URL)" $(PNPM) --silent --filter @gitaudience/api run login-link:dev "$(EMAIL)"

demo: ## Stack in demo mode (deploy/demo/), as the online demo; settings in deploy/demo/.env
	@test -f deploy/demo/.env || (echo "make demo: copy deploy/demo/.env.example to deploy/demo/.env and set its values" && exit 1)
	docker build -t $(LOCAL_IMAGE) .
	$(DEMO_ENV) GITAUDIENCE_IMAGE=$(LOCAL_IMAGE) $(DEMO_COMPOSE) up -d --wait

check-fast: ## Fast static and architecture checks in parallel (lint, typecheck, check-licenses, test-arch)
	$(MAKE) -j4 lint typecheck check-licenses test-arch

check: ## The work loop (fast checks in parallel, unit tests, integration tests)
	$(MAKE) check-fast
	$(MAKE) test-unit
	$(MAKE) test-int

check-full: check test-e2e ## Before any merge and in CI

not-yet:
	@echo "make $(WHAT): not available yet: $(WHEN)." >&2
	@exit 2
