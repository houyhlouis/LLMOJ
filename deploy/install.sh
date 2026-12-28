#!/usr/bin/env bash
# Install one local instance. Do not enable shell tracing: this script handles secrets.
set -Eeuo pipefail
umask 0077

SOURCE_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
PYTHON=/usr/bin/python3
PROJECT_ROOT=/opt/LLMOJ
PUBLIC_PORT=80
PUBLIC_ORIGIN=
LISTEN_ADDRESS=0.0.0.0
INSTALL_ROLE=all
SITE_NAME=LLMOJ
export LLMOJ_INSTALL_LANG="${LLMOJ_INSTALL_LANG:-en}"
DOCKER_SOURCE=https://download.docker.com
TUNA_DOCKER_SOURCE=https://mirrors.tuna.tsinghua.edu.cn/docker-ce
NODE_MIRROR=
GO_MIRROR=
if [[ "$LLMOJ_INSTALL_LANG" == zh-CN ]]; then
    DOCKER_SOURCE="$TUNA_DOCKER_SOURCE"
    NODE_MIRROR=https://mirrors.tuna.tsinghua.edu.cn/nodejs-release
    GO_MIRROR=https://mirrors.aliyun.com/golang
    RUST_MIRROR=https://mirrors.ustc.edu.cn/rust-static/dist
    # pnpm 11 reads its own registry setting. Keep both local to this installation.
    export npm_config_registry=https://registry.npmmirror.com
    export pnpm_config_registry="$npm_config_registry"
    export GOPROXY=https://goproxy.cn,direct
fi
DOCKER_MIRRORS=
DOCKER_SOURCE_GIVEN=0
DOCKER_MIRRORS_GIVEN=0
source "$SOURCE_ROOT/deploy/install-messages.sh"
JUDGE_SLOTS=0
JUDGE_SLOTS_GIVEN=0
INTERACTIVE=auto
PORT_GIVEN=0
ORIGIN_GIVEN=0
LISTEN_GIVEN=0
ROLE_GIVEN=0
PREFIX_GIVEN=0
NAME_GIVEN=0
MODE=install
STEP=arguments
POLICY_CREATED=0
ROLLBACK_STARTED=0
INSTALL_SUCCESS=0
MOUNT_UNITS=()
NEW_DEFAULT_UNITS=()
SERVICE_UNITS=(libreoj-judge.service libreoj-nginx.service libreoj-backend.service libreoj-minio.service libreoj-redis.service libreoj-mariadb.service)

usage() {
    if [[ "$LLMOJ_INSTALL_LANG" == zh-CN ]]; then
        cat <<'USAGE_ZH'
用法：sudo bash deploy/install.zh-CN.sh [--prefix /opt/LLMOJ] [--port 80]
      [--listen 0.0.0.0|127.0.0.1] [--public-url https://oj.example.com]
      [--site-name LLMOJ] [--role all|web] [--judge-slots N]
      [--docker-source https://mirrors.tuna.tsinghua.edu.cn/docker-ce] [--docker-mirrors HTTPS镜像源]
      [--yes | --interactive] [--check | --plan]
Ubuntu 24.04 / 26.04（amd64 或 arm64）、systemd >=254、cgroup v2；每台服务器一个实例。
终端安装会询问选项和评测实例数；默认与最大值均为 CPU 数减 1、内存 MiB/256 向下取整、511 的最小值。
本机评测至少需要 2 个有效逻辑 CPU 和 256 MiB 有效内存；不额外预留内存。
--judge-slots N 显式选择；0 为自动。--yes 使用提供的参数和默认值。
默认公网 HTTP 80 端口；内部服务仅回环监听。防火墙和 TLS 需单独配置。
Docker 源仅在需要构建 rootfs 时使用。修改镜像加速源会重启 Docker。
--check 只检查环境，--plan 只显示流程；均不安装或启动服务。
成功后输出全权限 admin 的随机密码，私有凭据保存在 config/。
USAGE_ZH
        return
    fi
    cat <<'USAGE'
Usage: sudo bash deploy/install.sh [--prefix /opt/LLMOJ] [--port 80]
       [--listen 0.0.0.0|127.0.0.1] [--public-url https://oj.example.com]
       [--site-name LLMOJ] [--role all|web] [--judge-slots N]
       [--docker-source https://download.docker.com] [--docker-mirrors https://mirror.example.com]
       [--yes | --interactive] [--check | --plan]
Ubuntu 24.04 / 26.04 on amd64 or arm64, systemd >=254, cgroup v2; one instance per server.
--check: read-only environment/resource/port checks; does not install anything.
--plan:  read-only list of installation steps; does not install anything.
Private credentials stay under config/. The admin password is printed after success.
Interactive installs ask for judge slots; default/maximum is min(effective CPUs-1, RAM MiB//256, 511).
Local judging needs at least 2 effective logical CPUs and 256 MiB effective RAM; no extra RAM is reserved.
--judge-slots N selects a count; 0 means automatic. --yes uses supplied/default options.
Nginx defaults to public HTTP on port 80. Internal services remain loopback-only.
The installer does not change firewall rules or configure TLS certificates.
See deploy/INSTALL.md for SSH tunneling, reverse proxies and restart instructions.
USAGE
}

die() { printf '%s\n' "$(translate "$*")" >&2; exit 1; }
while (($#)); do
    case "$1" in
        --prefix|--port|--public-url|--listen|--role|--site-name|--judge-slots|--docker-source|--docker-mirrors)
            (($# >= 2)) && [[ "$2" != --* ]] || die "Missing value for $1"
            case "$1" in
                --prefix) PROJECT_ROOT="$2"; PREFIX_GIVEN=1 ;;
                --port) PUBLIC_PORT="$2"; PORT_GIVEN=1 ;;
                --public-url) PUBLIC_ORIGIN="${2%/}"; ORIGIN_GIVEN=1 ;;
                --listen) LISTEN_ADDRESS="$2"; LISTEN_GIVEN=1 ;;
                --role) INSTALL_ROLE="$2"; ROLE_GIVEN=1 ;;
                --site-name) SITE_NAME="$2"; NAME_GIVEN=1 ;;
                --judge-slots) JUDGE_SLOTS="$2"; JUDGE_SLOTS_GIVEN=1 ;;
                --docker-source) DOCKER_SOURCE="${2%/}"; DOCKER_SOURCE_GIVEN=1 ;;
                --docker-mirrors) DOCKER_MIRRORS="$2"; DOCKER_MIRRORS_GIVEN=1 ;;
            esac
            shift 2 ;;
        --check) MODE=check; shift ;;
        --plan) MODE=plan; shift ;;
        --help|-h) usage; exit 0 ;;
        --yes|--non-interactive) INTERACTIVE=no; shift ;;
        --interactive) INTERACTIVE=yes; shift ;;
        *) die "Unknown argument: $1" ;;
    esac
done
ask() {
    local destination=$1 prompt=$2 default=$3 answer
    read -r -p "$(translate "$prompt") [$default]: " answer || die "Input ended; use --yes for non-interactive installation"
    printf -v "$destination" '%s' "${answer:-$default}"
}
ask_judge_slots() {
    local capacity default maximum answer
    if [[ -e "$PROJECT_ROOT/config/judge.yaml" || -L "$PROJECT_ROOT/config/judge.yaml" ]]; then
        # A retry keeps the existing YAML and historical automatic (0) option.
        # Explicit original --judge-slots values already bypass this function.
        say 'Existing judge.yaml is retained; retry with the original installation options. Use resize-judge.sh to change capacity.\n'
        return
    fi
    capacity="$("$PYTHON" "$SOURCE_ROOT/deploy/judge_capacity.py" --json)" || die "Cannot determine judge capacity"
    read -r default maximum < <("$PYTHON" -c 'import json,sys; c=json.loads(sys.argv[1]); print(c["default_slots"],c["maximum_slots"])' "$capacity")
    say 'Judge slots: automatic CPU-1 default %s; current CPU/RAM maximum %s (256 MiB per slot).\n' "$default" "$maximum"
    (( maximum > 0 )) || die "Local judging needs at least 2 effective logical CPUs and 256 MiB effective RAM; use --role web or increase resources"
    while true; do
        read -r -p "$(translate 'Judge execution slots (Enter or 0 = automatic)') [$default]: " answer || die "Input ended; use --yes for non-interactive installation"
        # Keep the historical 0 metadata value for automatic selection, so an
        # installation retry does not become incompatible with its initial state.
        JUDGE_SLOTS="${answer:-0}"
        if [[ "$JUDGE_SLOTS" =~ ^[0-9]{1,6}$ ]]; then
            JUDGE_SLOTS=$((10#$JUDGE_SLOTS))
            if "$PYTHON" "$SOURCE_ROOT/deploy/judge_capacity.py" --slots "$([[ "$JUDGE_SLOTS" == 0 ]] && printf '%s' "$default" || printf '%s' "$JUDGE_SLOTS")" >/dev/null; then
                return
            fi
        else
            say 'Enter a positive integer, or 0 for automatic.\n'
        fi
    done
}
if [[ "$MODE" == install && ( "$INTERACTIVE" == yes || ( "$INTERACTIVE" == auto && -t 0 ) ) ]]; then
    [[ -t 0 ]] || die "Interactive installation needs a terminal; download the script to a file and run it"
    say '\nLLMOJ installation options (press Enter to keep defaults)\n'
    if [[ "$ROLE_GIVEN" == 0 ]]; then
        ask INSTALL_ROLE 'Installation: all = website + local judge; web = website only' "$INSTALL_ROLE"
    fi
    if [[ "$LISTEN_GIVEN" == 0 ]]; then
        ask LISTEN_ADDRESS 'Website listener: 0.0.0.0 = public; 127.0.0.1 = local only' "$LISTEN_ADDRESS"
    fi
    [[ "$PORT_GIVEN" == 1 ]] || ask PUBLIC_PORT 'HTTP port (80 needs no port suffix in the browser)' "$PUBLIC_PORT"
    [[ "$PREFIX_GIVEN" == 1 ]] || ask PROJECT_ROOT 'Installation directory' "$PROJECT_ROOT"
    [[ "$NAME_GIVEN" == 1 ]] || ask SITE_NAME 'Website name' "$SITE_NAME"
    INTERACTIVE=yes
fi
[[ "$PROJECT_ROOT" =~ ^/[A-Za-z0-9_./-]+$ ]] || die "Use an absolute prefix without spaces or special characters"
PROJECT_ROOT="$(realpath -m "$PROJECT_ROOT")"
case "$PROJECT_ROOT" in /|/opt|/srv|/usr|/etc|/var|/home|/root|/tmp|/run|/bin|/sbin) die "Choose a dedicated project directory" ;; esac
# Older Chinese installations recorded the official Docker source. Preserve the
# recorded default on retries without accepting an arbitrary URL from disk.
if [[ "$DOCKER_SOURCE_GIVEN" == 0 && -r "$PROJECT_ROOT/config/install-state.json" ]]; then
    DOCKER_SOURCE="$("$PYTHON" "$SOURCE_ROOT/deploy/docker-support.py" --source "$DOCKER_SOURCE" \
        --retry-state "$PROJECT_ROOT/config/install-state.json")"
fi
if [[ "$MODE" == install && "$INTERACTIVE" == yes && "$INSTALL_ROLE" == all ]]; then
    [[ "$JUDGE_SLOTS_GIVEN" == 1 ]] || ask_judge_slots
    [[ "$DOCKER_SOURCE_GIVEN" == 1 ]] || ask DOCKER_SOURCE 'Docker package source base URL (HTTPS)' "$DOCKER_SOURCE"
    [[ "$DOCKER_MIRRORS_GIVEN" == 1 ]] || ask DOCKER_MIRRORS 'Docker Hub mirrors (comma-separated HTTPS URLs; blank keeps Docker defaults; changes restart Docker)' "$DOCKER_MIRRORS"
fi
DOCKER_SOURCE="${DOCKER_SOURCE%/}"
# amd64 (x86-64) or arm64 (AArch64); the preflight refuses any other. Selects the Node.js and Go downloads and the
# sandbox rootfs recipe (deploy/sandbox/build.sh).
case "$(uname -m)" in
    x86_64) ARCHITECTURE=amd64; NODE_PLATFORM=linux-x64 ;;
    aarch64) ARCHITECTURE=arm64; NODE_PLATFORM=linux-arm64 ;;
    *) ARCHITECTURE="$(uname -m)"; NODE_PLATFORM= ;;
esac
"$PYTHON" "$SOURCE_ROOT/deploy/docker-support.py" --source "$DOCKER_SOURCE" --mirrors "$DOCKER_MIRRORS"
[[ "$PUBLIC_PORT" =~ ^[0-9]{1,5}$ ]] || die "Invalid public port"
PUBLIC_PORT=$((10#$PUBLIC_PORT))
if [[ -z "$PUBLIC_ORIGIN" ]]; then
    SITE_HOST=127.0.0.1
    if [[ "$LISTEN_ADDRESS" == 0.0.0.0 ]]; then
        SITE_HOST="$(hostname -I | awk '{ for (i=1;i<=NF;i++) if ($i ~ /^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$/) { print $i; exit } }')"
        SITE_HOST="${SITE_HOST:-127.0.0.1}"
    fi
    if [[ "$MODE" == install && "$ORIGIN_GIVEN" == 0 && "$INTERACTIVE" == yes ]]; then
        ask SITE_HOST 'Browser hostname/IP (behind NAT, enter the real public IP or domain)' "$SITE_HOST"
    fi
    PUBLIC_ORIGIN="http://$SITE_HOST"
    [[ "$PUBLIC_PORT" == 80 ]] || PUBLIC_ORIGIN+=":$PUBLIC_PORT"
fi
SUPPORT=("$PYTHON" "$SOURCE_ROOT/deploy/install-support.py")
SUPPORT_ARGS=(--root "$PROJECT_ROOT" --origin "$PUBLIC_ORIGIN" --port "$PUBLIC_PORT"
    --listen "$LISTEN_ADDRESS" --role "$INSTALL_ROLE" --site-name "$SITE_NAME" --judge-slots "$JUDGE_SLOTS"
    --docker-source "$DOCKER_SOURCE" --docker-mirrors "$DOCKER_MIRRORS")
"${SUPPORT[@]}" validate "${SUPPORT_ARGS[@]}"
if [[ "$MODE" == plan ]]; then
    say 'Directory: %s\nSite origin: %s\nListen address: %s:%s\nRole: %s\nSite name: %s\n' "$PROJECT_ROOT" "$PUBLIC_ORIGIN" "$LISTEN_ADDRESS" "$PUBLIC_PORT" "$INSTALL_ROLE" "$SITE_NAME"
    say 'Docker package source: %s/linux/ubuntu\nDocker Hub mirrors: %s\n' "$DOCKER_SOURCE" "${DOCKER_MIRRORS:-$(translate 'official/default')}"
    if [[ "$LLMOJ_INSTALL_LANG" == zh-CN ]]; then
        printf 'Node.js: %s\nnpm/pnpm: %s\nGo: %s\nGOPROXY: %s\n' \
            "$NODE_MIRROR" "$pnpm_config_registry" "$GO_MIRROR" "$GOPROXY"
        if [[ "$INSTALL_ROLE" == all && -z "${EXPERIMENTAL_BUILDKIT_SOURCE_POLICY:-}" ]]; then
            printf 'Rust: %s\n' "$RUST_MIRROR"
        fi
    fi
    say 'Architecture: %s\n' "$ARCHITECTURE"
    if [[ "$INSTALL_ROLE" == all ]]; then
        "$PYTHON" "$SOURCE_ROOT/deploy/judge_capacity.py"
        say 'Requested judge slots: %s (0 = automatic; existing judge.yaml is retained).\n' "$JUDGE_SLOTS"
    fi
    if [[ "$LLMOJ_INSTALL_LANG" == zh-CN ]]; then
        cat <<'PLAN_ZH'
1. 检查 Ubuntu、systemd/cgroup v2、资源、端口和已有实例。
2. 安装系统依赖，下载本机架构（amd64/arm64）校验过的 Node / Go，构建固定 MinIO 源码。
3. 安装锁定依赖，编译后端与前端；all 模式还构建原生沙盒。
4. all 模式：按所选 Docker 源构建、验证本机架构的原版 LibreOJ rootfs（arm64 无 32 位工具链）。
5. 生成私有配置、权限、systemd 单元和 AppArmor 配置。
6. 持久化 Redis 所需的 vm.overcommit_memory=1；初始化 MariaDB、Redis 和私有 MinIO 存储桶。
7. 启动后端，创建全权限 admin 和随机密码。
8. all 模式：注册、验证并启动本机评测；启动 Nginx 并检查状态。
9. 设置开机启动，保存完成标记，向终端输出管理员凭据。
PLAN_ZH
    else
    cat <<'PLAN'
1. Check Ubuntu, systemd/cgroup v2, available RAM/disk, ports and existing instance.
2. Install apt dependencies; download verified Node and Go for this architecture (amd64/arm64); build pinned MinIO source.
3. Install locked pnpm dependencies; compile backend/frontend; native sandbox for role all.
4. For role all: build and validate original LibreOJ rootfs for this architecture (arm64: no 32-bit toolchain).
5. Generate private configuration and systemd units; prepare ownership and AppArmor.
6. Persist Redis host setting vm.overcommit_memory=1; initialize MariaDB, Redis and private MinIO bucket.
7. Start backend; create random-password admin with all permissions.
8. For role all: register/test/start local judge. Start Nginx; check health.
9. Enable systemd startup; save completion marker; print admin credentials in terminal.
PLAN
    fi
    exit 0
fi
if [[ "$INSTALL_ROLE" == web ]]; then
    SERVICE_UNITS=(libreoj-nginx.service libreoj-backend.service libreoj-minio.service libreoj-redis.service libreoj-mariadb.service)
fi
"${SUPPORT[@]}" preflight "${SUPPORT_ARGS[@]}"
[[ "$MODE" != check ]] || exit 0
[[ "$EUID" == 0 ]] || die "Run this installer with sudo"
[[ -f "$SOURCE_ROOT/package.json" && -f "$SOURCE_ROOT/infra/sandbox-rootfs/Dockerfile" ]] || die "Run the script from the complete source tree"
[[ ! -L /run/libreoj-installer ]] || die "Unsafe installer lock directory"
install -d -m 0700 -o root -g root /run/libreoj-installer
exec 9>/run/libreoj-installer/lock
flock -n 9 || die "Another LibreOJ installer is running"

cleanup() {
    local status=$?
    trap - EXIT
    if [[ "$POLICY_CREATED" == 1 ]]; then
        rm -f /usr/sbin/policy-rc.d
    fi
    for default_unit in "${NEW_DEFAULT_UNITS[@]}"; do
        systemctl disable --now "$default_unit" >/dev/null 2>&1 || true
    done
    if [[ "$status" != 0 && "$ROLLBACK_STARTED" == 1 && "$INSTALL_SUCCESS" == 0 ]]; then
        systemctl stop libreoj.target "${SERVICE_UNITS[@]}" >/dev/null 2>&1 || true
        if ((${#MOUNT_UNITS[@]})); then
            systemctl stop "${MOUNT_UNITS[@]}" >/dev/null 2>&1 || true
        fi
        systemctl disable libreoj.target >/dev/null 2>&1 || true
    fi
    if [[ "$status" != 0 ]]; then
        say '\nInstallation stopped at: %s\nNo runtime data was deleted. Correct the issue and rerun with the same arguments.\n' "$STEP" >&2
    fi
    exit "$status"
}
trap cleanup EXIT
step() { STEP="$1"; printf '\n[LLMOJ] %s\n' "$(translate "$STEP")"; }
support() { "$PYTHON" "$PROJECT_ROOT/deploy/install-support.py" "$1" "${SUPPORT_ARGS[@]}"; }
wait_http() {
    local url=$1 attempt
    for ((attempt=0; attempt<90; attempt++)); do
        if curl --fail --silent --max-time 3 "$url" -o /dev/null; then return 0; fi
        sleep 1
    done
    die "Service readiness timeout: $url (inspect systemctl status and journalctl)"
}
wait_judge() {
    local attempt
    for ((attempt=0; attempt<60; attempt++)); do
        if "$NODE" "$PROJECT_ROOT/deploy/bootstrap-services.mjs" --root "$PROJECT_ROOT" --phase verify-judge >/dev/null 2>&1; then return 0; fi
        sleep 1
    done
    die "Judge did not connect; inspect journalctl -u libreoj-judge.service"
}

report_time_zones() {
    local state
    state="$(mariadb --protocol=socket --socket="$PROJECT_ROOT/data/mariadb/mysql.sock" --user=root --batch \
        --skip-column-names --execute="SELECT CONVERT_TZ('2025-01-01 00:00:00','UTC','Asia/Shanghai')" 2>/dev/null || true)"
    case "$state" in
        '2025-01-01 08:00:00') say 'MariaDB named time zones are available.\n' ;;
        NULL) say 'MariaDB named time zones are unavailable. Profile activity uses application time zones.\n' ;;
        *) say 'Could not check MariaDB named time zones. Profile activity uses application time zones.\n' ;;
    esac
}

if [[ -f "$PROJECT_ROOT/config/install-complete.json" ]]; then
    step 'Verify existing installation (retain credentials and configuration)'
    NODE="$PROJECT_ROOT/runtime/node/bin/node"
    support verify-network
    "$PYTHON" "$SOURCE_ROOT/deploy/configure-redis-host.py"
    systemctl start libreoj.target
    wait_http http://127.0.0.1:2002/api/health/ready
    wait_http "http://127.0.0.1:$PUBLIC_PORT/"
    [[ "$INSTALL_ROLE" != all ]] || wait_judge
    "$NODE" "$SOURCE_ROOT/deploy/bootstrap-admin.mjs" --root "$PROJECT_ROOT"
    report_time_zones
    INSTALL_SUCCESS=1
    say '\nInstallation complete. Site URL: %s\n' "$PUBLIC_ORIGIN"
    "$NODE" "$SOURCE_ROOT/deploy/bootstrap-admin.mjs" --root "$PROJECT_ROOT" --show-credentials
    exit 0
fi

step 'Claim this installation directory'
if [[ "$SOURCE_ROOT" != "$PROJECT_ROOT" && -d "$PROJECT_ROOT/apps" && ! -f "$PROJECT_ROOT/config/install-state.json" ]]; then
    die "Target already contains source without installation metadata; run its installer directly or choose a new directory"
fi
"${SUPPORT[@]}" claim "${SUPPORT_ARGS[@]}"

step 'Install distribution dependencies'
export DEBIAN_FRONTEND=noninteractive
for default_unit in mariadb.service redis-server.service nginx.service; do
    if [[ -z "$(systemctl show "$default_unit" --property=FragmentPath --value 2>/dev/null || true)" ]]; then
        NEW_DEFAULT_UNITS+=("$default_unit")
    fi
done
# Fresh packages must not start a second, default database or public web server.
# Preserve any policy already provided by the server administrator.
if [[ ! -e /usr/sbin/policy-rc.d && ! -L /usr/sbin/policy-rc.d ]]; then
    printf '#!/bin/sh\nexit 101\n' > /usr/sbin/policy-rc.d
    chmod 0755 /usr/sbin/policy-rc.d
    POLICY_CREATED=1
fi
apt-get update
apt-get install -y --no-install-recommends --no-remove --no-upgrade ca-certificates curl xz-utils git rsync openssl \
    build-essential cmake libfmt-dev python3 python3-yaml mariadb-server mariadb-client \
    redis-server nginx util-linux pkg-config
for default_unit in "${NEW_DEFAULT_UNITS[@]}"; do systemctl disable --now "$default_unit"; done
if [[ "$POLICY_CREATED" == 1 ]]; then rm -f /usr/sbin/policy-rc.d; POLICY_CREATED=0; fi
if ! id libreoj >/dev/null 2>&1; then
    useradd --system --user-group --home-dir "$PROJECT_ROOT" --no-create-home --shell /usr/sbin/nologin libreoj
fi

step 'Prepare source and pinned runtime tools'
if [[ ! -f "$SOURCE_ROOT/apps/judge/vendor/testlib/testlib.h" ]]; then
    [[ -e "$SOURCE_ROOT/.git" ]] || die "testlib source is missing; use a full source archive or clone with submodules"
    git -c safe.directory="$SOURCE_ROOT" -C "$SOURCE_ROOT" submodule update --init --recursive
fi
if [[ "$SOURCE_ROOT" != "$PROJECT_ROOT" ]]; then
    # Root's, and writable by root only: a checkout made by another account keeps that account and its umask
    rsync -a --chown=root:root --chmod=go-w --exclude='.git' --exclude='node_modules' --exclude='__pycache__' \
        --exclude='/runtime/' --exclude='/data/' --exclude='/logs/' --exclude='/backups/' \
        --exclude='/deploy/release-manifest.json' --exclude='/release/' --exclude='/public/' --exclude='dist/' --exclude='build/' --exclude='lib/' \
        --include='/config/*.example' --exclude='/config/*' "$SOURCE_ROOT/" "$PROJECT_ROOT/"
fi
install -d -m 0755 -o root -g root "$PROJECT_ROOT" "$PROJECT_ROOT/runtime" "$PROJECT_ROOT/runtime/downloads"
install -d -m 0751 -o root -g root "$PROJECT_ROOT/config"
# Also when installing in the checkout itself. The upgrader refuses source directories others can write.
for directory in apps packages infra deploy wiki .github; do
    [[ -d "$PROJECT_ROOT/$directory" ]] || continue
    chown -R root:root "$PROJECT_ROOT/$directory"
    chmod -R a+rX,go-w "$PROJECT_ROOT/$directory"
done
find "$PROJECT_ROOT" -maxdepth 1 -type f -exec chown root:root {} + -exec chmod a+r,go-w {} +
DOWNLOADS="$PROJECT_ROOT/runtime/downloads"
source "$SOURCE_ROOT/deploy/minio-source.sh"
NODE_VERSION=24.21.0
# SHA-256 from https://nodejs.org/dist/v$NODE_VERSION/SHASUMS256.txt
case "$ARCHITECTURE" in
    amd64) NODE_SHA256=fd8e59d5a511510f6a298afb548f18c7d2b1be404d8b4a27d94fbe49f56cb2d6 ;;
    arm64) NODE_SHA256=6ad1325edbdb5649c379b75a237147a666c95d4f9ae8d340fef2d1575d289ad2 ;;
esac
NODE_FILE="node-v$NODE_VERSION-$NODE_PLATFORM.tar.xz"
NODE_ARCHIVE="$DOWNLOADS/$NODE_FILE"
download "https://nodejs.org/dist/v$NODE_VERSION/$NODE_FILE" "$NODE_SHA256" "$NODE_ARCHIVE" \
    "${NODE_MIRROR:+$NODE_MIRROR/v$NODE_VERSION/$NODE_FILE}"
tar -xJf "$NODE_ARCHIVE" -C "$PROJECT_ROOT/runtime"
[[ ! -d "$PROJECT_ROOT/runtime/node" || -L "$PROJECT_ROOT/runtime/node" ]] || die "runtime/node must be an installer symlink"
ln -sfn "node-v$NODE_VERSION-$NODE_PLATFORM" "$PROJECT_ROOT/runtime/node"
NODE="$PROJECT_ROOT/runtime/node/bin/node"
export PATH="$PROJECT_ROOT/runtime/node/bin:$PROJECT_ROOT/runtime/tooling/node_modules/.bin:$PATH"
PNPM_VERSION=11.13.1
PNPM_PACKAGE="pnpm@$PNPM_VERSION"
if [[ "$LLMOJ_INSTALL_LANG" == zh-CN ]]; then
    # Bootstrap pnpm from the same bytes as the npm release before it can verify the lockfile.
    PNPM_FILE="pnpm-$PNPM_VERSION.tgz"
    PNPM_PACKAGE="$DOWNLOADS/$PNPM_FILE"
    download "https://registry.npmjs.org/pnpm/-/$PNPM_FILE" \
        10012b57d23b9673bc534168ff56b1ac655ba4a2737ff37f6d9d19a55144afaa "$PNPM_PACKAGE" \
        "$npm_config_registry/pnpm/-/$PNPM_FILE"
fi
npm install --prefix "$PROJECT_ROOT/runtime/tooling" --no-audit --no-fund --ignore-scripts "$PNPM_PACKAGE"
export CMAKE_BUILD_PARALLEL_LEVEL=2
export npm_config_nodedir="$PROJECT_ROOT/runtime/node"
export NODE_OPTIONS=--max-old-space-size=2300
export pnpm_config_verify_deps_before_run=false

step 'Build pinned MinIO from source and retain its AGPL license/source'
build_minio "$PROJECT_ROOT/runtime" "$ARCHITECTURE" "$GO_MIRROR"

step 'Install locked workspace dependencies and build the application'
cd "$PROJECT_ROOT"
release_source="$("$NODE" deploy/release-manifest.mjs install-source "$SOURCE_ROOT" "$PROJECT_ROOT")"
pnpm install --frozen-lockfile --store-dir "$PROJECT_ROOT/runtime/pnpm-store"
pnpm build:artifacts
if [[ "$INSTALL_ROLE" == all ]]; then
    pnpm --filter simple-sandbox build
    pnpm build:native
fi
pnpm --filter @libreoj/backend build
[[ "$INSTALL_ROLE" != all ]] || pnpm --filter @libreoj/judge build
HYHOJ_PUBLIC_DIR="$PROJECT_ROOT/public" PNPM_BINARY="$PROJECT_ROOT/runtime/tooling/node_modules/.bin/pnpm" \
    HYHOJ_QUOTE_FILE= OJ_SITE_NAME="$SITE_NAME" "$NODE" deploy/build-frontend-offline.mjs --build
[[ "$release_source" == "$("$NODE" deploy/release-manifest.mjs install-source "$SOURCE_ROOT" "$PROJECT_ROOT")" ]] || die "Source changed during build"
"$NODE" deploy/release-manifest.mjs write "$PROJECT_ROOT" "$INSTALL_ROLE" "$release_source"
chmod -R a+rX "$PROJECT_ROOT/apps" "$PROJECT_ROOT/packages"

if [[ "$INSTALL_ROLE" == all ]]; then
step 'Build and validate original LibreOJ sandbox'
ROOTFS_ID="$(bash deploy/sandbox/build.sh plan | sed -n 's/^ROOTFS_ID=//p')"
if [[ -e "$PROJECT_ROOT/runtime/sandbox-rootfs" ]]; then
    [[ "$(cat "$PROJECT_ROOT/runtime/sandbox-rootfs/etc/libreoj-rootfs-id")" == "$ROOTFS_ID" ]] || die "Existing rootfs differs from the source recipe"
    [[ "$(stat -c %u "$PROJECT_ROOT/runtime/sandbox-rootfs/")" == 0 ]] || die "Existing sandbox root must belong to root"
    printf '%s\n' "$ROOTFS_ID" > "$PROJECT_ROOT/runtime/rootfs-id"
else
    if command -v docker >/dev/null 2>&1; then
        if ! docker buildx version >/dev/null 2>&1; then
            if apt-cache show docker-buildx >/dev/null 2>&1; then apt-get install -y --no-remove --no-upgrade docker-buildx
            elif apt-cache show docker-buildx-plugin >/dev/null 2>&1; then apt-get install -y --no-remove --no-upgrade docker-buildx-plugin
            else die "Existing Docker has no buildx plugin; install its matching buildx package and retry"; fi
        fi
    else
        # Selectable package mirror; retain Docker's official signing key.
        install -d -m 0755 /etc/apt/keyrings
        if [[ "$DOCKER_SOURCE" == "$TUNA_DOCKER_SOURCE" ]]; then
            download https://download.docker.com/linux/ubuntu/gpg \
                1500c1f56fa9e26b9b8f42452a553675796ade0807cdce11975eb98170b3a570 "$DOWNLOADS/docker.asc" \
                "$TUNA_DOCKER_SOURCE/linux/ubuntu/gpg"
            install -m 0644 "$DOWNLOADS/docker.asc" /etc/apt/keyrings/libreoj-docker.asc
        else
            curl --proto '=https' --tlsv1.2 --fail --location --retry 3 \
                https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/libreoj-docker.asc
            chmod 0644 /etc/apt/keyrings/libreoj-docker.asc
        fi
        . /etc/os-release
        cat > /etc/apt/sources.list.d/libreoj-docker.sources <<DOCKER
Types: deb
URIs: $DOCKER_SOURCE/linux/ubuntu
Suites: $VERSION_CODENAME
Components: stable
Architectures: $(dpkg --print-architecture)
Signed-By: /etc/apt/keyrings/libreoj-docker.asc
DOCKER
        chmod 0644 /etc/apt/sources.list.d/libreoj-docker.sources
        apt-get update
        apt-get install -y --no-remove --no-upgrade docker-ce docker-ce-cli containerd.io docker-buildx-plugin
    fi
    DOCKER_CONFIG_RESULT="$("$PYTHON" deploy/docker-support.py --source "$DOCKER_SOURCE" --mirrors "$DOCKER_MIRRORS" --configure)"
    if [[ "$DOCKER_CONFIG_RESULT" == changed ]]; then
        say 'Applying registry mirrors and restarting Docker (existing containers may be affected).\n'
        systemctl restart docker.service
    else
        systemctl start docker.service
    fi
    docker info >/dev/null
    ARCHIVES="$PROJECT_ROOT/runtime/sandbox-archives"
    ARCHIVE="$ARCHIVES/rootfs-$ROOTFS_ID.tar.gz"
    if [[ ! -f "$ARCHIVE" || ! -f "$ARCHIVE.sha256" ]] || ! (cd "$ARCHIVES" && sha256sum --check --status "$ARCHIVE.sha256"); then
        # Redirect only the toolchain URLs. BuildKit still checks the Dockerfile's
        # pinned digests and the rootfs recipe ID stays the same on both architectures.
        if [[ "$LLMOJ_INSTALL_LANG" == zh-CN && -z "${EXPERIMENTAL_BUILDKIT_SOURCE_POLICY:-}" ]]; then
            export EXPERIMENTAL_BUILDKIT_SOURCE_POLICY="$DOWNLOADS/rootfs-sources.json"
            cat > "$EXPERIMENTAL_BUILDKIT_SOURCE_POLICY" <<POLICY
{"rules": [
    {"action": "CONVERT", "selector": {"identifier": "https://go.dev/dl/*"},
     "updates": {"identifier": "$GO_MIRROR/\${1}"}},
    {"action": "CONVERT", "selector": {"identifier": "https://static.rust-lang.org/dist/*"},
     "updates": {"identifier": "$RUST_MIRROR/\${1}"}}
]}
POLICY
        fi
        BUILDX_BUILDER=default OUTPUT_DIRECTORY="$ARCHIVES" bash deploy/sandbox/build.sh build
    fi
    LIBREOJ_X32_SUPPORTED=0 unshare --net --mount --propagation private -- bash deploy/sandbox/build.sh stage "$ARCHIVE"
fi
fi

step 'Generate private configuration, permissions and systemd definitions'
export HYHOJ_ROOT="$PROJECT_ROOT" HYHOJ_PORT="$PUBLIC_PORT" HYHOJ_PUBLIC_ORIGIN="$PUBLIC_ORIGIN" NODE_BINARY="$NODE"
export OJ_LISTEN_ADDRESS="$LISTEN_ADDRESS" OJ_INSTALL_ROLE="$INSTALL_ROLE" OJ_SITE_NAME="$SITE_NAME"
"$PYTHON" deploy/configure-local.py
LIBREOJ_CONFIG_FILE="$PROJECT_ROOT/config/backend.yaml" "$NODE" -e '
try {
  const requireBackend = require("node:module").createRequire(process.argv[1]);
  requireBackend("reflect-metadata");
  const { ConfigService } = requireBackend("./dist/config/config.service.js");
  new ConfigService();
  console.log("Backend configuration validated; credentials withheld.");
} catch {
  console.error("Backend configuration validation failed; review config/backend.yaml (credentials withheld).");
  process.exit(1);
}' "$PROJECT_ROOT/apps/backend/package.json"
support permissions
if [[ "$INSTALL_ROLE" == all ]]; then
    # CLI options own initial capacity selection; do not inherit stale aliases.
    unset OJ_JUDGE_SLOTS HYHOJ_JUDGE_SLOTS
    export OJ_JUDGE_REMOTE=0
    [[ "$JUDGE_SLOTS" == 0 ]] || export OJ_JUDGE_SLOTS="$JUDGE_SLOTS"
    "$PYTHON" deploy/configure-judge.py
fi
support apparmor
chmod -R a+rX "$PROJECT_ROOT/node_modules" "$PROJECT_ROOT/runtime/pnpm-store" \
    "$PROJECT_ROOT/runtime/node-v$NODE_VERSION-$NODE_PLATFORM" "$PROJECT_ROOT/runtime/tooling" "$PROJECT_ROOT/public"
chown -R root:root "$PROJECT_ROOT/public"
# Keep rootfs ownership (including uid 999) intact; never recursively chown runtime/.
support verify-network
shopt -s nullglob
UNIT_FILES=("$PROJECT_ROOT"/deploy/systemd/*.service "$PROJECT_ROOT"/deploy/systemd/*.mount "$PROJECT_ROOT"/deploy/systemd/libreoj.target)
for unit in "$PROJECT_ROOT"/deploy/systemd/*.mount; do MOUNT_UNITS+=("$(basename "$unit")"); done
systemd-analyze verify "${UNIT_FILES[@]}"
for unit in "${UNIT_FILES[@]}"; do install -m 0644 "$unit" "/etc/systemd/system/$(basename "$unit")"; done
systemctl daemon-reload

step 'Initialize this instance database, Redis and object storage'
"$PYTHON" "$PROJECT_ROOT/deploy/configure-redis-host.py"
ROLLBACK_STARTED=1
"$PYTHON" "$PROJECT_ROOT/deploy/initialize-mariadb.py" --root "$PROJECT_ROOT"
systemctl start libreoj-mariadb.service libreoj-redis.service libreoj-minio.service
DB_READY=0
for ((attempt=0; attempt<90; attempt++)); do
    if mariadb --protocol=socket --socket="$PROJECT_ROOT/data/mariadb/mysql.sock" --user=root --execute='SELECT 1' >/dev/null 2>&1; then DB_READY=1; break; fi
    sleep 1
done
[[ "$DB_READY" == 1 ]] || die "Project MariaDB readiness timed out"
report_time_zones
support database
# The production backend never changes the schema at startup; create it explicitly before its first start.
"$NODE" deploy/initialize-schema.mjs --root "$PROJECT_ROOT" --config "$PROJECT_ROOT/config/backend.yaml"
wait_http http://127.0.0.1:19000/minio/health/ready
"$NODE" deploy/bootstrap-services.mjs --root "$PROJECT_ROOT" --phase storage

step 'Start backend and create admin with all permissions'
systemctl start libreoj-backend.service
wait_http http://127.0.0.1:2002/api/health/ready
"$NODE" deploy/bootstrap-admin.mjs --root "$PROJECT_ROOT"
if [[ "$INSTALL_ROLE" == all ]]; then
"$NODE" deploy/bootstrap-services.mjs --root "$PROJECT_ROOT" --phase judge
step 'Verify real sandbox execution in a delegated cgroup'
systemctl start "${MOUNT_UNITS[@]}"
systemd-run --unit=libreoj-install-sandbox-check --wait --pipe --collect \
    --property='Delegate=cpu memory pids' --property=DelegateSubgroup=supervisor \
    --property=LimitCORE=0 --property=RuntimeMaxSec=120 --property=TimeoutStopSec=15 \
    --property="WorkingDirectory=$PROJECT_ROOT/apps/judge" \
    "$NODE" "$PROJECT_ROOT/deploy/sandbox/verify-installed.mjs" --root "$PROJECT_ROOT"
fi

step 'Start judge and web server, check health, enable automatic startup'
if [[ "$INSTALL_ROLE" == all ]]; then
    systemctl start libreoj-judge.service
    wait_judge
fi
systemctl start libreoj-nginx.service
wait_http "http://127.0.0.1:$PUBLIC_PORT/"
wait_http "http://127.0.0.1:$PUBLIC_PORT/api/auth/getSessionInfo"
systemctl enable "${SERVICE_UNITS[@]}" "${MOUNT_UNITS[@]}" libreoj.target
systemctl start libreoj.target
support finish
INSTALL_SUCCESS=1
say '\nInstallation complete. Site URL: %s\n' "$PUBLIC_ORIGIN"
say 'Nginx listener: %s:%s. Internal services remain on loopback.\n' "$LISTEN_ADDRESS" "$PUBLIC_PORT"
if [[ "$LISTEN_ADDRESS" == 0.0.0.0 ]]; then
    say 'Allow the selected website port in your firewall/cloud security group. TLS is configured separately.\n'
else
    say 'Use an SSH tunnel or an existing reverse proxy for remote access.\n'
fi
[[ "$INSTALL_ROLE" != web ]] || say 'Web-only deployment: add remote judges using wiki/Distributed-Judging.md. Local AI sandbox actions are unavailable.\n'
# Print verified login details last, after every installation and health check.
"$NODE" "$PROJECT_ROOT/deploy/bootstrap-admin.mjs" --root "$PROJECT_ROOT" --show-credentials
