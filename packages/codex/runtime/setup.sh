set -eu
if ! command -v curl >/dev/null 2>&1; then
  apt-get update
  apt-get install -y --no-install-recommends ca-certificates curl
  rm -rf /var/lib/apt/lists/*
fi
binary="codex-$(uname -m)-unknown-linux-musl"
dir="$(mktemp -d)"
trap 'rm -rf "$dir"' EXIT
curl -fsSL "https://github.com/openai/codex/releases/latest/download/$binary.tar.gz" -o "$dir/cli.tar.gz"
tar -xzf "$dir/cli.tar.gz" -C "$dir"
install -m 0755 "$dir/$binary" /usr/local/bin/codex
codex --version
