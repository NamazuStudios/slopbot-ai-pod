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
    // The task prompt: the agent reads AGENTS.md and works the brief via MCP.
    const prompt = brief?.prompt ?? brief?.text ?? '';
    const model = brief?.model ?? '';
    const notes = brief?.agentInstructions ?? brief?.agentNotes ?? '';
    return [
      'You are the SlopBot build agent. Read AGENTS.md in your working directory first.',
      'Take THIS build via MCP (builds.next returns it — it is already reserved for you),',
      'write the slop code per the brief, then create it via MCP (slops.create).',
      '',
      `The prompt: ${prompt}`,
      model && model !== 'agent default' ? `The model (for your own reference — report it in the meta): ${model}` : '',
      notes ? `The streamer's agent notes: ${notes}` : '',
      'When the slop is created (or the build fails), say so plainly.',
    ].filter(Boolean).join('\n');
  }

  async opencodeSession(brief) {
    // OpenCode v2's server API: routes under /api, responses ride a
    // {data: …} envelope, the prompt body carries top-level `text`, and the
    // password is enforced on every route (401 without it — probed live).
    const hdrs = {
      'Content-Type': 'application/json',
      ...(this.opencodePassword ? { 'authorization': 'Basic ' + Buffer.from(`opencode:${this.opencodePassword}`).toString('base64') } : {}),
    };
    // create the session
    const created = await fetch(`${this.opencodeUrl}/api/session`, {
      method: 'POST', headers: hdrs,
      body: JSON.stringify({}),
    });
    if (!created.ok) throw new Error(`opencode /session: HTTP ${created.status}`);
    const session = (await created.json()).data;
    // the model: the brief's provider-qualified id → {providerID, modelID}
    const model = (brief?.model ?? '').includes('/')
      ? { providerID: brief.model.slice(0, brief.model.indexOf('/')), modelID: brief.model.slice(brief.model.indexOf('/') + 1) }
      : undefined;
    const prompt = await fetch(`${this.opencodeUrl}/api/session/${session.id}/prompt`, {
      method: 'POST', headers: hdrs,
      body: JSON.stringify({
        text: this.briefText(brief),
        ...(model ? { model } : {}),
      }),
    });
    if (!prompt.ok) throw new Error(`opencode prompt: HTTP ${prompt.status}`);
    this.log(`build driven into opencode session ${session.id} (model: ${brief?.model ?? 'default'})`);
    return session.id;
  }

  async waitSessionIdle(sessionId, timeoutMs = 300_000) {
    // The completion signal is the ELM's buildDone broadcast — the worker's
    // relay exits the pod (exit 0) when it fires, so this wait just holds
    // the loop while the agent works. Poll the session's liveness lightly.
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline && !this.stopped) {
      await sleep(this.pollMs);
      try {
        const res = await fetch(`${this.opencodeUrl}/api/session/${sessionId}`, {
          headers: this.opencodePassword ? { 'authorization': 'Basic ' + Buffer.from('opencode:' + this.opencodePassword).toString('base64') } : {},
        });
        if (res.status === 404) return true; // the session's gone — done
      } catch (e) {
        warn(`the session poll failed: ${e.message}`);
      }
    }
    return false;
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
        const sessionId = await this.opencodeSession(brief);
        await this.waitSessionIdle(sessionId);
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
