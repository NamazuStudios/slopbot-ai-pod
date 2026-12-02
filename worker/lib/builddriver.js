// The build-mode driver: the worker holds the OIDC token and sits next to
// the opencode server — it polls the ELM's MCP for a brief, then drives an
// opencode session to execute it. The agent's own MCP calls (slops.create)
// go through the security proxy (the JWT validated against the element's
// JWKS).
//
// Loop: MCP builds.next → a brief? → POST /session + prompt (the model: the
// brief's provider-qualified id) → the NUDGE loop: watch the session's
// liveness; a quiet session gets interrupted + told to "keep working, big
// dawg" (the designer's field-tested phrase — a resume keeps the agent's
// whole context, a fresh session would throw it away); nudges that can't
// revive it within the consecutive-stall window fail the build honestly
// (the mulligan credits back). The completion check polls builds.status —
// 'complete' breaks the loop and the ELM's buildDone exits the pod.

import { log } from './lease-log.js';

const warn = (...parts) => console.warn('[build-driver]', ...parts);

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

// The nudge knobs (the designer's ruling): a quiet session is nudged every
// ~45s (the 30-60s window); nudges that don't revive it within 10 minutes
// of CONSECUTIVE quiet fail the build; the 12-minute absolute ceiling is
// the backstop above everything.
const NUDGE_EVERY_MS = 45_000;
const NUDGE_STALL_LIMIT_MS = 600_000;
const BUILD_CEILING_MS = 720_000;
const NUDGE_TEXT = 'keep working, big dawg — finish the slop and call slops.create. Do not start over.';
const HEARTBEAT_MS = 30_000;

export class BuildDriver {
  constructor(config, options = {}) {
    this.elmUrl = (config.elmUrl ?? config.elementsUrl ?? '').replace(/\/+$/, '');
    this.token = config.oidcToken ?? '';
    this.opencodeUrl = config.opencodeUrl ?? 'http://127.0.0.1:4096';
    this.opencodePassword = config.opencodePassword ?? '';
    this.mode = config.mode ?? 'build';
    this.pollMs = options.pollMs ?? 10_000;
    this.log = options.log ?? log;
    this.stopped = false;
  }

  get enabled() { return this.mode === 'build' && this.elmUrl && this.token; }

  async mcpCall(name, args = {}) {
    // The token rides X-Slop-Oidc-Token: the platform's JWT filter 403s
    // every Authorization: Bearer on the element's paths before the
    // element's own validator runs.
    const res = await fetch(`${this.elmUrl}/slop/api/mcp`, {
      method: 'POST',
      signal: AbortSignal.timeout(30_000),
      headers: {
        'Content-Type': 'application/json',
        'X-Slop-Oidc-Token': this.token,
      },
      body: JSON.stringify({
        jsonrpc: '2.0', id: Math.random().toString(36).slice(2, 8),
        method: 'tools/call', params: { name, arguments: args },
      }),
    });
    if (!res.ok) throw new Error(`mcp ${name}: HTTP ${res.status}`);
    const body = await res.json();
    if (body.error) throw new Error(`mcp ${name}: ${body.error.message ?? 'error'}`);
    return body.result;
  }

  briefText(brief) {
    // The task prompt: the brief is FULLY inline (the driver already holds
    // the build — the slot is the reservation). The agent must NOT call
    // builds.next: the round-trip costs a turn, and the opencode v2
    // provider layer hangs on a session's SECOND model call (seen live,
    // 100% of multi-turn sessions) — one-turn builds are the reliable kind.
    const prompt = brief?.prompt ?? brief?.text ?? '';
    const model = brief?.model ?? '';
    const notes = brief?.agentInstructions ?? brief?.agentNotes ?? '';
    return [
      'You are the SlopBot build agent. Read AGENTS.md in your working directory first.',
      'THIS build is already reserved for you — do NOT call builds.next (it would hang the session).',
      'Write the slop code per the brief below, then create it via MCP (slops.create) —',
      'ideally in a single turn: read the contract, write, create. Do not explore beyond the contract.',
      '',
      `The prompt: ${prompt}`,
      model && model !== 'agent default' ? `The model (for your own reference — report it in the meta): ${model}` : '',
      notes ? `The streamer's agent notes: ${notes}` : '',
      'When the slop is created (or the build fails), say so plainly.',
    ].filter(Boolean).join('\n');
  }

  /** The Basic auth headers for the opencode server (the v2 server 401s without it). */
  get authHdrs() {
    return this.opencodePassword
      ? { 'authorization': 'Basic ' + Buffer.from(`opencode:${this.opencodePassword}`).toString('base64') }
      : {};
  }

  /** The build's cost report — the driver reads the opencode session's
   * actuals after the turn and reports via the builds.metrics MCP tool
   * (the agent never sees its own session's cost). Best-effort: a lost
   * report never fails a build. */
  async reportMetrics(itemId, sessionId, model) {
    if (!itemId) return;
    try {
      const res = await fetch(`${this.opencodeUrl}/api/session/${sessionId}`, {
        headers: this.authHdrs, signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) return;
      const s = (await res.json()).data;
      const dur = s.time?.created && s.time?.updated ? s.time.updated - s.time.created : undefined;
      await this.mcpCall('builds.metrics', {
        itemId,
        model,
        durationMs: dur,
        tokensIn: s.tokens?.input,
        tokensOut: s.tokens?.output,
        tokensReasoning: s.tokens?.reasoning,
        cacheRead: s.tokens?.cache?.read,
        cacheWrite: s.tokens?.cache?.write,
        costUsd: s.cost,
      });
      this.log(`build metrics reported (${itemId}: $${(s.cost ?? 0).toFixed(4)}, ${dur != null ? Math.round(dur / 1000) + 's' : 'unknown duration'})`);
    } catch (e) {
      warn(`the metrics report failed: ${e.message}`);
    }
  }

  async opencodeSession(brief) {
    // OpenCode v2's server API: routes under /api, responses ride a
    // {data: …} envelope, the prompt body carries top-level `text`, and the
    // password is enforced on every route (401 without it — probed live).
    const hdrs = {
      'Content-Type': 'application/json',
      ...this.authHdrs,
    };
    // create the session
    const created = await fetch(`${this.opencodeUrl}/api/session`, {
      method: 'POST', headers: hdrs, signal: AbortSignal.timeout(60_000),
      body: JSON.stringify({}),
    });
    if (!created.ok) throw new Error(`opencode /session: HTTP ${created.status}`);
    const session = (await created.json()).data;
    // the model: the brief's provider-qualified id → {providerID, modelID}
    const model = (brief?.model ?? '').includes('/')
      ? { providerID: brief.model.slice(0, brief.model.indexOf('/')), modelID: brief.model.slice(brief.model.indexOf('/') + 1) }
      : undefined;
    const prompt = await fetch(`${this.opencodeUrl}/api/session/${session.id}/prompt`, {
      method: 'POST', headers: hdrs, signal: AbortSignal.timeout(60_000),
      body: JSON.stringify({
        text: this.briefText(brief),
        ...(model ? { model } : {}),
      }),
    });
    if (!prompt.ok) throw new Error(`opencode prompt: HTTP ${prompt.status}`);
    this.log(`build driven into opencode session ${session.id} (model: ${brief?.model ?? 'default'})`);
    return session.id;
  }

  /** The session's liveness, from the AGENT's own output — user prompts
   * (the initial brief AND the nudges) never count, or every nudge would
   * look like life and the consecutive-stall bound could never accumulate.
   * Live = a new agent/tool message since the previous poll, or any tool
   * part still in the 'running' state. */
  async liveness(sessionId, lastAgentMsg) {
    try {
      const m = await fetch(`${this.opencodeUrl}/api/session/${sessionId}/message`, {
        headers: this.authHdrs, signal: AbortSignal.timeout(15_000),
      });
      if (m.status === 404) return { gone: true };
      if (!m.ok) return { live: false };
      const msgs = (await m.json()).data ?? [];
      let latest = 0, runningTool = null;
      for (const msg of msgs) {
        if (msg.type === 'user' || msg.role === 'user') continue;
        const t = Math.max(
          msg.time?.created ?? (typeof msg.time === 'number' ? msg.time : 0),
          msg.time?.updated ?? 0,
        );
        latest = Math.max(latest, t);
        for (const p of (msg.content ?? [])) {
          if (p.type === 'tool' && p.state?.status === 'running') {
            runningTool = runningTool == null ? (p.id ?? true) : runningTool;
          }
        }
      }
      // runningTool returns the first running tool's id (or true); the CALLER
      // trusts it only briefly — an interrupted tool can stay 'running' in
      // the record forever, so a running state older than 5 minutes (with
      // no other signal) is NOT proof of life.
      return { live: runningTool != null || latest > lastAgentMsg, latest, runningTool };
    } catch (e) {
      warn(`the liveness poll failed: ${e.message}`);
      return { live: false }; // an unreachable server is NOT proof of life
    }
  }

  /** The nudge: kill the hung model call, tell the agent to keep working.
   * The resumed turn MUST carry the build's model — a bare prompt falls
   * back to the server's config default (hyper/prism), the wrong model. */
  async nudge(sessionId, model) {
    const hdrs = { 'Content-Type': 'application/json', ...this.authHdrs };
    try {
      await fetch(`${this.opencodeUrl}/api/session/${sessionId}/interrupt`, {
        method: 'POST', headers: this.authHdrs, signal: AbortSignal.timeout(15_000),
      });
    } catch (_) { /* best-effort — the interrupt's failure doesn't stop the nudge */ }
    const prompt = await fetch(`${this.opencodeUrl}/api/session/${sessionId}/prompt`, {
      method: 'POST', headers: hdrs, signal: AbortSignal.timeout(30_000),
      body: JSON.stringify({ text: NUDGE_TEXT, ...(model ? { model } : {}) }),
    });
    if (!prompt.ok) warn(`the nudge prompt: HTTP ${prompt.status}`);
  }

  /** The build's status via the ELM (also the driver's liveness heartbeat —
   * the engine's idle watchdog stays fed while the driver shepherds, live
   * or stalling; it only ever fires on a DEAD driver). */
  async buildStatus(itemId) {
    try {
      const res = await this.mcpCall('builds.status', { itemId });
      const t = res?.content?.[0]?.text ?? '{}';
      return JSON.parse(t);
    } catch (e) {
      warn(`the status poll failed: ${e.message}`);
      return null;
    }
  }

  /** One session per build — nudged until it completes, fails, or exhausts
   * the designer's bounds (10 min of consecutive quiet, or the 12-minute
   * absolute ceiling). NEVER re-driven: a fresh session would throw away
   * everything the agent already did. */
  async driveSession(brief) {
    const itemId = brief.itemId ?? brief.id;
    const model = (brief?.model ?? '').includes('/')
      ? { providerID: brief.model.slice(0, brief.model.indexOf('/')), modelID: brief.model.slice(brief.model.indexOf('/') + 1) }
      : undefined;
    const sessionId = await this.opencodeSession(brief);
    const deadline = Date.now() + BUILD_CEILING_MS;
    let stallSince = null;    // when the current quiet stretch began (null = the session's live)
    let runningSince = null;  // when we first saw the current tool enter 'running'
    let lastNudge = 0;
    let lastBeat = 0;
    let nudges = 0;
    let lastAgentMsg = 0;     // the newest agent message timestamp we've seen
    this.log(`driving ${sessionId} — the nudge loop is up (${NUDGE_EVERY_MS / 1000}s nudges, ${NUDGE_STALL_LIMIT_MS / 60_000} min stall limit, ${BUILD_CEILING_MS / 60_000} min ceiling)`);
    while (Date.now() < deadline && !this.stopped) {
      await sleep(this.pollMs);
      // The heartbeat + the completion check — 'complete' breaks the loop,
      // 'failed' means the ELM already decided (the watchdog or a fail call).
      if (Date.now() - lastBeat >= HEARTBEAT_MS) {
        lastBeat = Date.now();
        const st = await this.buildStatus(itemId);
        if (st && (st.status === 'complete' || st.status === 'failed')) {
          await this.reportMetrics(itemId, sessionId, brief?.model);
          return st.status;
        }
      }
      const sig = await this.liveness(sessionId, lastAgentMsg);
      if (sig.gone) {
        this.log('the session is gone (the server dropped it) — the ELM decides');
        return 'gone';
      }
      if (sig.latest > lastAgentMsg) {
        lastAgentMsg = sig.latest;
        runningSince = null;  // fresh agent output — the running trust resets
        stallSince = null;    // the agent spoke — the consecutive clock resets
        continue;
      }
      if (sig.runningTool != null) {
        // A tool executing is alive by definition — but only TRUST the state
        // for 5 minutes (an interrupted tool stays 'running' in the record
        // forever; the interrupt+re-prompt is the remedy for those too).
        runningSince ??= Date.now();
        if (Date.now() - runningSince < 300_000) { stallSince = null; continue; }
        this.log(`a tool has been 'running' for 5+ min with no agent output — treating it as dead`);
        runningSince = null;  // fall through to the quiet path (the nudge's interrupt clears it)
      } else {
        runningSince = null;
      }
      // Quiet — and nudging is gated on the quiet being REAL: at least the
      // full interval since the last agent output (a burst-then-hang cycle
      // nudges from the hang's depth, never on the burst's heels).
      if (stallSince == null) stallSince = Date.now();
      if (Date.now() - stallSince >= NUDGE_STALL_LIMIT_MS) {
        this.log(`${nudges} nudges didn't revive it — ${NUDGE_STALL_LIMIT_MS / 60_000} min of consecutive quiet: failing the build`);
        await this.reportMetrics(itemId, sessionId, brief?.model);
        return 'stalled-out';
      }
      if (Date.now() - stallSince >= NUDGE_EVERY_MS && Date.now() - lastNudge >= NUDGE_EVERY_MS) {
        lastNudge = Date.now();
        nudges++;
        this.log(`stalled ${Math.round((Date.now() - stallSince) / 1000)}s — nudge #${nudges} (keep working, big dawg)`);
        await this.nudge(sessionId, model);
      }
    }
    this.log('the 12-minute ceiling hit — failing the build');
    await this.reportMetrics(itemId, sessionId, brief?.model);
    return 'ceiling';
  }

  async run() {
    if (!this.enabled) {
      this.log(`build driver idle (mode=${this.mode}${this.elmUrl ? '' : ', no ELM url'}${this.token ? '' : ', no token'})`);
      return;
    }
    this.log(`build driver up — polling ${this.elmUrl}/slop/api/mcp`);
    while (!this.stopped) {
      try {
        const result = await this.mcpCall('builds.next');
        // the tool's result: {content: [{type: text, text: the JSON brief}]}
        const text = result?.content?.[0]?.text ?? '';
        let brief = null;
        try { brief = text ? JSON.parse(text) : null; } catch (_) { brief = text ? { prompt: text } : null; }
        if (!brief || brief.empty || brief.none) { await sleep(this.pollMs); continue; }
        this.log('a brief is available — driving opencode');
        const outcome = await this.driveSession(brief);
        this.log(`the drive outcome: ${outcome}`);
        if (outcome === 'stalled-out') {
          try { await this.mcpCall('builds.fail', { reason: 'the agent stalled — the nudges did not revive it within 10 minutes' }); } catch (e) { warn(`builds.fail: ${e.message}`); }
        } else if (outcome === 'ceiling') {
          try { await this.mcpCall('builds.fail', { reason: 'the build exceeded the 12-minute ceiling' }); } catch (e) { warn(`builds.fail: ${e.message}`); }
        }
        await sleep(this.pollMs);
      } catch (e) {
        warn(`the loop: ${e.message}`);
        await sleep(this.pollMs);
      }
    }
  }

  stop() { this.stopped = true; }
}
