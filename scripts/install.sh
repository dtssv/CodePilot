#!/usr/bin/env bash
# CodePilot installer (macOS / Linux / Windows Git Bash / WSL)
#
#   curl -fsSL https://raw.githubusercontent.com/dtssv/CodePilot/main/scripts/install.sh | bash
#   curl -fsSL https://raw.githubusercontent.com/dtssv/CodePilot/main/scripts/install.sh | bash -s -- --version v1.0.0
#
# Installs self-contained CodePilot binaries (TUI + CLI) into ~/.codepilot/bin.
# No Node.js or npm required — the binaries embed their own runtime.
#
# Install from a local build (for testing a release before it is published):
#   PACKAGE_TARGETS=mac corepack pnpm package:cli
#   CODEPILOT_DIST_DIR=dist/release scripts/install.sh
#
set -euo pipefail

REPO="${CODEPILOT_REPO:-dtssv/CodePilot}"
PREFIX="${CODEPILOT_INSTALL_DIR:-$HOME/.codepilot}"
BIN_DIR="$PREFIX/bin"
GITHUB_API="${GITHUB_API:-https://api.github.com}"
GITHUB_DL="${GITHUB_DL:-https://github.com}"
# Point at a local `dist/release` tree to install from a local build instead of
# a GitHub release (no network). Expects dist/release/cli/… layout.
DIST_DIR="${CODEPILOT_DIST_DIR:-}"

RED='\033[0;31m'
MUTED='\033[0;2m'
NC='\033[0m'

usage() {
  cat <<EOF
Install CodePilot (self-contained TUI + CLI binaries — no Node.js required)

Usage:
  curl -fsSL …/install.sh | bash
  curl -fsSL …/install.sh | bash -s -- [options]

Options:
  -v, --version <tag>   Install a specific release (e.g. v1.0.0). Default: latest
  --no-modify-path      Do not edit shell rc files
  -h, --help            Show this help

Environment:
  CODEPILOT_REPO          GitHub owner/repo (default: dtssv/CodePilot)
  CODEPILOT_INSTALL_DIR   Install prefix (default: ~/.codepilot)
  CODEPILOT_DIST_DIR      Install from a local dist/release tree instead of a
                          GitHub release (for testing an unpublished build)
EOF
}

requested_version="${VERSION:-}"
no_modify_path=false

while [[ $# -gt 0 ]]; do
  case "$1" in
    -h|--help) usage; exit 0 ;;
    -v|--version)
      [[ -n "${2:-}" ]] || { echo -e "${RED}Error: --version needs a value${NC}" >&2; exit 1; }
      requested_version="$2"; shift 2 ;;
    --no-modify-path) no_modify_path=true; shift ;;
    *) echo -e "${MUTED}Warning: unknown option '$1'${NC}" >&2; shift ;;
  esac
done

need_cmd() {
  if ! command -v "$1" >/dev/null 2>&1; then
    echo -e "${RED}Missing required command: $1${NC}" >&2
    exit 1
  fi
}

# Map `uname` output to CodePilot's binary suffix (matches scripts/package
# _util.mjs binaryNameSuffix): darwin-<arch> / linux-<arch> / win-<arch>.exe.
detect_target() {
  local os arch
  os=$(uname -s)
  arch=$(uname -m)
  case "$os" in
    Darwin) OS_FAMILY="mac" ;;
    Linux) OS_FAMILY="linux" ;;
    MINGW*|MSYS*|CYGWIN*) OS_FAMILY="win" ;;
    *) echo -e "${RED}Unsupported OS: ${os}${NC}" >&2; exit 1 ;;
  esac
  case "$arch" in
    arm64|aarch64) CPU_ARCH="arm64" ;;
    x86_64|amd64) CPU_ARCH="x64" ;;
    *) echo -e "${RED}Unsupported architecture: ${arch}${NC}" >&2; exit 1 ;;
  esac
  case "$OS_FAMILY" in
    mac) TARGET="darwin-${CPU_ARCH}"; EXE="" ;;
    linux) TARGET="linux-${CPU_ARCH}"; EXE="" ;;
    win) TARGET="win-${CPU_ARCH}"; EXE=".exe" ;;
  esac
}

resolve_tag() {
  if [[ -n "$requested_version" ]]; then
    [[ "$requested_version" == v* ]] && TAG="$requested_version" || TAG="v$requested_version"
    return
  fi
  local json
  json=$(curl -fsSL "${GITHUB_API}/repos/${REPO}/releases/latest")
  TAG=$(printf '%s' "$json" | sed -n 's/.*"tag_name":[[:space:]]*"\([^"]*\)".*/\1/p' | head -n1)
  if [[ -z "$TAG" ]]; then
    echo -e "${RED}Failed to resolve latest release for ${REPO}${NC}" >&2
    exit 1
  fi
}

download() {
  local url="$1" out="$2"
  echo -e "${MUTED}↓ ${NC}$(basename "$out")"
  if ! curl -fL --progress-bar -o "$out" "$url"; then
    echo -e "${RED}Download failed: ${url}${NC}" >&2
    echo -e "${MUTED}See ${GITHUB_DL}/${REPO}/releases${NC}" >&2
    exit 1
  fi
}

download_optional() {
  local url="$1" out="$2"
  echo -e "${MUTED}↓ ${NC}$(basename "$out")"
  curl -fsSL -o "$out" "$url" 2>/dev/null
}

sha256_file() {
  local file="$1"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$file" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$file" | awk '{print $1}'
  elif command -v openssl >/dev/null 2>&1; then
    openssl dgst -sha256 "$file" | awk '{print $NF}'
  else
    return 1
  fi
}

verify_checksum() {
  local file="$1" sums="$2" name expected actual
  name=$(basename "$file")
  expected=$(awk -v name="$name" '{
    f=$2; sub(/^\*/, "", f);
    if (f == name) { print $1; exit }
  }' "$sums")
  if [[ -z "$expected" ]]; then
    echo -e "${RED}No checksum entry for ${name} in SHA256SUMS.txt${NC}" >&2
    exit 1
  fi
  if ! actual=$(sha256_file "$file"); then
    echo -e "${RED}No SHA-256 tool found (need sha256sum, shasum, or openssl)${NC}" >&2
    exit 1
  fi
  if [[ "$actual" != "$expected" ]]; then
    echo -e "${RED}Checksum mismatch for ${name}${NC}" >&2
    echo -e "  expected: ${expected}" >&2
    echo -e "  actual:   ${actual}" >&2
    exit 1
  fi
  echo -e "${MUTED}Verified ${NC}${name}"
}

# Copy the unified binary from a local dist/release tree.
install_from_dist() {
  detect_target
  local cli_src
  cli_src="$DIST_DIR/cli/codepilot-${TARGET}${EXE}"
  [[ -f "$cli_src" ]] || { echo -e "${RED}Missing ${cli_src} — run: corepack pnpm package:cli${NC}" >&2; exit 1; }

  echo -e "${MUTED}Installing CodePilot ${NC}(local dist, ${TARGET}) ${MUTED}→ ${NC}${PREFIX}"
  mkdir -p "$BIN_DIR"
  cp "$cli_src" "$BIN_DIR/codepilot${EXE}"
  chmod +x "$BIN_DIR/codepilot${EXE}" 2>/dev/null || true
  resign_macos
  if [[ "$OS_FAMILY" == "win" && -f "$DIST_DIR/cli/codepilot-jobobject-win-${CPU_ARCH}.exe" ]]; then
    cp "$DIST_DIR/cli/codepilot-jobobject-win-${CPU_ARCH}.exe" "$BIN_DIR/codepilot-jobobject.exe"
  fi
  if [[ -f "$DIST_DIR/cli/codepilot-${TARGET}-session_flock.node" ]]; then
    cp "$DIST_DIR/cli/codepilot-${TARGET}-session_flock.node" "$BIN_DIR/session_flock.node"
  fi
}

# A copied binary loses its embedded ad-hoc (linker-linked) signature's path
# binding, so macOS taskgated SIGKILLs it (exit 137) at the new location.
# Re-sign ad-hoc in place at the install path. No-op off macOS / without
# codesign.
resign_macos() {
  [[ "$OS_FAMILY" == "mac" ]] || return 0
  command -v codesign >/dev/null 2>&1 || return 0
  codesign --remove-signature "$BIN_DIR/codepilot${EXE}" >/dev/null 2>&1 || true
  codesign -s - --force "$BIN_DIR/codepilot${EXE}" >/dev/null 2>&1 || true
}

# The jobobject helper ships only for Windows targets; everywhere else the
# file does not exist and neither does the backend — absence is correct, not
# an install failure.
install_jobobject_helper() {
  [[ "$OS_FAMILY" == "win" ]] || return 0
  local url=$1 tmpfile=$2 sums=$3
  if [[ -n "$url" ]]; then
    download_optional "$url" "$tmpfile" || return 0
  fi
  if [[ -n "$sums" && -f "$tmpfile" ]]; then
    verify_checksum "$tmpfile" "$sums"
  fi
  if [[ -f "$tmpfile" ]]; then
    mkdir -p "$BIN_DIR"
    cp "$tmpfile" "$BIN_DIR/codepilot-jobobject.exe"
  fi
}

# Download the unified binary from a GitHub release.
install_from_release() {
  detect_target
  resolve_tag
  local tmp
  tmp=$(mktemp -d "${TMPDIR:-/tmp}/codepilot-install.XXXXXX")
  # shellcheck disable=SC2064
  trap "rm -rf '$tmp'" EXIT

  echo -e "${MUTED}Installing CodePilot ${NC}${TAG} ${MUTED}(${TARGET}) → ${NC}${PREFIX}"
  local base="${GITHUB_DL}/${REPO}/releases/download/${TAG}"
  local sums="$tmp/SHA256SUMS.txt"
  download "${base}/SHA256SUMS.txt" "$sums"
  download "${base}/codepilot-${TARGET}${EXE}" "$tmp/codepilot${EXE}"
  verify_checksum "$tmp/codepilot${EXE}" "$sums"

  mkdir -p "$BIN_DIR"
  cp "$tmp/codepilot${EXE}" "$BIN_DIR/codepilot${EXE}"
  chmod +x "$BIN_DIR/codepilot${EXE}" 2>/dev/null || true
  resign_macos
  install_jobobject_helper "${base}/codepilot-jobobject-win-${CPU_ARCH}.exe" "$tmp/codepilot-jobobject.exe" "$sums"
  if download_optional "${base}/codepilot-${TARGET}-session_flock.node" "$tmp/session_flock.node"; then
    verify_checksum "$tmp/session_flock.node" "$sums"
    cp "$tmp/session_flock.node" "$BIN_DIR/session_flock.node"
  else
    echo -e "${MUTED}Warning: session lock addon not published for ${TARGET}; install continues without it.${NC}" >&2
  fi
}

verify_install() {
  if [[ ! -x "$BIN_DIR/codepilot${EXE}" ]]; then
    echo -e "${RED}Install finished but ${BIN_DIR}/codepilot${EXE} is missing or not executable${NC}" >&2
    exit 1
  fi
  echo -e "${MUTED}Bins:${NC}"
  ls -la "$BIN_DIR"/codepilot* 2>/dev/null || true
}

add_to_path() {
  local config_file=$1
  local command=$2
  if grep -Fxq "$command" "$config_file" 2>/dev/null; then
    return
  fi
  if [[ -w "$config_file" ]] || [[ ! -e "$config_file" && -w "$(dirname "$config_file")" ]]; then
    {
      echo ""
      echo "# CodePilot"
      echo "$command"
    } >> "$config_file"
    PATH_ADDED=true
    echo -e "${MUTED}Added to PATH in ${NC}${config_file}"
  fi
}

ensure_path() {
  PATH_ADDED=false
  if [[ "$no_modify_path" == "true" ]]; then
    return
  fi
  if [[ ":$PATH:" == *":$BIN_DIR:"* ]]; then
    return
  fi

  local current_shell config_file new_config
  current_shell=$(basename "${SHELL:-bash}")
  config_file=""
  case "$current_shell" in
    fish)
      for f in "$HOME/.config/fish/config.fish"; do
        [[ -f "$f" ]] && config_file=$f && break
      done
      new_config="$HOME/.config/fish/config.fish"
      ;;
    zsh)
      for f in "${ZDOTDIR:-$HOME}/.zshrc" "${ZDOTDIR:-$HOME}/.zshenv"; do
        [[ -f "$f" ]] && config_file=$f && break
      done
      new_config="${ZDOTDIR:-$HOME}/.zshrc"
      ;;
    *)
      for f in "$HOME/.bashrc" "$HOME/.bash_profile" "$HOME/.profile"; do
        [[ -f "$f" ]] && config_file=$f && break
      done
      new_config="$HOME/.bashrc"
      ;;
  esac

  if [[ -z "$config_file" ]]; then
    mkdir -p "$(dirname "$new_config")" 2>/dev/null || true
    touch "$new_config" 2>/dev/null || true
    config_file=$new_config
  fi

  if [[ -z "$config_file" || ! -e "$config_file" ]]; then
    echo -e "${MUTED}Add to PATH manually:${NC}"
    echo "  export PATH=\"$BIN_DIR:\$PATH\""
    return
  fi

  case "$current_shell" in
    fish) add_to_path "$config_file" "fish_add_path $BIN_DIR" ;;
    *) add_to_path "$config_file" "export PATH=\"$BIN_DIR:\$PATH\"" ;;
  esac
}

# Stop a live shared daemon (if any) and remember whether to restart it after
# replacing the binary. Reads ~/.codepilot/serve.json; falls back to pkill.
stop_daemon() {
  DAEMON_WAS_RUNNING=false
  DAEMON_RESTART_PORT=18765
  DAEMON_RESTART_HOST=""
  local info="$PREFIX/serve.json"
  if [[ -f "$info" ]]; then
    local pid port host
    pid=$(sed -n 's/.*"pid"[[:space:]]*:[[:space:]]*\([0-9][0-9]*\).*/\1/p' "$info" | head -n1)
    port=$(sed -n 's/.*"port"[[:space:]]*:[[:space:]]*\([0-9][0-9]*\).*/\1/p' "$info" | head -n1)
    host=$(sed -n 's/.*"host"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$info" | head -n1)
    [[ -n "$port" ]] && DAEMON_RESTART_PORT="$port"
    [[ -n "$host" && "$host" != "127.0.0.1" && "$host" != "localhost" ]] && DAEMON_RESTART_HOST="$host"
    if [[ -n "$pid" ]] && kill -0 "$pid" 2>/dev/null; then
      DAEMON_WAS_RUNNING=true
      echo -e "${MUTED}Stopping running daemon ${NC}(pid $pid)…"
      kill "$pid" 2>/dev/null || true
      # SIGTERM requests the same drain path as the RPC shutdown hook: wait
      # for active turns to finish before falling back to a hard kill.
      local waited=0
      while kill -0 "$pid" 2>/dev/null && [[ "$waited" -lt 150 ]]; do
        sleep 0.2
        waited=$((waited + 1))
      done
      kill -9 "$pid" 2>/dev/null || true
    fi
  fi
  # Catch daemons whose serve.json was already cleared.
  if pgrep -f '[c]odepilot serve --daemon' >/dev/null 2>&1; then
    DAEMON_WAS_RUNNING=true
    pkill -f '[c]odepilot serve --daemon' 2>/dev/null || true
    sleep 0.5
  fi
  rm -f "$PREFIX/serve.json" "$PREFIX/server.json" 2>/dev/null || true
}

restart_daemon_if_needed() {
  [[ "${DAEMON_WAS_RUNNING:-false}" == "true" ]] || return 0
  local bin="$BIN_DIR/codepilot${EXE}"
  [[ -x "$bin" ]] || return 0
  echo -e "${MUTED}Restarting shared daemon…${NC}"
  local args=(serve --daemon --port "${DAEMON_RESTART_PORT:-18765}")
  if [[ -n "${DAEMON_RESTART_HOST:-}" ]]; then
    args+=(--host "$DAEMON_RESTART_HOST")
  fi
  # Detached: install script must not wait on the daemon.
  nohup "$bin" "${args[@]}" >/dev/null 2>&1 &
  disown 2>/dev/null || true
  # Brief wait so serve.json appears for clients that attach immediately.
  for _ in 1 2 3 4 5 6 7 8 9 10; do
    [[ -f "$PREFIX/serve.json" ]] && break
    sleep 0.2
  done
  if [[ -f "$PREFIX/serve.json" ]]; then
    echo -e "${MUTED}Daemon restarted.${NC}"
  else
    echo -e "${MUTED}Daemon restart launched (clients will attach when ready).${NC}"
  fi
}

need_cmd curl
stop_daemon
if [[ -n "$DIST_DIR" ]]; then
  install_from_dist
else
  install_from_release
fi
verify_install
ensure_path
restart_daemon_if_needed

echo ""
echo -e "${MUTED}Done. Start with:${NC}"
if [[ "${PATH_ADDED:-false}" == "true" ]]; then
  echo "  exec \$SHELL   # reload PATH"
fi
echo "  codepilot          # interactive TUI"
echo "  codepilot web      # open the web UI"
echo "  codepilot --help"
echo ""
