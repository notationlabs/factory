set -eu
if ! command -v curl >/dev/null 2>&1; then
  apt-get update
  apt-get install -y --no-install-recommends ca-certificates curl
  rm -rf /var/lib/apt/lists/*
fi
archive="codex-package-$(uname -m)-unknown-linux-musl.tar.gz"
mkdir -p /opt/codex
dir="$(mktemp -d /opt/codex/.setup.XXXXXXXX)"
trap 'rm -rf "$dir"' EXIT
curl -fsSL "https://github.com/openai/codex/releases/latest/download/$archive" -o "$dir/package.tar.gz"
tar --no-same-owner -xzf "$dir/package.tar.gz" -C /opt/codex
ln -sf /opt/codex/bin/codex /usr/local/bin/codex
export CODEX_HOME="$dir"
codex --version
/opt/codex/bin/codex-code-mode-host --help >/dev/null
/opt/codex/bin/codex-exec-server --help >/dev/null
