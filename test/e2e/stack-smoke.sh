#!/usr/bin/env bash
# make test-e2e: the full production Docker stack (+ Mailpit, fake-github, HTTPS
# fake-check with NODE_EXTRA_CA_CERTS), then every Playwright v17 suite, plus the
# standalone DEMO_MODE=true stack (T23.15, T23.22), and finally the T26.15
# pre-merge guard.
#
# Parallelism & filtering (bash 3.2+ compatible):
# - E2E_JOBS (default 2): maximum number of Docker stacks running concurrently
#   (including `demo`), fed from a dynamic heaviest-first work queue. Each slot
#   uses its own compose project (${PROJECT}_s<k>) and auto-selected free port
#   block (+100 steps). Set E2E_JOBS=1 for serial execution.
# - E2E_SUITES (default empty = all): comma- or space-separated subset of suites
#   (e.g. E2E_SUITES="mcp-tools" or E2E_SUITES="people,reports,demo").
# - E2E_SKIP_BUILD (default 0): set to 1 to reuse already-built e2e images.
#
# All compose project names and host ports come from test/e2e/e2e.env and can be
# overridden by the caller via environment variables so e2e never collides with
# any pre-existing stack or process on the host.
set -euo pipefail
cd "$(dirname "$0")/../.."

ENV_FILE=test/e2e/e2e.env
IMAGE="${E2E_IMAGE:-gitaudience:e2e}"
FAKE_GITHUB_IMAGE="${E2E_FAKE_GITHUB_IMAGE:-gitaudience-fake-github:e2e}"
FAKE_CHECK_IMAGE="${E2E_FAKE_CHECK_IMAGE:-gitaudience-fake-check:e2e}"
E2E_JOBS="${E2E_JOBS:-2}"
E2E_SUITES="${E2E_SUITES:-}"
E2E_SKIP_BUILD="${E2E_SKIP_BUILD:-0}"

case "$E2E_JOBS" in
  ''|*[!0-9]*)
    echo "test-e2e: E2E_JOBS must be a positive integer (got: $E2E_JOBS)" >&2
    exit 2
    ;;
esac
if [ "$E2E_JOBS" -lt 1 ]; then
  echo "test-e2e: E2E_JOBS must be >= 1 (got: $E2E_JOBS)" >&2
  exit 2
fi

# Save explicit caller overrides before loading test/e2e/e2e.env over the dev .env
# exported by the Makefile.
CALLER_COMPOSE_PROJECT="${E2E_COMPOSE_PROJECT:-}"
CALLER_DEMO_COMPOSE_PROJECT="${E2E_DEMO_COMPOSE_PROJECT:-}"
CALLER_API_PORT="${E2E_API_PORT:-}"
CALLER_MAILPIT_PORT="${E2E_MAILPIT_PORT:-}"
CALLER_FAKE_GITHUB_PORT="${E2E_FAKE_GITHUB_PORT:-}"
CALLER_FAKE_CHECK_PORT="${E2E_FAKE_CHECK_PORT:-}"
CALLER_POSTGRES_PORT="${E2E_POSTGRES_PORT:-}"
CALLER_DEMO_API_PORT="${E2E_DEMO_API_PORT:-}"
CALLER_DEMO_FAKE_CHECK_PORT="${E2E_DEMO_FAKE_CHECK_PORT:-}"

set -a
# shellcheck source=/dev/null
. "$ENV_FILE"
set +a

# Re-apply explicit caller overrides when provided.
PROJECT="${CALLER_COMPOSE_PROJECT:-${E2E_COMPOSE_PROJECT:-gitaudience_e2e_v17}}"
DEMO_PROJECT="${CALLER_DEMO_COMPOSE_PROJECT:-${E2E_DEMO_COMPOSE_PROJECT:-${PROJECT}_demo}}"
BASE_API_PORT="${CALLER_API_PORT:-$API_PORT}"
BASE_MAILPIT_PORT="${CALLER_MAILPIT_PORT:-$E2E_MAILPIT_PORT}"
BASE_FAKE_GITHUB_PORT="${CALLER_FAKE_GITHUB_PORT:-$E2E_FAKE_GITHUB_PORT}"
BASE_FAKE_CHECK_PORT="${CALLER_FAKE_CHECK_PORT:-$E2E_FAKE_CHECK_PORT}"
BASE_POSTGRES_PORT="${CALLER_POSTGRES_PORT:-$E2E_POSTGRES_PORT}"
BASE_DEMO_API_PORT="${CALLER_DEMO_API_PORT:-$E2E_DEMO_API_PORT}"
BASE_DEMO_FAKE_CHECK_PORT="${CALLER_DEMO_FAKE_CHECK_PORT:-$E2E_DEMO_FAKE_CHECK_PORT}"
export E2E_FAKE_GITHUB_IMAGE="$FAKE_GITHUB_IMAGE"
export E2E_FAKE_CHECK_IMAGE="$FAKE_CHECK_IMAGE"

# Suites ordered heaviest-first (LPT scheduling) so dynamic slots finish close together.
ALL_WORK_SUITES=(
  demo
  onboarding
  people
  reports
  v17-projects-limit
  fixture
  default
  enrichment
  settings
  instructions
  enrichment-journey
  mcp-tools
  mcp-fallback
  empty
  day1
  new-fact
  journey
)

is_known_work() {
  local needle="$1"
  local s
  for s in "${ALL_WORK_SUITES[@]}"; do
    [ "$s" = "$needle" ] && return 0
  done
  return 1
}

SELECTED_WORK=()
RUN_DEMO=0
RUN_REGULAR=0
RUN_PRE_MERGE=0

if [ -z "$E2E_SUITES" ]; then
  SELECTED_WORK=("${ALL_WORK_SUITES[@]}")
  RUN_DEMO=1
  RUN_REGULAR=1
  RUN_PRE_MERGE=1
else
  # Parse comma- or whitespace-separated suite names, deduplicating in order.
  normalized=$(printf '%s' "$E2E_SUITES" | tr ',' ' ')
  for item in $normalized; do
    if [ "$item" = "pre-merge" ]; then
      RUN_PRE_MERGE=1
    elif is_known_work "$item"; then
      already=0
      for existing in "${SELECTED_WORK[@]+"${SELECTED_WORK[@]}"}"; do
        [ "$existing" = "$item" ] && already=1
      done
      if [ "$already" = "0" ]; then
        SELECTED_WORK+=("$item")
        if [ "$item" = "demo" ]; then
          RUN_DEMO=1
        else
          RUN_REGULAR=1
        fi
      fi
    else
      echo "test-e2e: unknown suite '$item' (expected: ${ALL_WORK_SUITES[*]} pre-merge)" >&2
      exit 2
    fi
  done
fi

WORK_COUNT="${#SELECTED_WORK[@]}"
ACTIVE_SLOTS="$E2E_JOBS"
if [ "$WORK_COUNT" -lt "$ACTIVE_SLOTS" ]; then
  ACTIVE_SLOTS="$WORK_COUNT"
fi

# Generate a throwaway test CA and leaf certificate for check.gitaudience.com
# so api & worker connect to fake-check over real TLS
# via NODE_EXTRA_CA_CERTS (T26.12). Readable by container USER node (0644).
E2E_CERTS_DIR=$(mktemp -d "${TMPDIR:-/tmp}/gitaudience-e2e-certs.XXXXXX")
E2E_LOGS_DIR=$(mktemp -d "${TMPDIR:-/tmp}/gitaudience-e2e-logs.XXXXXX")
export E2E_CERTS_DIR
chmod 755 "$E2E_CERTS_DIR"
openssl req -x509 -newkey rsa:2048 -nodes -days 2 \
  -keyout "$E2E_CERTS_DIR/ca.key" -out "$E2E_CERTS_DIR/ca.crt" \
  -subj "/CN=GitAudience E2E Test CA" >/dev/null 2>&1
openssl req -newkey rsa:2048 -nodes \
  -keyout "$E2E_CERTS_DIR/server.key" -out "$E2E_CERTS_DIR/server.csr" \
  -subj "/CN=check.gitaudience.com" >/dev/null 2>&1
cat > "$E2E_CERTS_DIR/san.ext" <<'EOF'
subjectAltName=DNS:check.gitaudience.com,DNS:fake-check,DNS:localhost
basicConstraints=CA:FALSE
keyUsage=digitalSignature,keyEncipherment
extendedKeyUsage=serverAuth
EOF
openssl x509 -req -in "$E2E_CERTS_DIR/server.csr" \
  -CA "$E2E_CERTS_DIR/ca.crt" -CAkey "$E2E_CERTS_DIR/ca.key" -CAcreateserial \
  -out "$E2E_CERTS_DIR/server.crt" -days 2 -extfile "$E2E_CERTS_DIR/san.ext" >/dev/null 2>&1
chmod 644 "$E2E_CERTS_DIR/ca.crt" "$E2E_CERTS_DIR/server.crt" "$E2E_CERTS_DIR/server.key"

# Allocate guaranteed-free port blocks (+100 steps) for demo (when selected) and
# each regular slot, probing 127.0.0.1, 0.0.0.0, and ::1 so host services (dev
# stacks, local daemons) can never collide with Docker published ports.
allocate_ports() {
  local demo_locked=0
  if [ -n "$CALLER_DEMO_API_PORT" ] || [ -n "$CALLER_DEMO_FAKE_CHECK_PORT" ]; then
    demo_locked=1
  fi
  node - "$RUN_DEMO" "$demo_locked" "$BASE_DEMO_API_PORT" "$BASE_DEMO_FAKE_CHECK_PORT" \
    "$ACTIVE_SLOTS" "$RUN_REGULAR" \
    "$BASE_API_PORT" "$BASE_MAILPIT_PORT" "$BASE_FAKE_GITHUB_PORT" "$BASE_FAKE_CHECK_PORT" "$BASE_POSTGRES_PORT" <<'EOF'
const net = require('node:net');
const args = process.argv.slice(2).map(Number);
const [runDemo, demoLocked, baseDemoApi, baseDemoCheck, slotCount, runRegular, ...baseRegular] = args;
const reserved = new Set();

function portFreeOn(port, host) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.unref();
    srv.once('error', (err) => resolve(err.code === 'EADDRNOTAVAIL'));
    srv.listen(port, host, () => srv.close(() => resolve(true)));
  });
}

async function portFree(port) {
  if (port < 1024 || port > 65535 || reserved.has(port)) return false;
  return (
    (await portFreeOn(port, '127.0.0.1')) &&
    (await portFreeOn(port, '0.0.0.0')) &&
    (await portFreeOn(port, '::1'))
  );
}

async function findOffset(ports, startOffset) {
  let offset = startOffset;
  while (offset <= 8000) {
    const candidate = ports.map((p) => p + offset);
    const checks = await Promise.all(candidate.map(portFree));
    if (checks.every(Boolean)) {
      for (const p of candidate) reserved.add(p);
      return offset;
    }
    offset += 100;
  }
  console.error('test-e2e: could not find free port blocks on loopback');
  process.exit(1);
}

(async () => {
  let demoOffset = 0;
  if (runDemo) {
    if (demoLocked) {
      reserved.add(baseDemoApi);
      reserved.add(baseDemoCheck);
    } else {
      demoOffset = await findOffset([baseDemoApi, baseDemoCheck], 0);
    }
  }
  const slotOffsets = [];
  if (runRegular) {
    let nextStart = 0;
    for (let i = 0; i < slotCount; i += 1) {
      const off = await findOffset(baseRegular, nextStart);
      slotOffsets.push(off);
      nextStart = off + 100;
    }
  }
  process.stdout.write(`${demoOffset} ${slotOffsets.join(' ')}\n`);
})();
EOF
}

DEMO_OFFSET=0
SLOT_OFFSETS=()
if [ "$WORK_COUNT" -gt 0 ]; then
  read -r -a ALLOCATED <<< "$(allocate_ports)"
  DEMO_OFFSET="${ALLOCATED[0]}"
  if [ "${#ALLOCATED[@]}" -gt 1 ]; then
    SLOT_OFFSETS=("${ALLOCATED[@]:1}")
  fi
fi

export E2E_DEMO_API_PORT=$((BASE_DEMO_API_PORT + DEMO_OFFSET))
export E2E_DEMO_FAKE_CHECK_PORT=$((BASE_DEMO_FAKE_CHECK_PORT + DEMO_OFFSET))
DEMO_API_URL="http://127.0.0.1:${E2E_DEMO_API_PORT}"
DEMO_BASE_URL="http://localhost:${E2E_DEMO_API_PORT}"

slot_project_of() {
  local slot="$1"
  if [ "$slot" -eq 0 ]; then
    printf '%s' "$PROJECT"
  else
    printf '%s_s%s' "$PROJECT" "$slot"
  fi
}

slot_compose() {
  local proj="$1"
  shift
  GITAUDIENCE_IMAGE="$IMAGE" docker compose -p "$proj" -f deploy/compose.yaml \
    -f test/e2e/compose.e2e.yaml --env-file "$ENV_FILE" "$@"
}

demo_compose() {
  GITAUDIENCE_IMAGE="$IMAGE" docker compose -p "$DEMO_PROJECT" \
    -f test/e2e/compose.demo-e2e.yaml --env-file "$ENV_FILE" "$@"
}

WORKER_PIDS=()

cleanup_all() {
  local pid
  for pid in "${WORKER_PIDS[@]+"${WORKER_PIDS[@]}"}"; do
    kill "$pid" >/dev/null 2>&1 || true
  done
  if [ "$RUN_REGULAR" -eq 1 ]; then
    local slot=0
    while [ "$slot" -lt "$ACTIVE_SLOTS" ]; do
      local proj
      proj=$(slot_project_of "$slot")
      slot_compose "$proj" down -v --remove-orphans >/dev/null 2>&1 || true
      slot=$((slot + 1))
    done
  fi
  if [ "$RUN_DEMO" -eq 1 ]; then
    demo_compose down -v --remove-orphans >/dev/null 2>&1 || true
  fi
  rm -rf "$E2E_CERTS_DIR" "$E2E_LOGS_DIR"
}
trap cleanup_all EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# Atomic pop from the shared heaviest-first queue file (POSIX mkdir lock, bash 3.2 safe).
pop_next_suite() {
  while ! mkdir "$E2E_LOGS_DIR/queue.lock" 2>/dev/null; do
    sleep 0.05
  done
  local next=""
  if [ -s "$E2E_LOGS_DIR/queue.txt" ]; then
    next=$(head -n 1 "$E2E_LOGS_DIR/queue.txt")
    tail -n +2 "$E2E_LOGS_DIR/queue.txt" >"$E2E_LOGS_DIR/queue.tmp"
    mv "$E2E_LOGS_DIR/queue.tmp" "$E2E_LOGS_DIR/queue.txt"
  fi
  rmdir "$E2E_LOGS_DIR/queue.lock"
  printf '%s' "$next"
}

# Run one regular suite inside the calling slot subshell (slot env already exported).
run_regular_suite() {
  local suite="$1"
  local proj="$SLOT_PROJECT"
  local api_url="http://127.0.0.1:${API_PORT}"
  local base_url="http://localhost:${API_PORT}"
  local pw_suite="$suite"
  [ "$suite" = "default" ] && pw_suite=""

  run_pw() {
    E2E_SUITE="$pw_suite" \
      E2E_OUTPUT_DIR="../../.playwright/results-${suite}" \
      E2E_COMPOSE_PROJECT="$proj" \
      E2E_BASE_URL="$base_url" \
      E2E_MAILPIT_URL="http://localhost:${E2E_MAILPIT_PORT}" \
      E2E_ROOT_EMAIL="$ROOT_EMAIL" \
      E2E_FAKE_GITHUB_URL="http://localhost:${E2E_FAKE_GITHUB_PORT}" \
      E2E_FAKE_CHECK_URL="http://127.0.0.1:${E2E_FAKE_CHECK_PORT}" \
      E2E_DATABASE_URL="postgres://gitaudience:${POSTGRES_PASSWORD}@127.0.0.1:${E2E_POSTGRES_PORT}/gitaudience" \
      NODE_OPTIONS="--conditions=gitaudience-source" \
      pnpm exec playwright test -c test/e2e/playwright.config.ts
  }

  dump_and_fail() {
    echo "test-e2e: FAILED (${suite}): $1" >&2
    slot_compose "$proj" ps -a >&2 || true
    slot_compose "$proj" logs --no-color --tail 50 >&2 || true
    return 1
  }

  slot_compose "$proj" down -v --remove-orphans >/dev/null 2>&1 || true

  if [ "$suite" = "fixture" ]; then
    slot_compose "$proj" up -d --wait postgres || { dump_and_fail "Postgres of fixture did not start"; return 1; }
    slot_compose "$proj" run --rm migrate >/dev/null || { dump_and_fail "migrate failed on fixture"; return 1; }
    slot_compose "$proj" run --rm migrate seed --scenario dev >/dev/null || { dump_and_fail "gitaudience seed failed"; return 1; }
    slot_compose "$proj" up -d --wait || { dump_and_fail "fixture stack did not start"; return 1; }
    run_pw || { dump_and_fail "fixture suite failed"; return 1; }
    return 0
  fi

  slot_compose "$proj" up -d --wait || { dump_and_fail "stack of ${suite} did not start"; return 1; }

  if [ "$suite" = "default" ]; then
    local migrate_id migrate_exit status="" body="" response api_health service link_output link headers
    migrate_id=$(slot_compose "$proj" ps -a -q migrate)
    [ -n "$migrate_id" ] || { dump_and_fail "no migrate container"; return 1; }
    migrate_exit=$(docker inspect -f '{{.State.ExitCode}}' "$migrate_id")
    [ "$migrate_exit" = "0" ] || { dump_and_fail "migrate exited with $migrate_exit"; return 1; }

    for _ in $(seq 1 30); do
      response=$(curl -s -w '\n%{http_code}' "$api_url/health" || true)
      status=$(printf '%s\n' "$response" | tail -n 1)
      body=$(printf '%s\n' "$response" | sed '$d')
      [ "$status" = "200" ] && break
      sleep 1
    done
    [ "$status" = "200" ] || { dump_and_fail "GET /health answered ${status:-nothing} (body: ${body:-nothing})"; return 1; }
    [ "$body" = '{"status":"ok"}' ] || { dump_and_fail "GET /health answered the body ${body}"; return 1; }
    api_health=$(docker inspect -f '{{.State.Health.Status}}' "$(slot_compose "$proj" ps -q api)")
    [ "$api_health" = "healthy" ] || { dump_and_fail "compose healthcheck of api is ${api_health}"; return 1; }
    for service in api worker; do
      slot_compose "$proj" ps --status running --services | grep -qx "$service" || { dump_and_fail "$service is not running"; return 1; }
    done
    docker run --rm --entrypoint sh "$IMAGE" -c \
      'node /app/dist/cli.js seed --scenario dev --to fake-github --out /tmp/world.json && test -s /tmp/world.json' \
      || { dump_and_fail "gitaudience seed --to fake-github failed in the image"; return 1; }

    run_pw || { dump_and_fail "default Playwright journeys failed"; return 1; }

    # gitaudience login-link (fiche 10): on the PATH of the api container, works without SMTP.
    link_output=$(slot_compose "$proj" exec -T api gitaudience login-link "$ROOT_EMAIL") \
      || { dump_and_fail "gitaudience login-link failed in the api"; return 1; }
    link=$(printf '%s\n' "$link_output" | grep -o "${PUBLIC_URL}/api/auth/link?token=[A-Za-z0-9_-]*" || true)
    [ -n "$link" ] || { dump_and_fail "gitaudience login-link printed no link"; return 1; }
    headers=$(curl -s -o /dev/null -D - "${link/localhost/127.0.0.1}" | tr -d '\r')
    printf '%s\n' "$headers" | grep -qi '^location: /$' || { dump_and_fail "login link did not lead to console"; return 1; }
    printf '%s\n' "$headers" | grep -qi '^set-cookie: gitaudience_session=' || { dump_and_fail "login link opened no session"; return 1; }
    if slot_compose "$proj" logs api | grep -q 'auth/link?token=[A-Za-z0-9]'; then
      dump_and_fail "logs of api hold the login link"
      return 1
    fi
    return 0
  fi

  run_pw || { dump_and_fail "journeys of ${suite} failed"; return 1; }
}

run_demo_suite() {
  dump_demo_fail() {
    echo "test-e2e: FAILED (demo): $1" >&2
    demo_compose ps -a >&2 || true
    demo_compose logs --no-color --tail 50 >&2 || true
    return 1
  }
  demo_compose down -v --remove-orphans >/dev/null 2>&1 || true
  demo_compose up -d --wait || { dump_demo_fail "demo stack did not start"; return 1; }
  local demo_ready=0 demo_code=""
  # 5 min ceiling: demo.reset generates ~5,100 people while other parallel slots may share CPU.
  for _ in $(seq 1 300); do
    demo_code=$(curl -s -o /dev/null -w '%{http_code}' "$DEMO_API_URL/api/projects" || true)
    if [ "$demo_code" = "200" ]; then
      demo_ready=1
      break
    fi
    sleep 1
  done
  [ "$demo_ready" = "1" ] || { dump_demo_fail "demo /api/projects did not reach HTTP 200 within 5 min (last: ${demo_code:-none})"; return 1; }
  E2E_SUITE="demo" \
    E2E_OUTPUT_DIR="../../.playwright/results-demo" \
    E2E_DEMO_COMPOSE_PROJECT="$DEMO_PROJECT" \
    E2E_DEMO_BASE_URL="$DEMO_BASE_URL" \
    E2E_DEMO_FAKE_CHECK_URL="http://127.0.0.1:${E2E_DEMO_FAKE_CHECK_PORT}" \
    NODE_OPTIONS="--conditions=gitaudience-source" \
    pnpm exec playwright test -c test/e2e/playwright.config.ts || { dump_demo_fail "demo suite failed"; return 1; }
  demo_compose down -v --remove-orphans >/dev/null 2>&1 || true
}

# Build production + fake images once up front (skipped when only pre-merge runs or E2E_SKIP_BUILD=1).
if [ "$E2E_SKIP_BUILD" != "1" ] && [ "$WORK_COUNT" -gt 0 ]; then
  docker build --build-arg "E2E_CONSOLE_SOURCEMAPS=${E2E_COVERAGE_DIR:+1}" -t "$IMAGE" .
  if [ "$RUN_REGULAR" -eq 1 ]; then
    docker build --target fake-github -t "$FAKE_GITHUB_IMAGE" .
  fi
  docker build --target fake-check -t "$FAKE_CHECK_IMAGE" .
fi

START_TS=$(date +%s)

if [ "$WORK_COUNT" -gt 0 ]; then
  if [ "$ACTIVE_SLOTS" -le 1 ]; then
    # Serial mode (E2E_JOBS=1 or single suite): stream output live.
    if [ "$RUN_REGULAR" -eq 1 ]; then
      offset="${SLOT_OFFSETS[0]}"
      SLOT_PROJECT=$(slot_project_of 0)
      export SLOT_PROJECT
      export API_PORT=$((BASE_API_PORT + offset))
      export PUBLIC_URL="http://localhost:${API_PORT}"
      export E2E_MAILPIT_PORT=$((BASE_MAILPIT_PORT + offset))
      export E2E_FAKE_GITHUB_PORT=$((BASE_FAKE_GITHUB_PORT + offset))
      export E2E_FAKE_CHECK_PORT=$((BASE_FAKE_CHECK_PORT + offset))
      export E2E_POSTGRES_PORT=$((BASE_POSTGRES_PORT + offset))
    fi
    for suite in "${SELECTED_WORK[@]}"; do
      t0=$(date +%s)
      echo "test-e2e: starting ${suite}…"
      if [ "$suite" = "demo" ]; then
        run_demo_suite
      else
        run_regular_suite "$suite"
      fi
      echo "test-e2e: ${suite} passed ($(( $(date +%s) - t0 ))s)"
    done
    if [ "$RUN_REGULAR" -eq 1 ]; then
      slot_compose "$SLOT_PROJECT" down -v --remove-orphans >/dev/null 2>&1 || true
    fi
  else
    printf '%s\n' "${SELECTED_WORK[@]}" >"$E2E_LOGS_DIR/queue.txt"
    echo "test-e2e: running ${WORK_COUNT} suite(s) across ${ACTIVE_SLOTS} parallel slot(s) (dynamic queue)"

    slot=0
    while [ "$slot" -lt "$ACTIVE_SLOTS" ]; do
      (
        used_regular=0
        if [ "$RUN_REGULAR" -eq 1 ]; then
          offset="${SLOT_OFFSETS[$slot]}"
          SLOT_PROJECT=$(slot_project_of "$slot")
          export SLOT_PROJECT
          export API_PORT=$((BASE_API_PORT + offset))
          export PUBLIC_URL="http://localhost:${API_PORT}"
          export E2E_MAILPIT_PORT=$((BASE_MAILPIT_PORT + offset))
          export E2E_FAKE_GITHUB_PORT=$((BASE_FAKE_GITHUB_PORT + offset))
          export E2E_FAKE_CHECK_PORT=$((BASE_FAKE_CHECK_PORT + offset))
          export E2E_POSTGRES_PORT=$((BASE_POSTGRES_PORT + offset))
        fi
        failed=0
        while :; do
          suite=$(pop_next_suite)
          [ -n "$suite" ] || break
          t0=$(date +%s)
          echo "test-e2e: [slot $((slot + 1))] starting ${suite}…"
          if [ "$suite" = "demo" ]; then
            if run_demo_suite >"$E2E_LOGS_DIR/${suite}.log" 2>&1; then
              echo "test-e2e: [slot $((slot + 1))] ${suite} passed ($(( $(date +%s) - t0 ))s)"
            else
              echo "test-e2e: [slot $((slot + 1))] ${suite} FAILED ($(( $(date +%s) - t0 ))s)" >&2
              printf '%s\n' "$suite" >>"$E2E_LOGS_DIR/.failed"
              failed=1
            fi
          else
            used_regular=1
            if run_regular_suite "$suite" >"$E2E_LOGS_DIR/${suite}.log" 2>&1; then
              echo "test-e2e: [slot $((slot + 1))] ${suite} passed ($(( $(date +%s) - t0 ))s)"
            else
              echo "test-e2e: [slot $((slot + 1))] ${suite} FAILED ($(( $(date +%s) - t0 ))s)" >&2
              printf '%s\n' "$suite" >>"$E2E_LOGS_DIR/.failed"
              failed=1
            fi
          fi
        done
        if [ "$used_regular" -eq 1 ]; then
          slot_compose "$SLOT_PROJECT" down -v --remove-orphans >/dev/null 2>&1 || true
        fi
        exit "$failed"
      ) &
      WORKER_PIDS+=("$!")
      slot=$((slot + 1))
    done

    ANY_FAILED=0
    for pid in "${WORKER_PIDS[@]}"; do
      if ! wait "$pid"; then
        ANY_FAILED=1
      fi
    done

    if [ "$ANY_FAILED" -ne 0 ]; then
      echo "test-e2e: === FAILURE LOGS ===" >&2
      if [ -f "$E2E_LOGS_DIR/.failed" ]; then
        for failed_suite in $(sort -u "$E2E_LOGS_DIR/.failed"); do
          echo "test-e2e: --- ${failed_suite} ---" >&2
          cat "$E2E_LOGS_DIR/${failed_suite}.log" >&2 || true
        done
      fi
      exit 1
    fi
  fi
fi

# T26.15 pre-merge guard (runs last so every runtime e2e suite above is verified first;
# intentionally fails while EXTERNAL_VALUES_PROVISIONAL = true in packages/shared/src/check.ts).
if [ "$RUN_PRE_MERGE" -eq 1 ]; then
  echo "test-e2e: running T26.15 pre-merge guard…"
  E2E_SUITE="pre-merge" \
    E2E_OUTPUT_DIR="../../.playwright/results-pre-merge" \
    NODE_OPTIONS="--conditions=gitaudience-source" \
    pnpm exec playwright test -c test/e2e/playwright.config.ts || {
    echo "test-e2e: FAILED: T26.15 pre-merge guard detected provisional external values" >&2
    exit 1
  }
fi

echo "test-e2e: passed ($(( $(date +%s) - START_TS ))s)"
