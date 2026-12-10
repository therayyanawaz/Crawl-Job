#!/usr/bin/env bash
# ═══════════════════════════════════════════════════════════════════════════════
# Crawl-Job — Full Server Setup Script
# ═══════════════════════════════════════════════════════════════════════════════
#
# This script installs EVERY dependency required to run the crawl-job project
# on a fresh Ubuntu 22.04/24.04 server. Run it once after cloning the repo.
#
# Usage:
#   chmod +x scripts/setup-server.sh
#   sudo ./scripts/setup-server.sh
#
# What it installs:
#   1. System packages (build tools, libs needed by Playwright/Chromium)
#   2. Node.js at the exact version pinned by .nvmrc (official tarball)
#   3. npm project dependencies (npm ci)
#   4. Playwright browsers + OS-level deps (Chromium, Firefox, WebKit)
#   5. Creates required storage directories
#   6. Optional: systemd service file for production
#
# ═══════════════════════════════════════════════════════════════════════════════

set -euo pipefail

# ─── Colors ────────────────────────────────────────────────────────────────────
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
CYAN='\033[0;36m'
BOLD='\033[1m'
NC='\033[0m' # No Color

info()    { echo -e "${CYAN}[INFO]${NC}  $*"; }
success() { echo -e "${GREEN}[  OK]${NC}  $*"; }
warn()    { echo -e "${YELLOW}[WARN]${NC}  $*"; }
error()   { echo -e "${RED}[FAIL]${NC}  $*"; exit 1; }
step()    { echo -e "\n${BOLD}━━━ Step $1: $2 ━━━${NC}"; }

# ─── Pre-flight Checks ────────────────────────────────────────────────────────

if [[ $EUID -ne 0 ]]; then
    error "This script must be run as root (use: sudo ./scripts/setup-server.sh)"
fi

# Detect the actual user who called sudo (for non-root installs later)
REAL_USER="${SUDO_USER:-$(whoami)}"
REAL_HOME=$(eval echo "~${REAL_USER}")

# Detect project directory (script lives in <project>/scripts/)
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(dirname "$SCRIPT_DIR")"

info "Project directory: ${PROJECT_DIR}"
info "Running as root, real user: ${REAL_USER} (home: ${REAL_HOME})"
# Pin the exact Node version from .nvmrc: the same pin the Dockerfile,
# deploy/crawl-job.service and CI use. package.json engines is the floor
# (>=22.15.0); .nvmrc is the version this project is developed and
# deployed with. Fallback matches deploy/deploy.sh and deploy/setup.sh.
NODE_VERSION="$(tr -d ' \r\n' < "${PROJECT_DIR}/.nvmrc" 2>/dev/null || echo "v22.23.1")"
NODE_MAJOR_VERSION="${NODE_VERSION#v}"
NODE_MAJOR_VERSION="${NODE_MAJOR_VERSION%%.*}"
info "Pinned Node.js version (.nvmrc): ${NODE_VERSION}"

# Detect Ubuntu version
if [[ -f /etc/os-release ]]; then
    . /etc/os-release
    info "OS detected: ${PRETTY_NAME}"
else
    warn "Could not detect OS version. Proceeding anyway..."
fi

# ═══════════════════════════════════════════════════════════════════════════════
# STEP 1: System packages
# ═══════════════════════════════════════════════════════════════════════════════
step 1 "Installing system packages & build tools"

export DEBIAN_FRONTEND=noninteractive

apt-get update -qq

# Core build tools + libraries
apt-get install -y --no-install-recommends \
    curl \
    wget \
    gnupg \
    ca-certificates \
    apt-transport-https \
    software-properties-common \
    build-essential \
    git \
    unzip \
    tar \
    gzip \
    rsync \
    jq \
    xz-utils \
    lsb-release \
    postgresql \
    postgresql-contrib \
    libpq-dev \
    || error "Failed to install core system packages (including PostgreSQL)"

success "Core system packages installed."

# ═══════════════════════════════════════════════════════════════════════════════
# STEP 2: Playwright OS-level dependencies (Chromium/headless browser libs)
# ═══════════════════════════════════════════════════════════════════════════════
step 2 "Installing Playwright/Chromium system dependencies"

# These are ALL the shared libraries that Chromium, Firefox, and WebKit need.
# Playwright's own `npx playwright install-deps` does the same thing, but we
# install them explicitly here so the script is fully self-contained.
apt-get install -y --no-install-recommends \
    libasound2t64 \
    libatk-bridge2.0-0 \
    libatk1.0-0 \
    libatspi2.0-0 \
    libcairo2 \
    libcups2 \
    libdbus-1-3 \
    libdrm2 \
    libgbm1 \
    libglib2.0-0 \
    libgtk-3-0 \
    libnspr4 \
    libnss3 \
    libpango-1.0-0 \
    libpangocairo-1.0-0 \
    libx11-6 \
    libx11-xcb1 \
    libxcb1 \
    libxcomposite1 \
    libxdamage1 \
    libxext6 \
    libxfixes3 \
    libxrandr2 \
    libxshmfence1 \
    libxkbcommon0 \
    libwayland-client0 \
    libwayland-server0 \
    fonts-liberation \
    fonts-noto-color-emoji \
    xdg-utils \
    xvfb \
    2>/dev/null || {
    # Fallback: some package names differ across Ubuntu versions
    warn "Some Playwright dep packages may have different names on this OS version."
    warn "Will rely on 'npx playwright install-deps' as fallback (see Step 5)."
}

success "Playwright system dependencies installed."

# ═══════════════════════════════════════════════════════════════════════════════
# STEP 3: PostgreSQL Database & User Setup
# ═══════════════════════════════════════════════════════════════════════════════
step 3 "Configuring PostgreSQL"

# Start PG if not running
systemctl start postgresql
systemctl enable postgresql

extract_env_value() {
    local key="$1"
    local file="$2"
    if [[ ! -f "$file" ]]; then
        echo ""
        return
    fi
    grep "^${key}=" "$file" | tail -n 1 | cut -d'=' -f2- | tr -d '"' | tr -d "'" || true
}

# Required DB settings: read from environment first, then .env aliases.
DB_HOST="${DB_HOST:-$(extract_env_value "DB_HOST" "${PROJECT_DIR}/.env")}"
DB_PORT="${DB_PORT:-$(extract_env_value "DB_PORT" "${PROJECT_DIR}/.env")}"
DB_NAME="${DB_NAME:-$(extract_env_value "DB_NAME" "${PROJECT_DIR}/.env")}"
DB_USER="${DB_USER:-$(extract_env_value "DB_USER" "${PROJECT_DIR}/.env")}"
DB_PASS="${DB_PASSWORD:-$(extract_env_value "DB_PASSWORD" "${PROJECT_DIR}/.env")}"

if [[ -z "${DB_HOST}" ]]; then DB_HOST="$(extract_env_value "PGHOST" "${PROJECT_DIR}/.env")"; fi
if [[ -z "${DB_PORT}" ]]; then DB_PORT="$(extract_env_value "PGPORT" "${PROJECT_DIR}/.env")"; fi
if [[ -z "${DB_NAME}" ]]; then DB_NAME="$(extract_env_value "PGDATABASE" "${PROJECT_DIR}/.env")"; fi
if [[ -z "${DB_USER}" ]]; then DB_USER="$(extract_env_value "PGUSER" "${PROJECT_DIR}/.env")"; fi
if [[ -z "${DB_PASS}" ]]; then DB_PASS="$(extract_env_value "PGPASSWORD" "${PROJECT_DIR}/.env")"; fi

MISSING_VARS=()
[[ -z "${DB_HOST}" ]] && MISSING_VARS+=("DB_HOST")
[[ -z "${DB_PORT}" ]] && MISSING_VARS+=("DB_PORT")
[[ -z "${DB_NAME}" ]] && MISSING_VARS+=("DB_NAME")
[[ -z "${DB_USER}" ]] && MISSING_VARS+=("DB_USER")
[[ -z "${DB_PASS}" ]] && MISSING_VARS+=("DB_PASSWORD")
if [[ ${#MISSING_VARS[@]} -gt 0 ]]; then
    error "Missing required DB vars: ${MISSING_VARS[*]}. Set environment vars or add them to ${PROJECT_DIR}/.env"
fi

if [[ "${DB_HOST}" != "localhost" && "${DB_HOST}" != "127.0.0.1" ]]; then
    error "scripts/setup-server.sh provisions local PostgreSQL only. Use DB_HOST=localhost (or 127.0.0.1)."
fi

info "Setting up database ${DB_NAME} on ${DB_HOST}:${DB_PORT} for user: ${DB_USER}"

# 1. Create User if not exists
sudo -u postgres psql -h "${DB_HOST}" -p "${DB_PORT}" -tAc "SELECT 1 FROM pg_roles WHERE rolname='${DB_USER}'" | grep -q 1 || \
    sudo -u postgres psql -h "${DB_HOST}" -p "${DB_PORT}" -c "CREATE USER ${DB_USER} WITH PASSWORD '${DB_PASS}';"

# 2. Create Database if not exists
sudo -u postgres psql -h "${DB_HOST}" -p "${DB_PORT}" -lqt | cut -d \| -f 1 | grep -qw "${DB_NAME}" || \
    sudo -u postgres psql -h "${DB_HOST}" -p "${DB_PORT}" -c "CREATE DATABASE ${DB_NAME} OWNER ${DB_USER};"

# 3. Grant privileges
sudo -u postgres psql -h "${DB_HOST}" -p "${DB_PORT}" -c "GRANT ALL PRIVILEGES ON DATABASE ${DB_NAME} TO ${DB_USER};"
sudo -u postgres psql -h "${DB_HOST}" -p "${DB_PORT}" -d "${DB_NAME}" -c "GRANT ALL ON SCHEMA public TO ${DB_USER};"

success "PostgreSQL configured."

# ═══════════════════════════════════════════════════════════════════════════════
# STEP 4: Node.js at the exact version pinned by .nvmrc
# ═══════════════════════════════════════════════════════════════════════════════
step 4 "Installing Node.js ${NODE_VERSION} (pinned by .nvmrc)"

NODE_ARCH="$(uname -m)"
case "$NODE_ARCH" in
    x86_64) NODE_ARCH=x64 ;;
    aarch64|arm64) NODE_ARCH=arm64 ;;
    *) error "Unsupported machine architecture: $NODE_ARCH" ;;
esac
VERSIONED_NODE_DIR="/usr/local/lib/node-${NODE_VERSION}-linux-${NODE_ARCH}"

# Reuse Node only on an exact match. Another 22.x would run the code
# (engines floor is >=22.15.0) but would not be the one version the
# image, the unit and CI pin.
EXISTING_NODE_VERSION="$(node --version 2>/dev/null || echo "")"
if [[ -n "$EXISTING_NODE_VERSION" ]]; then
    info "Existing Node.js version: ${EXISTING_NODE_VERSION}"
fi

if [[ "$EXISTING_NODE_VERSION" == "${NODE_VERSION}" ]]; then
    success "Node.js ${NODE_VERSION} already installed. Skipping."
else
    info "Installing Node.js ${NODE_VERSION} from nodejs.org..."
    NODE_TARBALL="node-${NODE_VERSION}-linux-${NODE_ARCH}.tar.xz"
    NODE_TMPDIR="$(mktemp -d)"
    curl -fsSL "https://nodejs.org/dist/${NODE_VERSION}/${NODE_TARBALL}" -o "${NODE_TMPDIR}/${NODE_TARBALL}" \
        || error "Download of ${NODE_TARBALL} failed"
    curl -fsSL "https://nodejs.org/dist/${NODE_VERSION}/SHASUMS256.txt" -o "${NODE_TMPDIR}/SHASUMS256.txt" \
        || error "Download of SHASUMS256.txt failed"
    (cd "${NODE_TMPDIR}" && grep " ${NODE_TARBALL}$" SHASUMS256.txt | sha256sum -c -) \
        || error "Checksum mismatch for ${NODE_TARBALL}; refusing to install it"
    tar -xJf "${NODE_TMPDIR}/${NODE_TARBALL}" -C /usr/local/lib/ \
        || error "Extraction of ${NODE_TARBALL} failed"
    rm -rf "${NODE_TMPDIR}"
    for node_bin in node npm npx corepack; do
        ln -sfn "${VERSIONED_NODE_DIR}/bin/${node_bin}" "/usr/local/bin/${node_bin}"
    done
    hash -r
    success "Node.js $(node --version) installed to ${VERSIONED_NODE_DIR}"
fi

if [[ "$(node --version)" != "${NODE_VERSION}" ]]; then
    error "Node is $(node --version), expected the pinned ${NODE_VERSION}. Refusing to continue with the wrong runtime."
fi

info "npm version: $(npm --version)"

# ═══════════════════════════════════════════════════════════════════════════════
# STEP 5: Project npm dependencies
# ═══════════════════════════════════════════════════════════════════════════════
step 5 "Installing project npm dependencies"

cd "$PROJECT_DIR"

# Use npm ci for reproducible installs if lockfile exists, else npm install
if [[ -f package-lock.json ]]; then
    info "Found package-lock.json — running npm ci for reproducible install..."
    sudo -u "$REAL_USER" npm ci --prefer-offline 2>&1 || {
        warn "npm ci failed, falling back to npm install..."
        sudo -u "$REAL_USER" npm install 2>&1 || error "npm install failed"
    }
else
    info "No lockfile found — running npm install..."
    sudo -u "$REAL_USER" npm install 2>&1 || error "npm install failed"
fi

success "npm dependencies installed."

# ═══════════════════════════════════════════════════════════════════════════════
# STEP 6: Playwright browsers
# ═══════════════════════════════════════════════════════════════════════════════
step 6 "Installing Playwright browsers"

# Install OS-level deps via Playwright's own detection (catches anything we missed)
npx playwright install-deps 2>&1 || warn "playwright install-deps had warnings (non-fatal)"

# Download browser binaries as the real user (they go to ~/.cache/ms-playwright/)
sudo -u "$REAL_USER" npx playwright install 2>&1 || error "Failed to install Playwright browsers"

success "Playwright browsers installed to ${REAL_HOME}/.cache/ms-playwright/"

# ═══════════════════════════════════════════════════════════════════════════════
# STEP 7: Create required directories
# ═══════════════════════════════════════════════════════════════════════════════
step 7 "Creating project storage directories"

STORAGE_DIRS=(
    "${PROJECT_DIR}/storage"
    "${PROJECT_DIR}/storage/datasets"
    "${PROJECT_DIR}/storage/key_value_stores"
    "${PROJECT_DIR}/storage/request_queues"
    "${PROJECT_DIR}/storage/archives"
    "${PROJECT_DIR}/storage/dedup"
)

for dir in "${STORAGE_DIRS[@]}"; do
    mkdir -p "$dir"
    chown "$REAL_USER":"$REAL_USER" "$dir"
done

success "Storage directories created."

# ═══════════════════════════════════════════════════════════════════════════════
# STEP 8: Create .env file if missing
# ═══════════════════════════════════════════════════════════════════════════════
step 8 "Checking .env configuration"

ENV_FILE="${PROJECT_DIR}/.env"
if [[ ! -f "$ENV_FILE" ]]; then
    info "Creating default .env file..."
    cat > "$ENV_FILE" << 'ENVEOF'
# ─── Crawl-Job Configuration ────────────────────────────────────────────────
# Uncomment and modify as needed.

# Logging level: DEBUG, INFO, WARNING, ERROR
# CRAWLEE_LOG_LEVEL=INFO

# Maximum concurrent browser pages
# CRAWLEE_MAX_CONCURRENCY=6

# Memory limit in MB (useful for constrained servers)
# CRAWLEE_MEMORY_MBYTES=2048

# Proxy configuration
# PROXY_URLS=http://user:pass@proxy1:8080,http://user:pass@proxy2:8080
# PROXY_MIN_COUNT=5
# PROXY_REFRESH_INTERVAL_MINUTES=15

# Rate limiting (set to 'false' to disable)
# ENABLE_DOMAIN_RATE_LIMITING=true

# Health check interval in ms (default: 5min)
# HEALTH_CHECK_INTERVAL_MS=300000

# Alert webhook (Slack, Discord, etc.) — leave empty to disable alerts
# ALERT_WEBHOOK_URL=

# Cloud upload (S3-compatible) — for archive uploads
# S3_BUCKET=
# S3_REGION=
# AWS_ACCESS_KEY_ID=
# AWS_SECRET_ACCESS_KEY=
ENVEOF
    chown "$REAL_USER":"$REAL_USER" "$ENV_FILE"
    success "Default .env created at ${ENV_FILE}"
else
    success ".env already exists. Skipping."
fi

# ═══════════════════════════════════════════════════════════════════════════════
# STEP 9: Optional systemd service
# ═══════════════════════════════════════════════════════════════════════════════
step 9 "Setting up systemd service (optional)"

SERVICE_FILE="/etc/systemd/system/crawl-job.service"
if [[ ! -f "$SERVICE_FILE" ]]; then
    # Reuse the checked-in unit instead of keeping a second copy here.
    # deploy/crawl-job.service is the unit the image, the timer,
    # deploy.sh and `npm run deploy:check` agree on: it runs the
    # compiled dist/main.js, guards every start with the preflight
    # probe and probes health after start. A copy kept in this script
    # had drifted to running the sources with tsx and a system Node
    # path, so the two deployment paths installed different services.
    #
    # Only the facts that differ on this bootstrap path are translated:
    #   - service user/group: crawl-job -> the user who ran sudo
    #   - project path:       /opt/crawl-job -> the detected PROJECT_DIR
    #   - env file:           /etc/crawl-job/env -> this project's .env
    #                         (created in Step 8; optional, "-")
    #   - Node bin directory: the crawl-job user's nvm path for the
    #     pinned version -> the bin directory of the exact Node
    #     version installed in Step 4, which is what pins the unit
    #     to the version .nvmrc pins.
    if [[ "$(node --version)" != "${NODE_VERSION}" ]]; then
        error "Node $(node --version) does not match the pinned ${NODE_VERSION}; refusing to write a unit for the wrong runtime."
    fi
    NODE_BIN_DIR="$(dirname "$(command -v node)")"
    VERSIONED_NODE_BIN="/usr/local/lib/node-${NODE_VERSION}-linux-${NODE_ARCH}/bin"
    if [[ -x "${VERSIONED_NODE_BIN}/node" ]]; then
        NODE_BIN_DIR="${VERSIONED_NODE_BIN}"
    fi
    cp "${PROJECT_DIR}/deploy/crawl-job.service" "$SERVICE_FILE"
    sed -i \
        -e "s|^User=crawl-job$|User=${REAL_USER}|" \
        -e "s|^Group=crawl-job$|Group=${REAL_USER}|" \
        -e "s|/opt/crawl-job|${PROJECT_DIR}|g" \
        -e "s|EnvironmentFile=/etc/crawl-job/env|EnvironmentFile=-${PROJECT_DIR}/.env|" \
        -e "s|/home/crawl-job/.nvm/versions/node/${NODE_VERSION}/bin|${NODE_BIN_DIR}|g" \
        "$SERVICE_FILE"

    systemctl daemon-reload
    success "systemd service created at ${SERVICE_FILE}"
    info "  Start:   sudo systemctl start crawl-job"
    info "  Enable:  sudo systemctl enable crawl-job"
    info "  Logs:    journalctl -u crawl-job -f"
else
    success "systemd service already exists. Skipping."
fi

# ═══════════════════════════════════════════════════════════════════════════════
# STEP 10: Verification
# ═══════════════════════════════════════════════════════════════════════════════
step 10 "Verifying installation"

echo ""
PASS=true

# Check Node
if command -v node &>/dev/null; then
    success "Node.js:    $(node --version)"
    if [[ "$(node --version)" != "${NODE_VERSION}" ]]; then
        warn "Node.js:    $(node --version) does not match the pinned ${NODE_VERSION}"
        PASS=false
    fi
else
    error "Node.js not found!"
    PASS=false
fi

# Check npm
if command -v npm &>/dev/null; then
    success "npm:        $(npm --version)"
else
    error "npm not found!"
    PASS=false
fi

# Check tsx
if [[ -f "${PROJECT_DIR}/node_modules/.bin/tsx" ]]; then
    success "tsx:        installed"
else
    warn "tsx not found in node_modules (may cause issues)"
    PASS=false
fi

# Check Playwright browsers
PW_CACHE="${REAL_HOME}/.cache/ms-playwright"
if [[ -d "$PW_CACHE" ]] && [[ $(find "$PW_CACHE" -maxdepth 1 -type d | wc -l) -gt 1 ]]; then
    BROWSER_COUNT=$(find "$PW_CACHE" -maxdepth 1 -type d | tail -n +2 | wc -l)
    success "Playwright: ${BROWSER_COUNT} browser(s) installed in ${PW_CACHE}"
else
    error "Playwright browsers not found in ${PW_CACHE}"
    PASS=false
fi

# Check node_modules
if [[ -d "${PROJECT_DIR}/node_modules/crawlee" ]]; then
    success "crawlee:    installed"
else
    error "crawlee not found in node_modules"
    PASS=false
fi

if [[ -d "${PROJECT_DIR}/node_modules/playwright" ]]; then
    success "playwright: installed"
else
    error "playwright npm package not found"
    PASS=false
fi

# Check storage dirs
if [[ -d "${PROJECT_DIR}/storage" ]]; then
    success "storage/:   exists"
else
    error "storage/ directory missing"
    PASS=false
fi

echo ""
echo -e "${BOLD}═══════════════════════════════════════════════════════════════════${NC}"
if $PASS; then
    echo -e "${GREEN}${BOLD}  ✅ All checks passed! Your server is ready.${NC}"
    echo ""
    echo -e "  ${CYAN}Run manually:${NC}"
    echo -e "    cd ${PROJECT_DIR}"
    echo -e "    npm start -- --verbose"
    echo ""
    echo -e "  ${CYAN}Run as a service:${NC}"
    echo -e "    sudo systemctl start crawl-job"
    echo -e "    sudo systemctl enable crawl-job    # auto-start on boot"
    echo -e "    journalctl -u crawl-job -f          # tail logs"
else
    echo -e "${RED}${BOLD}  ⚠️  Some checks failed. Review the output above.${NC}"
fi
echo -e "${BOLD}═══════════════════════════════════════════════════════════════════${NC}"
echo ""
