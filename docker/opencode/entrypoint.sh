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

# The server's password: the dispatch env (the ELM generates per pod) or a
# per-boot random — either way the worker reads the SAME env for its calls.
export OPENCODE_SERVER_PASSWORD="${SLOP_OPENCODE_PASSWORD:-$(openssl rand -hex 16 2>/dev/null || head -c 16 /dev/urandom | od -An -tx1 | tr -d ' \n')}"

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

# The inference override (the ELM's control panel → the dispatch env), in
# two generations:
#   1. The multi-provider contract: INFERENCE_API_KEY_<P> /
#      INFERENCE_HOST_<P> per provider + SLOP_APPROVED_MODELS
#      (provider-qualified) + SLOP_DEFAULT_MODEL. When ANY
#      INFERENCE_API_KEY_* exists the provider map is REBUILT from the
#      envs — the baked "hyper" entry is the fallback only when the env
#      set is empty.
#   2. The legacy flat shorthand: SLOP_INFERENCE_HOST / SLOP_INFERENCE_API_KEY
#      — the single "hyper" entry's overrides (kept for an older ELM).
# Endpoints default per provider (the table lives inside the node patcher —
# it reads the env directly); a custom provider needs both fields.

patch_config() { # <config-path> <host-override|-> <models-csv> <default-model|->
  PATCH_HOST="$2" PATCH_MODELS="$3" PATCH_DEFAULT="$4" PATCH_PATH="$1" node <<'NODEEOF'
    const fs = require("fs");
    const host = process.env.PATCH_HOST, modelsCsv = process.env.PATCH_MODELS, defaultModel = process.env.PATCH_DEFAULT;
    const cfg = JSON.parse(fs.readFileSync(process.env.PATCH_PATH, "utf8"));
    cfg.provider = cfg.provider ?? {};
    for (const [name, prov] of Object.entries(cfg.provider)) {
      if (host && host !== "-" && prov.options?.baseURL) prov.options.baseURL = host;
      for (const m of (modelsCsv ?? "").split(",").map(s => s.trim()).filter(Boolean)) {
        // Provider-qualified ids group under their provider; bare ids ride
        // the baked/default provider (the merge never drops the defaults).
        if (!m.includes("/") && prov.models) if (!prov.models[m]) prov.models[m] = {};
      }
    }
    // The MCP surface: the ELM's tools for the agent. The token rides the
    // custom header — the platform's JWT filter 403s every Authorization:
    // Bearer on the element's paths before the element's own validator runs.
    // (v2's Mcp.RemoteConfig schema: {type,url,headers,disabled,codemode} —
    // no `enabled` key; absent = enabled.)
    const elm = process.env.SLOP_ELM_URL, oidc = process.env.SLOP_OIDC_TOKEN;
    if (elm && oidc) {
      cfg.mcp = cfg.mcp ?? {};
      cfg.mcp.slopbot = {
        type: "remote",
        url: `${elm.replace(/\/+$/, "")}/slop/api/mcp`,
        headers: { "X-Slop-Oidc-Token": oidc },
      };
    }
    if (defaultModel && defaultModel !== "-") cfg.model = defaultModel;
    fs.writeFileSync(process.env.PATCH_PATH, JSON.stringify(cfg, null, 2));
NODEEOF
}

# --- generation 1: the multi-provider env scan ---
PROVIDER_KEYS="$(env | grep -oE '^INFERENCE_API_KEY_[A-Za-z0-9_]+' | sed 's/^INFERENCE_API_KEY_//' | sort -u || true)"
if [ -n "$PROVIDER_KEYS" ] && ! command -v node >/dev/null 2>&1; then
  log "FATAL: inference providers are configured but node is unavailable for the config merge"
  exit 1
fi
if [ -n "$PROVIDER_KEYS" ]; then
  mkdir -p /workspace/slops/.opencode-state
  RUNTIME_CONFIG="/workspace/slops/.opencode-state/opencode.json"
  cp "${OPENCODE_CONFIG}" "$RUNTIME_CONFIG"
  # node scans the env directly (the keys/values never round-trip through argv)
  PROVIDERS_JSON="$(CONFIG_PATH="$RUNTIME_CONFIG" node <<'NODEEOF'
    const fs = require("fs");
    const defaults = {
      hyper: "https://hyper.charm.land/v1",
      opencode: "https://opencode.ai/zen/v1",
      anthropic: "https://api.anthropic.com/v1",
      openrouter: "https://openrouter.ai/api/v1",
      groq: "https://api.groq.com/openai/v1",
      mistral: "https://api.mistral.ai/v1",
      deepseek: "https://api.deepseek.com/v1",
    };
    const out = {};
    for (const [k, key] of Object.entries(process.env)) {
      if (!k.startsWith("INFERENCE_API_KEY_")) continue;
      const suffix = k.slice("INFERENCE_API_KEY_".length);
      const name = suffix.toLowerCase().replace(/_/g, "-");
      const baseURL = process.env["INFERENCE_HOST_" + suffix] || defaults[name];
      if (!baseURL) {
        console.error(`FATAL: no endpoint for provider "${name}" — set INFERENCE_HOST_${suffix} (a custom provider needs its host)`);
        process.exit(3);
      }
      out[name] = { npm: "@ai-sdk/openai-compatible", name, options: { baseURL, apiKey: key } };
    }
    process.stdout.write(JSON.stringify(out));
NODEEOF
  )"
  if [ -z "$PROVIDERS_JSON" ]; then
    log "FATAL: the provider env expansion failed (see the node error above)"
    exit 1
  fi
  node -e '
    const fs = require("fs");
    const [p, providersJson] = process.argv.slice(1);
    const cfg = JSON.parse(fs.readFileSync(p, "utf8"));
    cfg.provider = providersJson ? JSON.parse(providersJson) : cfg.provider;
    // Bare catalog ids ride the DEFAULT provider: the provider of the
    // default model, then hyper, then the first present.
    const dm = process.env.SLOP_DEFAULT_MODEL ?? "";
    const dmProv = dm.includes("/") ? dm.slice(0, dm.indexOf("/")) : "";
    const bareTarget = (dmProv && cfg.provider[dmProv]) ? dmProv
      : (cfg.provider.hyper ? "hyper" : (Object.keys(cfg.provider)[0] ?? ""));
    for (const m of (process.env.SLOP_APPROVED_MODELS ?? "").split(",").map(s => s.trim()).filter(Boolean)) {
      const slash = m.indexOf("/");
      const prov = slash > 0 ? m.slice(0, slash) : bareTarget;
      const modelId = slash > 0 ? m.slice(slash + 1) : m; // the models map keys are BARE ids
      if (!prov || !cfg.provider[prov] || !modelId) continue;
      cfg.provider[prov].models = cfg.provider[prov].models ?? {};
      if (!cfg.provider[prov].models[modelId]) cfg.provider[prov].models[modelId] = {};
    }
    if (process.env.SLOP_DEFAULT_MODEL) cfg.model = process.env.SLOP_DEFAULT_MODEL;
    // The MCP surface (the generation-1 path never ran patch_config, so the
    // merge lives here too): the ELM's tools for the agent. The token rides
    // the custom header (the platform's JWT filter 403s Authorization:
    // Bearer on the element's paths). v2's Mcp.RemoteConfig schema:
    // {type,url,headers,disabled,codemode} — no `enabled` key.
    const elm = process.env.SLOP_ELM_URL, oidc = process.env.SLOP_OIDC_TOKEN;
    if (elm && oidc) {
      cfg.mcp = cfg.mcp ?? {};
      cfg.mcp.slopbot = {
        type: "remote",
        url: `${elm.replace(/\/+$/, "")}/slop/api/mcp`,
        headers: { "X-Slop-Oidc-Token": oidc },
      };
    }
    fs.writeFileSync(p, JSON.stringify(cfg, null, 2));
  ' "$RUNTIME_CONFIG" "$PROVIDERS_JSON"
  export OPENCODE_CONFIG="$RUNTIME_CONFIG"
  log "the provider map rebuilt from the dispatch env ($(echo "$PROVIDER_KEYS" | wc -l) providers); approved models: ${SLOP_APPROVED_MODELS:-none}; default: ${SLOP_DEFAULT_MODEL:-the config default}"
elif [ -n "${SLOP_INFERENCE_HOST:-}" ] || [ -n "${SLOP_APPROVED_MODELS:-}" ]; then
  # --- generation 2: the legacy flat shorthand (an older ELM) ---
  HOST="${SLOP_INFERENCE_HOST:-}"
  MODELS="${SLOP_APPROVED_MODELS:-}"
  [ -n "$HOST" ] && log "inference host overridden from the dispatch env: $HOST"
  [ -n "$MODELS" ] && log "approved models from the dispatch env: $MODELS"
  if command -v node >/dev/null 2>&1; then
    mkdir -p /workspace/slops/.opencode-state
    patch_config "${OPENCODE_CONFIG}" "${HOST:--}" "$MODELS" "-" || {
      RUNTIME_CONFIG="/workspace/slops/.opencode-state/opencode.json"
      cp "${OPENCODE_CONFIG}" "$RUNTIME_CONFIG"
      patch_config "$RUNTIME_CONFIG" "${HOST:--}" "$MODELS" "-"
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
