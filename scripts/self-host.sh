#!/bin/sh
# Run from the checkout. Never replace an existing installation.
set -eu
cd "$(dirname "$0")/.."
name=favark
key_file="$HOME/.favark-key"
docker info >/dev/null
if docker container inspect "$name" >/dev/null 2>&1; then
  echo "Container $name already exists. Check docker ps -a before starting it." >&2
  exit 1
fi
if [ ! -e "$key_file" ]; then
  if docker volume inspect favark-data >/dev/null 2>&1; then
    echo "Restore $key_file for the existing favark-data volume first." >&2
    exit 1
  fi
  (umask 077; set -C; openssl rand -base64 32 > "$key_file")
fi
MF_SECRET_KEY=$(cat "$key_file")
if ! printf '%s\n' "$MF_SECRET_KEY" | grep -Eq '^[A-Za-z0-9+/]{43}=$' || [ "${#MF_SECRET_KEY}" -ne 44 ]; then
  echo "Invalid key in $key_file. Restore the original key." >&2
  exit 1
fi
docker build --target prod -t "$name" -f docker/Dockerfile .
# Provision the first account without relying on a token file generated on demand.
MF_SETUP_TOKEN=$(openssl rand -hex 24)
export MF_SECRET_KEY MF_SETUP_TOKEN
docker run -d --name "$name" -p 127.0.0.1:3000:3000 -e MF_DEPLOYMENT=selfhosted -e MF_SECRET_KEY -e MF_SETUP_TOKEN -v favark-data:/data "$name"
echo "http://127.0.0.1:3000"
if [ -t 1 ]; then
  printf 'Setup token (keep private): %s\n' "$MF_SETUP_TOKEN"
  printf 'Open http://127.0.0.1:3000 and complete first-time admin setup with this token.\n'
fi
