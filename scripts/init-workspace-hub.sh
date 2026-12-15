#!/usr/bin/env bash
# Idempotently initialize or update the local Persona multi-repo workspace hub
# (~/workspace-hub + ~/workspace + ~/.agents/skills/persona-workspace + Persona Hub credentials).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
TEMPLATE_DIR="$REPO_ROOT/templates/workspace-hub"

HUB_DIR="${HOME}/workspace-hub"
WORKSPACE_DIR="${HOME}/workspace"
SKILL_DIR="${HOME}/.agents/skills"
CONFIG_PATH="${HOME}/.config/workspace-hub/persona.json"
LINK_JSON="${HOME}/.persona/link.json"
INIT_GIT=1
INIT_CONFIG=1
FORCE_CONFIG=0

usage() {
  cat <<'EOF'
Usage: init-workspace-hub.sh [options]

Options:
  --hub-dir <dir>         Target management hub directory (default: ~/workspace-hub)
  --workspace-dir <dir>   Target project container directory (default: ~/workspace)
  --skill-dir <dir>       Target skills directory for symlink (default: ~/.agents/skills)
  --config-path <file>    Target Persona Hub config JSON (default: ~/.config/workspace-hub/persona.json)
  --link-json <file>      Source Persona link.json (default: ~/.persona/link.json)
  --no-git                Skip `git init` in hub directory
  --no-config             Skip generating persona.json from ~/.persona/link.json
  --force-config          Overwrite existing persona.json from ~/.persona/link.json
  -h, --help              Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --hub-dir) HUB_DIR="$2"; shift 2 ;;
    --workspace-dir) WORKSPACE_DIR="$2"; shift 2 ;;
    --skill-dir) SKILL_DIR="$2"; shift 2 ;;
    --config-path) CONFIG_PATH="$2"; shift 2 ;;
    --link-json) LINK_JSON="$2"; shift 2 ;;
    --no-git) INIT_GIT=0; shift ;;
    --no-config) INIT_CONFIG=0; shift ;;
    --force-config) FORCE_CONFIG=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
done

if [[ ! -d "$TEMPLATE_DIR" ]]; then
  echo "Error: template directory not found: $TEMPLATE_DIR" >&2
  exit 1
fi

mkdir -p \
  "$HUB_DIR/repos" \
  "$HUB_DIR/scripts" \
  "$HUB_DIR/skills/persona-workspace" \
  "$HUB_DIR/templates" \
  "$WORKSPACE_DIR"

# Sync template files without touching local state (repos/, repositories.json, projects.json).
for rel in \
  ".gitignore" \
  "AGENTS.md" \
  "README.md" \
  "scripts/persona_workspace.py" \
  "skills/persona-workspace/SKILL.md" \
  "templates/project-scope.md"; do
  cp "$TEMPLATE_DIR/$rel" "$HUB_DIR/$rel"
done
chmod +x "$HUB_DIR/scripts/persona_workspace.py"

# Symlink skill so Persona Main Chat and agents discover `persona-workspace`.
mkdir -p "$SKILL_DIR"
ln -sfn "$HUB_DIR/skills/persona-workspace" "$SKILL_DIR/persona-workspace"

# Initialize local git repo for ~/workspace-hub if not already a git repo.
if [[ "$INIT_GIT" -eq 1 && ! -d "$HUB_DIR/.git" ]]; then
  git -C "$HUB_DIR" init -b main >/dev/null
fi

# Bootstrap ~/.config/workspace-hub/persona.json from ~/.persona/link.json when available.
CONFIG_STATUS="skipped"
if [[ "$INIT_CONFIG" -eq 1 ]]; then
  if [[ -f "$CONFIG_PATH" && "$FORCE_CONFIG" -eq 0 ]]; then
    CONFIG_STATUS="kept existing ($CONFIG_PATH)"
  elif [[ -f "$LINK_JSON" ]]; then
    mkdir -p "$(dirname "$CONFIG_PATH")"
    python3 - "$LINK_JSON" "$CONFIG_PATH" <<'PY'
import json, os, sys
from pathlib import Path

link_path, out_path = Path(sys.argv[1]), Path(sys.argv[2])
link = json.loads(link_path.read_text())
hub_url = (link.get("hub") or "").rstrip("/")
token = link.get("token") or ""
machine_id = link.get("machine") or "mac"
if not hub_url or not token:
    sys.exit(2)

existing = json.loads(out_path.read_text()) if out_path.is_file() else {}
cfg = {
    "hub_url": hub_url,
    "token": token,
    "machine_id": machine_id,
    "manager": existing.get("manager") or "assistant",
    "internal_hosts": existing.get("internal_hosts") or [],
    "ssh_rewrite_hosts": existing.get("ssh_rewrite_hosts") or [],
}
out_path.write_text(json.dumps(cfg, indent=2, ensure_ascii=False) + "\n")
os.chmod(out_path, 0o600)
PY
    CONFIG_STATUS="generated from $LINK_JSON ($CONFIG_PATH, chmod 600)"
  else
    CONFIG_STATUS="pending ($LINK_JSON not found yet; re-run after connecting Persona node)"
  fi
fi

cat <<EOF
Initialized Persona workspace hub:
  hub_dir:       $HUB_DIR
  workspace_dir: $WORKSPACE_DIR
  skill_link:    $SKILL_DIR/persona-workspace -> $HUB_DIR/skills/persona-workspace
  config:        $CONFIG_STATUS

Next:
  python3 "$HUB_DIR/scripts/persona_workspace.py" list
EOF
