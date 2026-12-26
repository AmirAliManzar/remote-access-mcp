#!/usr/bin/env bash
#
# remote-access-mcp — one-liner installer for Linux (glibc / Debian-based
# distributions) and macOS.
#
#   curl -fsSL https://raw.githubusercontent.com/AmirAliManzar/remote-access-mcp/main/install.sh | bash
#
# What it does:
#   1. Uses an existing Node.js >= 22.12 + npm when available.
#   2. Otherwise downloads the official Node.js 22 LTS build for this OS/CPU
#      from nodejs.org (or $NODE_MIRROR), verifies its SHA-256 checksum, and
#      installs it under /usr/local (root) or ~/.local (regular user).
#   3. Installs remote-access-mcp globally, falling back to ~/.local when the
#      system npm prefix is not writable.
#   4. Prints next steps. It does NOT start or expose anything.
#
set -euo pipefail

if [ -t 1 ] && [ -z "${NO_COLOR:-}" ]; then
  BOLD=$'\033[1m'
  GREEN=$'\033[0;32m'
  YELLOW=$'\033[0;33m'
  RED=$'\033[0;31m'
  NC=$'\033[0m'
else
  BOLD=''; GREEN=''; YELLOW=''; RED=''; NC=''
fi

say()  { printf '%s✔%s %s\n' "$GREEN" "$NC" "$1"; }
warn() { printf '%s⚠%s %s\n' "$YELLOW" "$NC" "$1"; }
die()  { printf '%s✖ %s%s\n' "$RED" "$1" "$NC" >&2; exit 1; }
usage() {
  cat <<'EOF'
remote-access-mcp installer (Linux / macOS)

Options:
  --help       Show this help

Environment:
  RAMCP_PACKAGE_SPEC   npm package spec to install (default: remote-access-mcp)
  NODE_VERSION_LINE    Node LTS line to fetch when installing Node (default: 22)
  NODE_MIRROR          Node distribution base URL (default: https://nodejs.org/dist)
EOF
}

if [ "${1:-}" = "--help" ] || [ "${1:-}" = "-h" ]; then usage; exit 0; fi

header() {
  printf '%s' "$BOLD"
  cat <<'EOF'
  ___                        _____
 | _ \__ _ __ _ ___ _ _   |_   _|__ _ _ _ __ _ ___
 |   / _` / _` / -_) '_|    | |/ - \ '_| '_/ _` / -_)
 |_|_\__,_\__, \___|_|      |_|\___/_| |_| \__,_\___|
          |___/         remote-access-mcp installer
EOF
  printf '%s\n' "$NC"
}

header

uname_s="$(uname -s)"
case "$uname_s" in
  Linux)  os='linux' ;;
  Darwin) os='darwin' ;;
  *) die "Unsupported OS: $uname_s. This script supports Linux and macOS. On Windows use install.ps1 or npm install -g remote-access-mcp." ;;
esac

if [ "$os" = 'linux' ] && [ ! -r /etc/os-release ]; then
  warn "Cannot read /etc/os-release; continuing with the detected Linux architecture."
fi

arch="$(uname -m)"
case "$os:$arch" in
  linux:x86_64|linux:amd64) node_arch='x64' ;;
  linux:aarch64|linux:arm64) node_arch='arm64' ;;
  linux:armv7l) node_arch='armv7l' ;;
  darwin:arm64) node_arch='arm64' ;;
  darwin:x86_64) node_arch='x64' ;;
  *) die "Unsupported CPU architecture: $arch on $uname_s. Install Node.js >= 22 manually and rerun." ;;
esac

timestamp="$(date -u +%Y%m%dT%H%M%SZ)"
log_dir="${TMPDIR:-/tmp}/ramcp-install-${timestamp}-$$"
mkdir -p "$log_dir"
trap 'rm -rf "$log_dir"' EXIT

if [ "$(id -u)" -eq 0 ]; then
  node_base='/usr/local/lib/nodejs'
  user_bin='/usr/local/bin'
else
  node_base="${HOME}/.local/lib/nodejs"
  user_bin="${HOME}/.local/bin"
fi

download() {
  url="$1"
  dest="$2"
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL --retry 3 --retry-delay 2 --connect-timeout 20 -o "$dest" "$url"
  elif command -v wget >/dev/null 2>&1; then
    wget -q -O "$dest" "$url"
  else
    die "curl or wget is required to download Node.js. Install curl (or Node.js >= 22) and rerun."
  fi
}

node_ok() {
  command -v node >/dev/null 2>&1 || return 1
  command -v npm >/dev/null 2>&1 || return 1
  major="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || printf '0')"
  minor="$(node -p 'process.versions.node.split(".")[1]' 2>/dev/null || printf '0')"
  [ "$major" -gt 22 ] || { [ "$major" -eq 22 ] && [ "$minor" -ge 12 ]; }
}

need_node_install=0
if node_ok; then
  say "Node.js $(node --version) and npm are available — OK"
else
  need_node_install=1
  warn "Node.js >= 22.12 with npm was not found; installing the official Node.js LTS build."
fi

if [ "$need_node_install" -eq 1 ]; then
  if [ "$(id -u)" -eq 0 ] && [ "$os" = 'linux' ] && ! command -v curl >/dev/null 2>&1 && command -v apt-get >/dev/null 2>&1; then
    apt-get update -qq
    DEBIAN_FRONTEND=noninteractive apt-get install -y -qq curl ca-certificates >/dev/null
  fi
  node_line="${NODE_VERSION_LINE:-22}"
  mirror="${NODE_MIRROR:-https://nodejs.org/dist}"
  mirror="${mirror%/}"
  sums_file="$log_dir/SHASUMS256.txt"
  download "$mirror/latest-v${node_line}.x/SHASUMS256.txt" "$sums_file" || die "Could not fetch Node.js checksums from $mirror. Check connectivity or install Node.js >= 22.12 manually."
  suffix="${os}-${node_arch}.tar.gz"
  archive="$(awk -v suffix="$suffix" '{ name=$2; if (length(name) > length(suffix) && substr(name, length(name)-length(suffix)+1) == suffix) { print name; exit } }' "$sums_file")"
  expected="$(awk -v name="$archive" '$2 == name { print $1; exit }' "$sums_file")"
  [ -n "$archive" ] && [ -n "$expected" ] || die "No Node.js ${node_line}.x archive found for ${os}-${node_arch} in SHASUMS256.txt."
  tarball="$log_dir/$archive"
  say "Downloading $archive..."
  download "$mirror/latest-v${node_line}.x/$archive" "$tarball" || die "Failed to download $archive from $mirror."

  if command -v sha256sum >/dev/null 2>&1; then
    actual="$(sha256sum "$tarball" | awk '{print $1}')"
  elif command -v shasum >/dev/null 2>&1; then
    actual="$(shasum -a 256 "$tarball" | awk '{print $1}')"
  else
    die "Neither sha256sum nor shasum is available to verify the Node.js download."
  fi
  [ "$actual" = "$expected" ] || die "SHA-256 mismatch for $archive. Refusing to install an unverified Node.js build."

  mkdir -p "$node_base" "$user_bin"
  tar -xzf "$tarball" -C "$node_base"
  node_dir="$node_base/${archive%.tar.gz}"
  [ -x "$node_dir/bin/node" ] || die "Unexpected Node.js archive layout: $node_dir/bin/node not found."
  for tool in node npm npx corepack; do
    if [ -e "$node_dir/bin/$tool" ]; then
      ln -sf "$node_dir/bin/$tool" "$user_bin/$tool"
    fi
  done
  export PATH="$user_bin:$PATH"
  hash -r 2>/dev/null || true
  say "Installed Node.js $(node --version) → $node_dir"
fi

package_spec="${RAMCP_PACKAGE_SPEC:-remote-access-mcp}"
npm_prefix="$(npm prefix -g 2>/dev/null || true)"
if [ "$need_node_install" -eq 1 ]; then
  # The bootstrapped Node lives in a versioned directory that is not on the
  # user's future PATH. Install the package into the prefix that owns the
  # advertised user_bin, so ~/.local/bin/ramcp (or /usr/local/bin/ramcp)
  # exists in new shells, not only inside the versioned Node directory.
  install_prefix="${user_bin%/bin}"
  say "Installing $package_spec globally with npm (prefix: $install_prefix)..."
  npm install -g "$package_spec" --prefix "$install_prefix" --no-audit --no-fund --silent
elif [ -n "$npm_prefix" ] && [ -w "$npm_prefix" ]; then
  install_prefix="$npm_prefix"
  say "Installing $package_spec globally with npm (prefix: $install_prefix)..."
  npm install -g "$package_spec" --no-audit --no-fund --silent
else
  install_prefix="${HOME}/.local"
  mkdir -p "$install_prefix"
  warn "The system npm prefix is not writable; installing into $install_prefix instead (no sudo required)."
  npm install -g "$package_spec" --prefix "$install_prefix" --no-audit --no-fund --silent
fi

ramcp_bin="${install_prefix}/bin/ramcp"
if [ ! -x "$ramcp_bin" ]; then
  ramcp_bin="${user_bin}/ramcp"
fi
[ -x "$ramcp_bin" ] || die "npm finished but the ramcp executable was not found. Check your npm global prefix."
installed_version="$("$ramcp_bin" --version 2>/dev/null || printf 'installed')"
say "Installed ramcp v${installed_version} → $ramcp_bin"

ramcp_dir="${ramcp_bin%/*}"
case ":${PATH}:" in
  *":${ramcp_dir}:"*) ;;
  *)
    printf '\n%s%s is not on PATH for this session.%s\n' "$BOLD" "$ramcp_dir" "$NC"
    # The $PATH below is part of the instruction printed to the user.
    # shellcheck disable=SC2016
    printf '  bash/zsh/sh:  export PATH="%s:$PATH"\n' "$ramcp_dir"
    printf '  fish:         fish_add_path "%s"\n' "$ramcp_dir"
    ;;
esac

printf '\n%sNext steps:%s\n' "$BOLD" "$NC"
cat <<'EOF'
  1. ramcp init                          # generate config + first token
  2. ramcp policy allow ~/Projects       # what the AI may access
  3. ramcp tunnel --stable               # fixed HTTPS URL via Tailscale Funnel
     or: ramcp tunnel                    # ephemeral URL (no Tailscale account)
  4. ramcp url                           # ready-to-use connector URL
  5. ramcp doctor                        # check everything

For a persistent service: ramcp service install --tunnel --stable
Docs: https://github.com/AmirAliManzar/remote-access-mcp
EOF
