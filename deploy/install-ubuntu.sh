#!/usr/bin/env bash
# Install or upgrade Torqvoice with the BlueLabel fork's changes (NOTICE-FORK.md) on Ubuntu 26.04 LTS.
#
# What it sets up, all on this one server:
#   - Docker (the one already installed, Docker CE or Ubuntu's; Ubuntu's packages when there is none), and the
#     app's image built from the fork's source at a git ref
#   - PostgreSQL 16 in a container, with its data in a Docker volume; never published outside the host
#   - the app on 127.0.0.1 only (port 3000 unless --port), reached one of two ways:
#       - Caddy (the default), serving HTTPS with a Let's Encrypt certificate and overwriting X-Real-IP, which the
#         API's IP allowlists and failed-login lockout read (SECURITY-REVIEW.md item 9); or
#       - a Cloudflare Tunnel (--cloudflare-tunnel): cloudflared forwards to the app, Cloudflare serves HTTPS, and
#         the app trusts Cloudflare's CF-Connecting-IP, since nothing but the tunnel can reach it
#   - generated secrets in /opt/torqvoice/.env (mode 600), kept across re-runs, with the mode, port and domain
#   - a nightly database dump (14 kept) and the daily clean-up of expired status reports
#   - the firewall: SSH, plus HTTP and HTTPS for Caddy
#
# Migrations run when the app container starts (the image's init-db.sh). Re-running the script upgrades:
# it fetches the ref again, dumps the database, rebuilds the image and restarts the app.
#
# Usage, as root:
#   sudo ./install-ubuntu.sh --domain torqvoice.example.com --email admin@example.com
#   sudo ./install-ubuntu.sh --domain torqvoice.example.com --cloudflare-tunnel
#   (a private repository: export GITHUB_TOKEN=<a fine-grained token with read access to its contents> first,
#   or pass an SSH --repo URL that a deploy key can read)
# A re-run (an upgrade) remembers the domain, the mode and the port: only --ref is worth giving.
#
# Options:
#   --domain NAME   The public name the app answers on. With Caddy its DNS A/AAAA record must point here; without
#                   a domain the app is served over plain HTTP on this server's address, for a trial only.
#   --cloudflare-tunnel
#                   Serve through a Cloudflare Tunnel already running on this server (cloudflared), instead of
#                   Caddy: the tunnel's public hostname for --domain points at http://localhost:<port>.
#   --tunnel-network NAME
#                   The Docker network of a cloudflared that runs in a container, for the app to join (the tunnel
#                   then reaches it as http://torqvoice:3000). Found on its own when one cloudflared container runs.
#   --port PORT     The port the app listens on, on 127.0.0.1 only (default 3000).
#   --email ADDR    For Let's Encrypt's expiry notices (optional; Caddy only).
#   --repo URL      The fork's repository (default https://github.com/ZFHosting/torqvoice_bl.git). An SSH URL
#                   (git@github.com:...) uses root's SSH key, a deploy key for instance.
#   --ref REF       The branch, tag or commit to install (default fork/integration).
#   --dir DIR       Where everything lives (default /opt/torqvoice).
#   --image IMAGE   Run this prebuilt image of the fork instead of building one here, e.g. the one the fork's
#                   workflow publishes: ghcr.io/zfhosting/torqvoice_bl:fork-integration (a private package needs
#                   `docker login ghcr.io` first). Remembered: a re-run pulls it again. Building here needs about
#                   8 GB of memory and swap; on a smaller server next build is killed.
#   --build         Build here after all, though a previous run was given --image.
#   --no-firewall   Leave the firewall (ufw) as it is.
#   --no-backups    Don't install the nightly database dump.
#
# Nothing here is a secret: the token, if any, is read from the environment for the clone and never written.
set -Eeuo pipefail

REPO_URL="https://github.com/ZFHosting/torqvoice_bl.git"
REPO_REF="fork/integration"
INSTALL_DIR="/opt/torqvoice"
DOMAIN=""
ACME_EMAIL=""
PREBUILT_IMAGE=""
FIREWALL=1
PROXY_MODE=""
FORCE_BUILD=0
TUNNEL_NETWORK=""
APP_PORT=""
BACKUPS=1
POSTGRES_IMAGE="postgres:16-alpine"

log() { printf '\n\033[1;34m==>\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33mWARNING:\033[0m %s\n' "$*" >&2; }
die() {
  printf '\033[1;31mERROR:\033[0m %s\n' "$*" >&2
  exit 1
}
trap 'die "failed at line $LINENO: $BASH_COMMAND"' ERR

usage() {
  sed -n '2,/^set -Eeuo/p' "$0" | sed '$d' | sed 's/^# \{0,1\}//'
  exit "${1:-0}"
}

parse_args() {
  while [ $# -gt 0 ]; do
    case "$1" in
      --domain) DOMAIN="${2:-}"; shift 2 ;;
      --email) ACME_EMAIL="${2:-}"; shift 2 ;;
      --repo) REPO_URL="${2:-}"; shift 2 ;;
      --ref) REPO_REF="${2:-}"; shift 2 ;;
      --dir) INSTALL_DIR="${2:-}"; shift 2 ;;
      --image) PREBUILT_IMAGE="${2:-}"; shift 2 ;;
      --build) FORCE_BUILD=1; shift ;;
      --cloudflare-tunnel) PROXY_MODE="cloudflare-tunnel"; shift ;;
      --port) APP_PORT="${2:-}"; shift 2 ;;
      --tunnel-network) TUNNEL_NETWORK="${2:-}"; shift 2 ;;
      --no-firewall) FIREWALL=0; shift ;;
      --no-backups) BACKUPS=0; shift ;;
      -h | --help) usage 0 ;;
      *) warn "unknown option: $1"; usage 1 ;;
    esac
  done
  if [ -n "$DOMAIN" ] && ! [[ "$DOMAIN" =~ ^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$ ]]; then
    die "--domain takes a host name only, without https:// or a path (got '$DOMAIN')"
  fi
  if [ -n "$APP_PORT" ] && ! [[ "$APP_PORT" =~ ^[0-9]+$ && "$APP_PORT" -ge 1024 && "$APP_PORT" -le 65535 ]]; then
    die "--port takes a port number from 1024 to 65535 (got '$APP_PORT')"
  fi
  SRC_DIR="$INSTALL_DIR/src"
  ENV_FILE="$INSTALL_DIR/.env"
  COMPOSE_FILE="$INSTALL_DIR/docker-compose.yml"
}

# What a previous run chose, unless this run says otherwise: an upgrade needs no flags but --ref.
load_saved_settings() {
  if [ -f "$ENV_FILE" ]; then
    local saved
    if [ -z "$DOMAIN" ]; then
      saved=$(sed -n 's|^NEXT_PUBLIC_APP_URL=https://||p' "$ENV_FILE")
      DOMAIN="${saved%%/*}"
    fi
    [ -n "$PROXY_MODE" ] || PROXY_MODE=$(sed -n 's/^TORQVOICE_PROXY=//p' "$ENV_FILE")
    [ -n "$APP_PORT" ] || APP_PORT=$(sed -n 's/^TORQVOICE_PORT=//p' "$ENV_FILE")
    [ -n "$TUNNEL_NETWORK" ] || TUNNEL_NETWORK=$(sed -n 's/^TORQVOICE_TUNNEL_NETWORK=//p' "$ENV_FILE")
    if [ -z "$PREBUILT_IMAGE" ] && [ "$FORCE_BUILD" -eq 0 ]; then
      PREBUILT_IMAGE=$(sed -n 's/^TORQVOICE_SOURCE_IMAGE=//p' "$ENV_FILE")
    fi
  fi
  PROXY_MODE="${PROXY_MODE:-caddy}"
  APP_PORT="${APP_PORT:-3000}"
  if [ "$PROXY_MODE" = "cloudflare-tunnel" ] && [ -z "$DOMAIN" ]; then
    die "--cloudflare-tunnel needs --domain: the public hostname the tunnel serves the app on"
  fi
}

check_system() {
  [ "$(id -u)" -eq 0 ] || die "run as root (sudo $0 ...)"
  # shellcheck source=/dev/null
  . /etc/os-release
  [ "${ID:-}" = "ubuntu" ] || die "this script is for Ubuntu (found ${PRETTY_NAME:-unknown})"
  case "${VERSION_ID:-}" in
    26.04) ;;
    24.04 | 25.* | 26.*) warn "written for Ubuntu 26.04 LTS; continuing on ${PRETTY_NAME}" ;;
    *) die "Ubuntu ${VERSION_ID:-?} is not supported: use 26.04 LTS" ;;
  esac
  case "$(uname -m)" in
    x86_64 | aarch64) ;;
    *) die "unsupported architecture $(uname -m): the image builds for amd64 and arm64" ;;
  esac
  local free_gb
  free_gb=$(df -BG --output=avail / | tail -1 | tr -dc '0-9')
  [ "${free_gb:-0}" -ge 15 ] || warn "only ${free_gb} GB free on /: the build and the images need about 15 GB"
}

# Whether a package is installed (dpkg's own record).
pkg_installed() {
  dpkg-query -W -f='${Status}' "$1" 2>/dev/null | grep -q 'install ok installed'
}

docker_ready() {
  command -v docker >/dev/null && docker compose version >/dev/null 2>&1 && docker buildx version >/dev/null 2>&1
}

install_packages() {
  log "Installing packages"
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -q
  # --no-remove everywhere: this script never takes a package off the server, whatever apt would like to do.
  apt-get install -y -q --no-remove ca-certificates curl git openssl ufw gzip
  ensure_docker
}

# Uses the Docker already on the server, whichever packages it came from; installs one only where there is none.
ensure_docker() {
  if pkg_installed docker-ce || pkg_installed docker-ce-cli; then
    # Docker's own packages (docker.com's repository): its plugins, never Ubuntu's, which conflict with them.
    if ! docker_ready; then
      apt-get install -y -q --no-remove docker-buildx-plugin docker-compose-plugin ||
        die "Docker CE is installed but its compose and buildx plugins could not be added (apt-get install docker-buildx-plugin docker-compose-plugin)"
    fi
    echo "    using the Docker CE already installed"
  elif pkg_installed docker.io || ! command -v docker >/dev/null; then
    # Ubuntu's own packages: no third-party repository to keep in step with the release.
    docker_ready || apt-get install -y -q --no-remove docker.io docker-buildx docker-compose-v2 ||
      die "could not install docker.io, docker-buildx and docker-compose-v2 from Ubuntu's archive. Enable 'universe' (sudo add-apt-repository universe), or install Docker Engine with its compose and buildx plugins from https://docs.docker.com/engine/install/ubuntu/ and run this again"
  elif ! docker_ready; then
    die "a Docker the script doesn't recognise is installed without 'docker compose' and 'docker buildx': add them, then run this again"
  fi
  systemctl enable --now docker >/dev/null 2>&1 || true
  docker_ready || die "'docker compose' and 'docker buildx' are not both available"
  docker info >/dev/null 2>&1 || die "the Docker daemon is not running (systemctl status docker)"
  echo "    $(docker --version)"
}

ensure_swap() {
  # next build (with its type check) wants several GB of heap; a small server needs swap to get through it.
  local mem_kb swap_kb total_gb
  mem_kb=$(awk '/^MemTotal:/ {print $2}' /proc/meminfo)
  swap_kb=$(awk '/^SwapTotal:/ {print $2}' /proc/meminfo)
  total_gb=$(((mem_kb + swap_kb) / 1024 / 1024))
  if [ "$total_gb" -ge 9 ]; then return; fi
  if [ -f /swapfile-torqvoice ]; then return; fi
  local add_gb=$((10 - total_gb))
  log "Adding ${add_gb} GB of swap for the build (memory and swap now ${total_gb} GB)"
  fallocate -l "${add_gb}G" /swapfile-torqvoice 2>/dev/null ||
    dd if=/dev/zero of=/swapfile-torqvoice bs=1M count=$((add_gb * 1024)) status=none
  chmod 600 /swapfile-torqvoice
  mkswap /swapfile-torqvoice >/dev/null
  swapon /swapfile-torqvoice
  grep -q '^/swapfile-torqvoice ' /etc/fstab || echo '/swapfile-torqvoice none swap sw 0 0' >>/etc/fstab
}

# How cloudflared reaches the app depends on where it runs. On the host, or in a container on the host's network, it
# uses localhost:<port>. In a container on a Docker network of its own (a compose stack's, say), localhost is the
# container itself: the app joins that network and the tunnel uses http://torqvoice:3000.
detect_tunnel_network() {
  if [ "$PROXY_MODE" != "cloudflare-tunnel" ]; then
    TUNNEL_NETWORK=""
    return 0
  fi
  if [ -n "$TUNNEL_NETWORK" ]; then
    docker network inspect "$TUNNEL_NETWORK" >/dev/null 2>&1 ||
      die "there is no Docker network '${TUNNEL_NETWORK}' (docker network ls)"
    echo "    the app joins the Docker network ${TUNNEL_NETWORK}, for cloudflared"
    return 0
  fi
  local found networks
  found=$(docker ps --format '{{.Names}} {{.Image}}' |
    awk '$2 ~ /^(docker\.io\/)?cloudflare\/cloudflared([:@]|$)/ { print $1 }')
  if [ -z "$found" ]; then
    echo "    cloudflared isn't in a container: the tunnel reaches the app at localhost:${APP_PORT}"
    return 0
  fi
  if [ "$(printf '%s\n' "$found" | wc -l)" -gt 1 ]; then
    die "several cloudflared containers are running ($(echo $found)): name the network of the one for this app with --tunnel-network"
  fi
  networks=$(docker inspect -f '{{range $k, $v := .NetworkSettings.Networks}}{{$k}} {{end}}' "$found")
  case " $networks " in
    *" host "*)
      echo "    cloudflared runs in ${found} on the host's network: the tunnel reaches the app at localhost:${APP_PORT}"
      return 0
      ;;
  esac
  TUNNEL_NETWORK=$(echo "$networks" | awk '{ print $1 }')
  echo "    cloudflared runs in the container ${found}, on the Docker network ${TUNNEL_NETWORK}: the app joins it"
}

fetch_source() {
  log "Fetching ${REPO_URL} at ${REPO_REF}"
  mkdir -p "$INSTALL_DIR"
  chmod 750 "$INSTALL_DIR"
  # A token for a private repository goes in through the environment of each git call, never into a file.
  local -a auth_env=()
  if [ -n "${GITHUB_TOKEN:-}" ]; then
    local basic
    basic=$(printf 'x-access-token:%s' "$GITHUB_TOKEN" | base64 -w0)
    auth_env=(GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=http.extraHeader "GIT_CONFIG_VALUE_0=Authorization: Basic $basic")
  fi
  if [ ! -d "$SRC_DIR/.git" ]; then
    git init -q "$SRC_DIR"
    git -C "$SRC_DIR" remote add origin "$REPO_URL"
  else
    git -C "$SRC_DIR" remote set-url origin "$REPO_URL"
  fi
  env "${auth_env[@]}" GIT_TERMINAL_PROMPT=0 git -C "$SRC_DIR" fetch -q --depth 1 origin "$REPO_REF" ||
    die "could not fetch ${REPO_REF} from ${REPO_URL} (a private repository needs GITHUB_TOKEN, or an SSH URL with a deploy key)"
  git -C "$SRC_DIR" checkout -q --force --detach FETCH_HEAD
  git -C "$SRC_DIR" clean -q -fdx
  COMMIT=$(git -C "$SRC_DIR" rev-parse --short=12 HEAD)
  [ -f "$SRC_DIR/NOTICE-FORK.md" ] || warn "no NOTICE-FORK.md at ${REPO_REF}: is this the fork's repository?"
  echo "    at commit ${COMMIT}"
}

# Sets KEY to VALUE in the env file, replacing the line if there is one.
set_env() {
  local key="$1" value="$2"
  if grep -q "^${key}=" "$ENV_FILE"; then
    sed -i "s|^${key}=.*|${key}=${value}|" "$ENV_FILE"
  else
    printf '%s=%s\n' "$key" "$value" >>"$ENV_FILE"
  fi
}

# Generates a secret for KEY once; a re-run keeps the one there (changing some invalidates sessions, API keys or
# stored credentials).
ensure_secret() {
  local key="$1" bytes="$2"
  if ! grep -q "^${key}=." "$ENV_FILE"; then
    set_env "$key" "$(openssl rand -hex "$bytes")"
  fi
}

write_env() {
  log "Writing ${ENV_FILE}"
  if [ ! -f "$ENV_FILE" ]; then
    install -m 600 /dev/null "$ENV_FILE"
    cat >>"$ENV_FILE" <<'EOF'
# Torqvoice (BlueLabel fork), written by deploy/install-ubuntu.sh. Keep this file secret, and keep a copy of it
# with your backups: without the same BETTER_AUTH_SECRET, API_KEY_PEPPER and INTEGRATIONS_ENCRYPTION_KEY a restored
# database loses its sessions, every API key and every stored integration credential.
# Settings documented in the repository's .env.example can be added here; re-run the script to apply them.
EOF
  fi
  chmod 600 "$ENV_FILE"
  # Letters and digits only: the password goes into DATABASE_URL as it is.
  ensure_secret POSTGRES_PASSWORD 24
  ensure_secret BETTER_AUTH_SECRET 32
  # The fork's public API: set before the first key is made, and never changed after (it invalidates every key).
  ensure_secret API_KEY_PEPPER 32
  # Seals third-party tokens at rest (the Shopmonkey connection's key among them).
  ensure_secret INTEGRATIONS_ENCRYPTION_KEY 32
  # For the daily clean-up of expired status reports (/api/v1/cron/cleanup-status-reports).
  ensure_secret CRON_SECRET 32
  if [ -n "$DOMAIN" ]; then
    set_env NEXT_PUBLIC_APP_URL "https://${DOMAIN}"
  elif ! grep -q '^NEXT_PUBLIC_APP_URL=.' "$ENV_FILE"; then
    # The server's own first address; behind NAT, set NEXT_PUBLIC_APP_URL in the env file to the public one.
    set_env NEXT_PUBLIC_APP_URL "http://$(hostname -I | awk '{print $1}')"
  fi
  set_env TORQVOICE_PROXY "$PROXY_MODE"
  set_env TORQVOICE_PORT "$APP_PORT"
  set_env TORQVOICE_TUNNEL_NETWORK "$TUNNEL_NETWORK"
  set_env TORQVOICE_SOURCE_IMAGE "$PREBUILT_IMAGE"
  if [ "$PROXY_MODE" = "cloudflare-tunnel" ]; then
    # Only the tunnel reaches the app (it listens on 127.0.0.1), so Cloudflare's CF-Connecting-IP, which Cloudflare
    # always sets itself, is the client's address. Without this every visitor would share the tunnel's address.
    set_env TRUST_CF_CONNECTING_IP true
  else
    # Caddy strips CF-Connecting-IP and sets X-Real-IP from the connection it sees.
    set_env TRUST_CF_CONNECTING_IP false
  fi
  grep -q '^LOG_LEVEL=' "$ENV_FILE" || set_env LOG_LEVEL info
  APP_URL=$(sed -n 's/^NEXT_PUBLIC_APP_URL=//p' "$ENV_FILE")
}

build_image() {
  if [ -n "$PREBUILT_IMAGE" ]; then
    log "Pulling ${PREBUILT_IMAGE}"
    docker pull -q "$PREBUILT_IMAGE" >/dev/null ||
      die "could not pull ${PREBUILT_IMAGE}. A private package needs a login first: docker login ghcr.io -u <GitHub user> (with a token that has read:packages)"
    # Run the exact image pulled, by its digest: a moving tag (:fork-integration) can't change under the app, and the
    # digest in .env is what a roll back returns to.
    IMAGE=$(docker inspect --format '{{index .RepoDigests 0}}' "$PREBUILT_IMAGE" 2>/dev/null || true)
    IMAGE="${IMAGE:-$PREBUILT_IMAGE}"
    local revision
    revision=$(docker inspect --format '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$IMAGE" 2>/dev/null || true)
    COMMIT="${revision:0:12}"
    echo "    ${IMAGE}${COMMIT:+ (commit ${COMMIT})}"
    return
  fi
  IMAGE="torqvoice-bl:${COMMIT}"
  if docker image inspect "$IMAGE" >/dev/null 2>&1; then
    log "Image ${IMAGE} is already built"
    return
  fi
  ensure_swap
  log "Building ${IMAGE} (10 to 30 minutes)"
  mkdir -p "$INSTALL_DIR/build" "$INSTALL_DIR/secrets"
  chmod 700 "$INSTALL_DIR/secrets"
  # Server action ids are hashed from this key: the same key on every build keeps them, so a page opened before an
  # upgrade still saves after it. Written into the build output, so not a secret once built (see the Dockerfile).
  if [ ! -s "$INSTALL_DIR/secrets/next_actions_key" ]; then
    (umask 077 && openssl rand -base64 32 >"$INSTALL_DIR/secrets/next_actions_key")
  fi
  # The repository's Dockerfile as it is, with more heap for next build in its builder stage: the default heap is
  # sized for the 16 GB machines upstream builds on.
  local heap_mb=6144
  awk -v heap="$heap_mb" '{ print } /^FROM base AS builder/ { print "ARG NODE_OPTIONS=--max-old-space-size=" heap }' \
    "$SRC_DIR/Dockerfile" >"$INSTALL_DIR/build/Dockerfile"
  grep -q '^ARG NODE_OPTIONS=' "$INSTALL_DIR/build/Dockerfile" ||
    die "the Dockerfile has no 'FROM base AS builder' stage any more: update this script"
  DOCKER_BUILDKIT=1 docker build \
    --file "$INSTALL_DIR/build/Dockerfile" \
    --secret id=next_actions_key,src="$INSTALL_DIR/secrets/next_actions_key" \
    --build-arg APP_VERSION="bl-${COMMIT}" \
    --tag "$IMAGE" \
    "$SRC_DIR"
}

write_compose() {
  log "Writing ${COMPOSE_FILE}"
  set_env TORQVOICE_IMAGE "$IMAGE"
  # The network of a containerised cloudflared, joined beside the stack's own (which reaches the database).
  local app_networks="" top_networks=""
  if [ -n "$TUNNEL_NETWORK" ]; then
    app_networks=$'    networks:\n      - default\n      - tunnel\n'
    top_networks=$'\nnetworks:\n  tunnel:\n    name: '"${TUNNEL_NETWORK}"$'\n    external: true\n'
  fi
  cat >"$COMPOSE_FILE" <<EOF
# Written by deploy/install-ubuntu.sh; a re-run writes it again. Settings go in .env beside it.
name: torqvoice
services:
  app:
    image: \${TORQVOICE_IMAGE}
    container_name: torqvoice
    restart: unless-stopped
    env_file: .env
    environment:
      # By container name, not the service name "db": joined to a tunnel's network, the app also sees that stack's
      # services, and another stack's "db" would answer instead.
      DATABASE_URL: postgresql://torqvoice:\${POSTGRES_PASSWORD}@torqvoice-db:5432/torqvoice
    ports:
      # Loopback only: Caddy or the Cloudflare Tunnel in front is the way in, and the one that sets the client's
      # address. Docker publishes ports past the host firewall, so 0.0.0.0 here would put the app on the internet.
      - "127.0.0.1:\${TORQVOICE_PORT:-3000}:3000"
    volumes:
      - uploads:/app/data/uploads
      - backups:/app/data/backups
      # Files an import has downloaded and not loaded yet: without a volume, an upgrade in between loses them.
      - shopmonkey-staging:/app/data/shopmonkey-staging
    depends_on:
      db:
        condition: service_healthy
${app_networks}
  db:
    image: ${POSTGRES_IMAGE}
    container_name: torqvoice-db
    restart: unless-stopped
    environment:
      POSTGRES_USER: torqvoice
      POSTGRES_PASSWORD: \${POSTGRES_PASSWORD}
      POSTGRES_DB: torqvoice
    volumes:
      - postgres-data:/var/lib/postgresql/data
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U torqvoice"]
      interval: 5s
      timeout: 5s
      retries: 10

volumes:
  postgres-data:
  uploads:
  backups:
  shopmonkey-staging:
${top_networks}
EOF
}

write_helpers() {
  mkdir -p "$INSTALL_DIR/bin" "$INSTALL_DIR/db-dumps"
  chmod 700 "$INSTALL_DIR/db-dumps"
  cat >"$INSTALL_DIR/bin/backup-db.sh" <<EOF
#!/usr/bin/env bash
# A compressed dump of the Torqvoice database, 14 kept. Written by deploy/install-ubuntu.sh.
# Restore into an empty database: gunzip -c <dump> | docker compose exec -T db psql -U torqvoice torqvoice
set -euo pipefail
cd "${INSTALL_DIR}"
rm -f db-dumps/*.part
out="db-dumps/torqvoice-\$(date -u +%Y%m%dT%H%M%SZ).sql.gz"
docker compose exec -T db pg_dump -U torqvoice --no-owner torqvoice | gzip >"\$out.part"
mv "\$out.part" "\$out"
ls -1t db-dumps/torqvoice-*.sql.gz | tail -n +15 | xargs -r rm -f
EOF
  cat >"$INSTALL_DIR/bin/cleanup-status-reports.sh" <<EOF
#!/usr/bin/env bash
# Deletes expired status reports. Written by deploy/install-ubuntu.sh. The secret goes to curl on stdin, never argv.
set -euo pipefail
CRON_SECRET=\$(sed -n 's/^CRON_SECRET=//p' "${ENV_FILE}")
PORT=\$(sed -n 's/^TORQVOICE_PORT=//p' "${ENV_FILE}")
printf 'Authorization: Bearer %s\n' "\$CRON_SECRET" |
  curl -fsS --max-time 120 -X POST -H @- "http://127.0.0.1:\${PORT:-3000}/api/v1/cron/cleanup-status-reports"
echo
EOF
  chmod 700 "$INSTALL_DIR/bin/"*.sh
}

backup_before_upgrade() {
  if docker ps --format '{{.Names}}' | grep -qx torqvoice-db; then
    log "Dumping the database before the upgrade"
    "$INSTALL_DIR/bin/backup-db.sh"
    ls -1t "$INSTALL_DIR"/db-dumps/torqvoice-*.sql.gz | head -1 | sed 's/^/    /'
  fi
}

start_stack() {
  log "Starting the database and the app (migrations run as the app starts)"
  if ss -Htln "sport = :${APP_PORT}" 2>/dev/null | grep -q . &&
    ! docker ps --format '{{.Names}}' | grep -qx torqvoice; then
    die "port ${APP_PORT} is already in use on this server: pick a free one with --port"
  fi
  (cd "$INSTALL_DIR" && docker compose up -d --remove-orphans)
  local waited=0 status=""
  while [ "$waited" -lt 900 ]; do
    status=$(docker inspect -f '{{.State.Health.Status}}' torqvoice 2>/dev/null || echo missing)
    [ "$status" = "healthy" ] && break
    if [ "$status" = "missing" ] || [ "$(docker inspect -f '{{.State.Restarting}}' torqvoice 2>/dev/null)" = "true" ]; then
      docker logs --tail 50 torqvoice >&2 || true
      die "the app container is not running (its log is above)"
    fi
    sleep 5
    waited=$((waited + 5))
  done
  if [ "$status" != "healthy" ]; then
    docker logs --tail 50 torqvoice >&2 || true
    die "the app did not become healthy in 15 minutes (its log is above)"
  fi
  echo "    healthy"
  # Old images of this install, kept: the two newest, for a quick roll back with TORQVOICE_IMAGE in .env.
  docker image ls --format '{{.Repository}}:{{.Tag}} {{.CreatedAt}}' torqvoice-bl |
    sort -k2 -r | awk 'NR > 2 { print $1 }' | xargs -r docker image rm -f >/dev/null 2>&1 || true
}

configure_caddy() {
  log "Configuring Caddy"
  # Something else already serving the web (nginx, apache) would keep Caddy from starting: say so first.
  local busy
  busy=$(ss -Htlnp 2>/dev/null | awk '$4 ~ /:(80|443)$/ && !/"caddy"/ { print $4, $NF }' | sort -u)
  [ -z "$busy" ] || die "ports 80/443 are already in use, by: ${busy}. Stop that service (or move it behind Caddy) and run this again"
  apt-get install -y -q --no-remove caddy
  local caddyfile=/etc/caddy/Caddyfile site
  if [ -f "$caddyfile" ] && ! grep -q 'Managed by deploy/install-ubuntu.sh' "$caddyfile"; then
    cp "$caddyfile" "${caddyfile}.before-torqvoice"
    echo "    kept the previous Caddyfile as ${caddyfile}.before-torqvoice"
  fi
  if [ -n "$DOMAIN" ]; then site="$DOMAIN"; else site=":80"; fi
  {
    echo "# Managed by deploy/install-ubuntu.sh (Torqvoice); a re-run writes it again."
    if [ -n "$ACME_EMAIL" ]; then printf '{\n\temail %s\n}\n\n' "$ACME_EMAIL"; fi
    cat <<EOF
${site} {
	encode zstd gzip
	reverse_proxy 127.0.0.1:${APP_PORT} {
		# The app reads the client's address from X-Real-IP (API key allowlists, rate limits, the failed-login
		# lockout): always the address Caddy sees, never one a client sent.
		header_up X-Real-IP {remote_host}
		header_up -CF-Connecting-IP
	}
}
EOF
  } >"$caddyfile"
  caddy validate --config "$caddyfile" --adapter caddyfile >/dev/null
  systemctl enable caddy >/dev/null 2>&1
  systemctl reload caddy 2>/dev/null || systemctl restart caddy
}

configure_firewall() {
  [ "$FIREWALL" -eq 1 ] || return 0
  if [ "$PROXY_MODE" = "cloudflare-tunnel" ]; then
    log "Configuring the firewall (SSH only: the tunnel connects out)"
  else
    log "Configuring the firewall (SSH, HTTP, HTTPS)"
  fi
  # Every port sshd listens on, so a server whose SSH isn't on 22 doesn't lock its operator out.
  local port
  for port in $(ss -Htlnp 2>/dev/null | awk '/"sshd"/ { n = split($4, a, ":"); print a[n] }' | sort -u) 22; do
    ufw allow "${port}/tcp" >/dev/null
  done
  if [ "$PROXY_MODE" != "cloudflare-tunnel" ]; then
    ufw allow 80/tcp >/dev/null
    ufw allow 443/tcp >/dev/null
  fi
  ufw --force enable >/dev/null
}

install_timers() {
  log "Installing the scheduled jobs"
  cat >/etc/systemd/system/torqvoice-cleanup.service <<EOF
[Unit]
Description=Torqvoice: delete expired status reports
After=docker.service

[Service]
Type=oneshot
ExecStart=${INSTALL_DIR}/bin/cleanup-status-reports.sh
EOF
  cat >/etc/systemd/system/torqvoice-cleanup.timer <<'EOF'
[Unit]
Description=Torqvoice: daily clean-up of expired status reports

[Timer]
OnCalendar=*-*-* 03:30:00
RandomizedDelaySec=15m
Persistent=true

[Install]
WantedBy=timers.target
EOF
  systemctl daemon-reload
  systemctl enable --now torqvoice-cleanup.timer >/dev/null
  if [ "$BACKUPS" -eq 1 ]; then
    cat >/etc/systemd/system/torqvoice-db-backup.service <<EOF
[Unit]
Description=Torqvoice: dump the database
After=docker.service

[Service]
Type=oneshot
ExecStart=${INSTALL_DIR}/bin/backup-db.sh
EOF
    cat >/etc/systemd/system/torqvoice-db-backup.timer <<'EOF'
[Unit]
Description=Torqvoice: nightly database dump

[Timer]
OnCalendar=*-*-* 02:15:00
RandomizedDelaySec=15m
Persistent=true

[Install]
WantedBy=timers.target
EOF
    systemctl daemon-reload
    systemctl enable --now torqvoice-db-backup.timer >/dev/null
  fi
}

check_public_url() {
  [ -n "$DOMAIN" ] || return 0
  local i
  for i in 1 2 3 4 5 6; do
    if curl -fsS --max-time 10 -o /dev/null "https://${DOMAIN}/api/v1/health"; then
      echo "    https://${DOMAIN} answers"
      return 0
    fi
    sleep 10
  done
  if [ "$PROXY_MODE" = "cloudflare-tunnel" ]; then
    warn "https://${DOMAIN} doesn't answer yet: give the tunnel a public hostname for it (see below)."
  else
    warn "https://${DOMAIN} doesn't answer yet. Check that its DNS record points to this server and that ports 80 and 443 are open; Caddy retries the certificate on its own (journalctl -u caddy)."
  fi
}

tunnel_note() {
  [ "$PROXY_MODE" = "cloudflare-tunnel" ] || return 0
  local target="localhost:${APP_PORT}"
  [ -z "$TUNNEL_NETWORK" ] || target="torqvoice:3000"
  cat <<NOTE
Cloudflare Tunnel: give it the public hostname ${DOMAIN}, service type HTTP, URL ${target}
  - a tunnel managed in the dashboard: Zero Trust → Networks → Tunnels → your tunnel → Public hostnames → Add
  - a tunnel run from a config file: add, above the catch-all rule,
        - hostname: ${DOMAIN}
          service: http://${target}
    then: cloudflared tunnel route dns <tunnel> ${DOMAIN}, and restart cloudflared
  Cloudflare limits a request body to 100 MB on the Free and Pro plans: larger video uploads fail through it.
NOTE
  if [ -n "$TUNNEL_NETWORK" ]; then
    cat <<NOTE
  The app is attached to the Docker network ${TUNNEL_NETWORK}. A 'docker compose down' of the stack that owns it
  can't remove that network while the app is on it: use 'docker compose stop' there, or stop Torqvoice first.
NOTE
  fi
  echo
}

summary() {
  cat <<EOF

$(printf '\033[1;32m')Torqvoice (BlueLabel fork) is running$(printf '\033[0m') at ${APP_URL}
  commit ${COMMIT:-$IMAGE}, image ${IMAGE}

$(tunnel_note)
Next:
  1. Open ${APP_URL}/auth/sign-up now and create your account. The FIRST account to sign up becomes the
     platform administrator, and sign-up is open to anyone until you turn it off: do it straight away, then
     disable open registration in the admin settings.
  2. Set up outgoing email in the admin settings (SMTP), so invitations and password resets go out.
  3. Shopmonkey import: Settings → Integrations → Shopmonkey, with the shop's own API key.
     Public API keys: Settings → API keys.

Files:
  ${ENV_FILE}   secrets and settings (back it up somewhere safe, away from this server)
  ${COMPOSE_FILE}
  ${INSTALL_DIR}/db-dumps/   nightly database dumps, 14 kept (copy them off the server too)

Upgrade:   sudo ${SRC_DIR}/deploy/install-ubuntu.sh --ref <branch or tag>   (it remembers the rest)
Logs:      cd ${INSTALL_DIR} && docker compose logs -f app
Roll back: set TORQVOICE_IMAGE in ${ENV_FILE} to the previous image (docker image ls torqvoice-bl),
           then: cd ${INSTALL_DIR} && docker compose up -d   (a newer database migration stays applied)
EOF
  if [ -z "$DOMAIN" ]; then
    warn "no --domain: the app is on plain HTTP. Use it for a trial only; re-run with --domain for HTTPS."
  fi
}

main() {
  parse_args "$@"
  check_system
  load_saved_settings
  install_packages
  detect_tunnel_network
  fetch_source
  write_env
  write_helpers
  build_image
  backup_before_upgrade
  write_compose
  start_stack
  if [ "$PROXY_MODE" = "caddy" ]; then configure_caddy; fi
  configure_firewall
  install_timers
  check_public_url
  summary
}

# Run unless sourced (the functions can then be tried one by one).
if [ "${BASH_SOURCE[0]}" = "$0" ]; then main "$@"; fi
