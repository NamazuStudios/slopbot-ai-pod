#!/usr/bin/env bash
# SlopBot OpenCode sidecar entrypoint.
#
# Loads the Hyper inference key from the mounted secret file into the env
# (the baked opencode.json references it via {env:HYPER_API_KEY}), prepares
# the writable state paths under the slop workdir, and execs `opencode serve`
# bound to 127.0.0.1 at the FIXED port — no port discovery, no other
# listener: the pod's security proxy is the only door, and it authenticates
# every request.

set -euo pipefail

log() { printf '{"ts":"%s","component":"slopbot-opencode","message":"%s"}\n' "$(date -u +%FT%TZ)" "$1"; }

if [ -z "${HYPER_INFERENCE_KEY_FILE:-}" ] || [ ! -f "$HYPER_INFERENCE_KEY_FILE" ]; then
  log "FATAL: HYPER_INFERENCE_KEY_FILE must point at the mounted Hyper key secret (got '${HYPER_INFERENCE_KEY_FILE:-unset}')"
  exit 1
fi
if [ ! -f "${OPENCODE_CONFIG:-}" ]; then
  log "FATAL: OPENCODE_CONFIG (${OPENCODE_CONFIG:-unset}) is missing — the image's baked model config is required"
  exit 1
fi

export HYPER_API_KEY
HYPER_API_KEY="$(tr -d '\r\n' < "$HYPER_INFERENCE_KEY_FILE")"

# The inference override (the ELM's control panel → the dispatch env): a
# custom API key replaces the Hyper key, and a custom host rewrites the
# baked baseURL. Empty/unset = the baked Hyper default stands.
if [ -n "${SLOP_INFERENCE_API_KEY:-}" ]; then
  export HYPER_API_KEY="$SLOP_INFERENCE_API_KEY"
  log "inference key overridden from the dispatch env (SLOP_INFERENCE_API_KEY)"
fi
if [ -n "${SLOP_INFERENCE_HOST:-}" ] || [ -n "${SLOP_APPROVED_MODELS:-}" ]; then
  HOST="${SLOP_INFERENCE_HOST:-}"
  MODELS="${SLOP_APPROVED_MODELS:-}"
  [ -n "$HOST" ] && log "inference host overridden from the dispatch env: $HOST"
  [ -n "$MODELS" ] && log "approved models from the dispatch env: $MODELS"
  MODELS="${SLOP_APPROVED_MODELS:-}"
  # Rewrite the baked config's baseURL in place (the OPENCODE_CONFIG file is
  # the image's baked copy mounted read-only in some deployments — patch a
  # copy to the writable state and repoint when the in-place write fails).
  if command -v node >/dev/null 2>&1; then
    node -e '
      const fs = require("fs");
      const p = process.argv[1], host = process.argv[2], models = (process.argv[3] ?? "").split(",").map(s => s.trim()).filter(Boolean);
      const cfg = JSON.parse(fs.readFileSync(p, "utf8"));
      for (const [name, prov] of Object.entries(cfg.provider ?? {})) {
        if (host && prov.options?.baseURL) prov.options.baseURL = host;
        // The approved-model catalog: each model becomes runnable on the
        // provider (merge — never drop the baked defaults).
        for (const m of models) if (!prov.models[m]) prov.models[m] = {};
      }
      fs.writeFileSync(p, JSON.stringify(cfg, null, 2));
    ' "${OPENCODE_CONFIG}" "$HOST" "$MODELS" || {
      RUNTIME_CONFIG="/workspace/slops/.opencode-state/opencode.json"
      cp "${OPENCODE_CONFIG}" "$RUNTIME_CONFIG"
      node -e '
        const fs = require("fs");
        const p = process.argv[1], host = process.argv[2], models = (process.argv[3] ?? "").split(",").map(s => s.trim()).filter(Boolean);
        const cfg = JSON.parse(fs.readFileSync(p, "utf8"));
        for (const [name, prov] of Object.entries(cfg.provider ?? {})) {
          if (host && prov.options?.baseURL) prov.options.baseURL = host;
          for (const m of models) if (!prov.models[m]) prov.models[m] = {};
        }
        fs.writeFileSync(p, JSON.stringify(cfg, null, 2));
      ' "$RUNTIME_CONFIG" "$HOST" "$MODELS"
      export OPENCODE_CONFIG="$RUNTIME_CONFIG"
    }
    log "patched the opencode config (baseURL → ${HOST:-unchanged}; approved models: ${MODELS:-none added})"
  else
    log "FATAL: SLOP_INFERENCE_HOST/SLOP_APPROVED_MODELS set but node is unavailable for the config rewrite"
    exit 1
  fi
fi

OPENCODE_BIN=/opt/opencode/.opencode/bin/opencode
if [ ! -x "$OPENCODE_BIN" ]; then
  log "FATAL: opencode binary not found at $OPENCODE_BIN"
  exit 1
fi

# Everything opencode writes lands under the one writable mount (the slop
# workdir emptyDir): its state home lives in a hidden subdir, the session's
# working directory is /workspace/slops itself.
mkdir -p \
  "${XDG_CACHE_HOME:-/workspace/slops/.opencode-state/cache}" \
  "${XDG_CONFIG_HOME:-/workspace/slops/.opencode-state/config}" \
  "${XDG_DATA_HOME:-/workspace/slops/.opencode-state/data}" \
  "${XDG_STATE_HOME:-/workspace/slops/.opencode-state/state}" \
  /workspace/slops/.slop-builds

# Seed the agent contract (copy-if-absent — a fresher ELM-pushed copy wins;
# nothing else is ever seeded: the agent downloads its own references via
# MCP). The thin forwarder no longer does this — the contract is the
# sidecar's own.
if [ ! -f /workspace/slops/AGENTS.md ]; then
  cp /etc/slopbot/slops-AGENTS.md /workspace/slops/AGENTS.md
  log "seeded /workspace/slops/AGENTS.md (agent contract)"
fi

log "serving OpenCode v2 on 127.0.0.1:${OPENCODE_PORT:-4096} (loopback only, behind the security proxy)"
cd /workspace/slops
exec "$OPENCODE_BIN" serve --port "${OPENCODE_PORT:-4096}" --hostname 127.0.0.1
