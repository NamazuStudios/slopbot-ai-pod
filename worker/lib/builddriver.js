// The build-mode driver: the worker holds the OIDC token and sits next to
// the opencode server — it polls the ELM's MCP for a brief, then drives an
// opencode session to execute it. The agent's own MCP calls (builds.next,
// slops.create) go through the security proxy (the JWT validated against
// the element's JWKS).
//
// Loop: MCP builds.next → a brief? → POST /session + prompt_async (the
// model: the brief's provider-qualified id) → wait for the session to go
// idle → the ELM's buildDone broadcast exits the pod via the relay.

import { log } from './lease-log.js';

const warn = (...parts) => console.warn('[build-driver]', ...parts);

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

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

  async waitSessionIdle(sessionId, timeoutMs = 480_000) {
    // The completion signal is the ELM's buildDone broadcast — the worker's
    // relay exits the pod (exit 0) when it fires, so this wait just holds
    // the loop while the agent works. The STALL detector watches TWO
    // liveness signals — the session's time.updated (ticks on streaming
    // activity, even mid-reasoning) and the messages' last timestamp/count —
    // and only declares death when BOTH go quiet: a message-count-only
    // detector false-positived on a long reasoning stretch (a healthy turn
    // emits no new MESSAGE for minutes while it thinks). A true stall (the
    // opencode v2 provider stream hangs with no timeout — seen live on both
    // providers) interrupts and returns 'stalled' for the retry loop.
    const deadline = Date.now() + timeoutMs;
    let lastLive = Date.now();
    let lastCount = -1;
    let lastPing = 0;
    while (Date.now() < deadline && !this.stopped) {
      await sleep(this.pollMs);
      let live = 0;
      try {
        const s = await fetch(`${this.opencodeUrl}/api/session/${sessionId}`, {
          headers: this.authHdrs, signal: AbortSignal.timeout(15_000),
        });
        if (s.status === 404) return true; // the session's gone — done
        if (s.ok) live = Math.max(live, (await s.json()).data?.time?.updated ?? 0);
      } catch (e) {
        warn(`the session poll failed: ${e.message}`);
      }
      try {
        const m = await fetch(`${this.opencodeUrl}/api/session/${sessionId}/message`, {
          headers: this.authHdrs, signal: AbortSignal.timeout(15_000),
        });
        if (m.status === 404) return true;
        if (m.ok) {
          const msgs = (await m.json()).data ?? [];
          const lastT = msgs.length ? (msgs[msgs.length - 1]?.time?.created ?? 0) : 0;
          live = Math.max(live, lastT, msgs.length !== lastCount ? Date.now() : 0);
          lastCount = msgs.length;
        }
      } catch (e) {
        warn(`the message poll failed: ${e.message}`);
      }
      if (live) lastLive = Math.max(lastLive, live);
      // The liveness heartbeat: the agent's build phases (reading the
      // contract, writing the slop, testing locally) make ZERO MCP calls
      // for minutes — without this ping the engine's idle watchdog
      // false-killed healthy builds on MCP silence alone (seen live).
      if (live && Date.now() - lastPing > 30_000) {
        lastPing = Date.now();
        try { await this.mcpCall('builds.alive', {}); } catch (e) { warn(`the alive ping failed: ${e.message}`); }
      }
      if (Date.now() - lastLive > 180_000) {
        warn(`the session stalled (no liveness for 3 min) — interrupting`);
        try {
          await fetch(`${this.opencodeUrl}/api/session/${sessionId}/interrupt`, {
            method: 'POST', headers: this.authHdrs, signal: AbortSignal.timeout(15_000),
          });
        } catch (_) { /* best-effort — the session's going away either way */ }
        return 'stalled';
      }
    }
    return 'idle';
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
        if (!brief || brief.empty || brief.none) { this.stallRun = 0; await sleep(this.pollMs); continue; }
        this.log('a brief is available — driving opencode');
        const sessionId = await this.opencodeSession(brief);
        const outcome = await this.waitSessionIdle(sessionId);
        await this.reportMetrics(brief.itemId ?? brief.id, sessionId, brief?.model);
        if (outcome === 'stalled') {
          // The turn died mid-flight (the model stream hung — seen live
          // repeatedly at 25-50 messages). The generation slot still holds
          // the brief, so builds.next re-serves it: drive a FRESH session —
          // a free retry. Three consecutive stalls = the agent can't finish
          // this build: fail it honestly (the mulligan credits the burn back).
          this.stallRun = (this.stallRun ?? 0) + 1;
          if (this.stallRun >= 3) {
            this.log('3 consecutive stalled sessions — failing the build');
            try { await this.mcpCall('builds.fail', { reason: 'the agent stalled in 3 consecutive sessions' }); } catch (e) { warn(`builds.fail: ${e.message}`); }
            this.stallRun = 0;
          }
          await sleep(this.pollMs);
          continue;
        }
        this.stallRun = 0;
        this.log('the session went idle — the ELM decides (the buildDone exits the pod)');
        await sleep(this.pollMs);
      } catch (e) {
        warn(`the loop: ${e.message}`);
        await sleep(this.pollMs);
      }
    }
  }

  stop() { this.stopped = true; }
}
