// Two context adapters behind one interface.
//
//   MekoMcpAdapter  — real Meko over MCP streamable HTTP (local open-source
//                     Meko, or Meko Cloud when a key is supplied via env).
//   LocalDevAdapter — in-memory keyword store for offline development and the
//                     static demo. It is labelled DEV everywhere it surfaces
//                     and its numbers are never reported as Meko numbers.
//
// Interface (all async):
//   init()                                    -> {mode, detail, datapackId?}
//   seedKnowledge(docs)                       -> [{id, status}]
//   startConversation({agentId,title,sessionId}) -> conversationId
//   addTraceTurn({conversationId, agentId, input, output, reasoning, plan, metadata, seed})
//   searchContext({conversationId, agentId, query, limit}) -> {hits:[{id,text,score,source}], raw}
//   searchKnowledge({conversationId, agentId, query, limit}) -> hits
//   addMemory({conversationId, agentId, text, metadata}) -> {id}
//   promoteMemory({conversationId, memoryIds})
//   putArtifact({conversationId, filename, contentType, bytes}) -> {id, contentHash}
//   getConversation({conversationId, agentId})

const enc = new TextEncoder();
export async function sha256Hex(data) {
  const bytes = typeof data === 'string' ? enc.encode(data) : data;
  const d = await globalThis.crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(d)].map(b => b.toString(16).padStart(2, '0')).join('');
}
export const b64 = bytes => {
  let s = ''; const u = bytes instanceof Uint8Array ? bytes : enc.encode(bytes);
  for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...u.subarray(i, i + 0x8000));
  return btoa(s);
};

/* ------------------------------- Meko MCP ------------------------------- */

export class MekoMcpAdapter {
  /**
   * @param {object} o
   * @param {string} o.url       MCP endpoint, e.g. http://127.0.0.1:7777/mcp
   *                             or https://mcp.mekodata.ai/mcp
   * @param {string} o.apiKey    local token (`meko token`) or Cloud API key.
   *                             Read from the environment by the server; never
   *                             committed, never sent to the browser.
   * @param {string} [o.datapackName]
   * @param {string} [o.datapackId] reuse an existing datapack instead of creating one
   */
  constructor({ url, apiKey, datapackName = 'custody', datapackId = null }) {
    if (!url || !apiKey) throw new Error('MekoMcpAdapter needs url and apiKey (from env)');
    Object.assign(this, { url, apiKey, datapackName, datapackId, session: null, rpcId: 0, calls: [] });
    this.mode = /127\.0\.0\.1|localhost/.test(url) ? 'meko-local' : 'meko-cloud';
  }

  // Every request is instrumented, failures included. An earlier version
  // recorded a call only after #rpc succeeded, so JSON-RPC/HTTP/network
  // errors threw before being counted and "0 failed" meant only "0 errors
  // in a response body". tools/call is recorded by call() (which also sees
  // body-level errors); initialize/tools-list/notify are recorded here.
  async #rpc(method, params, notify = false) {
    if (method === 'tools/call') return this.#rpcRaw(method, params, notify);
    const t0 = Date.now();
    try { const r = await this.#rpcRaw(method, params, notify);
      this.calls.push({ tool: method, ms: Date.now() - t0, ok: true }); return r;
    } catch (e) { this.calls.push({ tool: method, ms: Date.now() - t0, ok: false, error: e.message }); throw e; }
  }
  async #rpcRaw(method, params, notify = false) {
    const r = await fetch(this.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: `Bearer ${this.apiKey}`,
        'user-agent': 'custody-contextcon/0.1',
        ...(this.session ? { 'mcp-session-id': this.session } : {}),
      },
      body: JSON.stringify({ jsonrpc: '2.0', method, params, ...(notify ? {} : { id: ++this.rpcId }) }),
    });
    this.session = r.headers.get('mcp-session-id') || this.session;
    const text = await r.text();
    if (notify) return null;
    const frame = text.split('\n').find(l => l.startsWith('data:'))?.slice(5) || text;
    let j; try { j = JSON.parse(frame); } catch { throw new Error(`Meko ${method}: HTTP ${r.status} ${text.slice(0, 200)}`); }
    if (j.error) throw new Error(`Meko ${method}: ${JSON.stringify(j.error).slice(0, 300)}`);
    return j.result;
  }

  async call(name, args) {
    const t0 = Date.now();
    try {
      const r = await this.#rpc('tools/call', { name, arguments: args });
      const text = r?.content?.find(c => c.type === 'text')?.text ?? '';
      let out; try { out = JSON.parse(text); } catch { out = text; }
      if (r?.isError || (out && typeof out === 'object' && out.error)) {
        throw new Error(`Meko ${name}: ${out?.error || text || 'tool error'} — ${out?.detail || ''}`);
      }
      this.calls.push({ tool: name, ms: Date.now() - t0, ok: true });
      return out;
    } catch (e) { // network, HTTP, JSON-RPC and body errors all land here, counted
      this.calls.push({ tool: name, ms: Date.now() - t0, ok: false, error: e.message });
      throw e;
    }
  }

  async init() {
    const info = await this.#rpc('initialize', {
      protocolVersion: '2025-03-26', capabilities: {},
      clientInfo: { name: 'custody', version: '0.1.0' },
    });
    await this.#rpc('notifications/initialized', {}, true).catch(() => {});
    this.serverInfo = info?.serverInfo || null;
    const tools = await this.#rpc('tools/list', {});
    this.toolNames = (tools?.tools || []).map(t => t.name);
    if (!this.datapackId) {
      // Every tool except conversation_create wants a conversation_id, so we
      // bootstrap one in the default datapack, then create ours. Cases get
      // their own conversation inside the Custody datapack.
      const boot = await this.call('conversation_create', { agent_id: 'custody-bootstrap', title: 'Custody bootstrap' });
      this.bootstrapConversation = boot.id;
      const existing = await this.call('datapack_list', { conversation_id: boot.id }).catch(() => []);
      const found = (Array.isArray(existing) ? existing : []).find(d => d.datapack_name === this.datapackName);
      this.datapackId = found?.datapack_id
        || (await this.call('datapack_create', { name: this.datapackName, conversation_id: boot.id })).datapack_id;
    }
    return { mode: this.mode, detail: `Meko ${this.serverInfo?.version || ''} via MCP, ${this.toolNames.length} tools`, datapackId: this.datapackId };
  }

  #dp(args) { return { datapack_id: this.datapackId, ...args }; }

  async startConversation({ agentId, title, sessionId }) {
    const c = await this.call('conversation_create', this.#dp({ agent_id: agentId, title, session_id: sessionId }));
    return c.id || c.conversation_id;
  }

  async addTraceTurn({ conversationId, agentId, input, output, reasoning, plan, metadata, seed }) {
    return this.call('conversation_add_message', this.#dp({
      conversation_id: conversationId, agent_id: agentId, input, output, reasoning, plan, metadata, seed,
    }));
  }

  async seedKnowledge(docs, conversationId) {
    const results = [];
    for (const doc of docs) {
      const bytes = enc.encode(doc.text);
      const up = await this.call('knowledgebase_upload_document', this.#dp({
        conversation_id: conversationId, filename: doc.filename, size: bytes.length,
        content_hash: await sha256Hex(bytes), content_head_base64: b64(bytes.subarray(0, 3072)),
      }));
      let status = up.already_uploaded ? 'already_uploaded' : 'link_issued';
      if (!up.already_uploaded && (up.url || up.upload_url)) {
        const form = new FormData();
        for (const [k, v] of Object.entries(up.fields || {})) form.append(k, v);
        form.append('file', new Blob([bytes], { type: 'text/markdown' }), doc.filename);
        const t0 = Date.now();
        const r = await fetch(up.url || up.upload_url, { method: 'POST', body: form })
          .catch(e => { this.calls.push({ tool: 'knowledgebase_upload_http', ms: Date.now() - t0, ok: false, error: e.message }); throw e; });
        this.calls.push({ tool: 'knowledgebase_upload_http', ms: Date.now() - t0, ok: r.ok });
        status = `uploaded_http_${r.status}`;
        const key = up.key || up.document_key;
        if (key) {
          for (let i = 0; i < 30; i++) {
            const s = await this.call('knowledgebase_document_status', this.#dp({ conversation_id: conversationId, document_key: key })).catch(e => ({ error: String(e) }));
            status = s.status || s.state || JSON.stringify(s).slice(0, 80);
            if (/complete|ready|indexed|done/i.test(status)) break;
            await new Promise(res => setTimeout(res, 1000));
          }
        }
      }
      results.push({ id: doc.id, status });
    }
    return results;
  }

  async searchContext({ conversationId, agentId, query, limit = 5 }) {
    const raw = await this.call('context_search', this.#dp({ conversation_id: conversationId, agent_id: agentId, query, limit }));
    const r = raw?.results || {};
    // Real Meko 1.20261210.0 returns conversation as {hits, thread}, not an
    // array (verified 12 Dec rerun: assuming an array threw, V0 fail-closed
    // escalated every case). Accept both shapes for every bucket.
    const arr = v => Array.isArray(v) ? v : Array.isArray(v?.hits) ? v.hits : [];
    const hits = [
      ...arr(r.memory).map(m => ({ id: m.id, text: m.memory || m.text || '', score: m.score ?? null, source: 'memory', metadata: m.metadata })),
      ...arr(r.knowledge_base).map(k => ({
        id: k.metadata_filters?.memory_id || k.id, text: k.chunk_text || k.text || '',
        score: k.rerank_score ?? k.score ?? null,
        source: k.metadata_filters?.source === 'memory' ? 'promoted-memory' : 'knowledge_base',
        metadata: k.metadata_filters,
      })),
      // Conversation bucket kept (it used to be discarded). It is context,
      // never evidence: only promoted memory may move a verdict.
      ...arr(r.conversation).map(m => ({ id: m.id || m.message_id, text: m.text || m.content || m.output || '', score: m.score ?? null, source: 'conversation' })),
    ];
    return { hits, tokenSavings: raw?.token_savings || null, raw };
  }

  async searchKnowledge({ conversationId, agentId, query, limit = 3 }) {
    const raw = await this.call('knowledgebase_search', this.#dp({ conversation_id: conversationId, agent_id: agentId, query, limit }));
    const list = Array.isArray(raw) ? raw : raw?.results || [];
    return list.map(k => ({ id: k.id || k.document_id, text: k.chunk_text || k.text || '', score: k.rerank_score ?? k.score ?? null, source: 'knowledge_base' }));
  }

  async addMemory({ conversationId, agentId, text, metadata }) {
    const r = await this.call('memory_add', this.#dp({ conversation_id: conversationId, agent_id: agentId, text, metadata }));
    return { id: r?.results?.[0]?.id || r?.id, raw: r };
  }

  async promoteMemory({ conversationId, memoryIds }) {
    return this.call('memory_promote', this.#dp({ conversation_id: conversationId, memory_ids: memoryIds }));
  }

  async putArtifact({ conversationId, agentId, filename, contentType = 'application/json', bytes }) {
    const r = await this.call('artifact_put', this.#dp({
      conversation_id: conversationId, agent_id: agentId, filename,
      content_type: contentType, content_base64: b64(bytes),
    }));
    return { id: r.artifact_id, contentHash: r.content_hash, raw: r };
  }

  async getConversation({ conversationId, agentId }) {
    return this.call('conversation_get', this.#dp({ conversation_id: conversationId, agent_id: agentId, include_messages: true }));
  }

  /** Cloud-only per the docs; local Meko 1.20261210.0 exposes neither tool
   *  (checked against its live tools/list). We ask the server what it has
   *  instead of assuming, and report unavailability rather than faking it. */
  async optional(tool, args) {
    if (!this.toolNames?.includes(tool)) return { available: false, tool, mode: this.mode };
    return { available: true, tool, result: await this.call(tool, this.#dp(args)) };
  }
  selfLearningStatus(conversationId) { return this.optional('selflearning_status', { conversation_id: conversationId }); }
  selfLearningVerify(conversationId, args = {}) { return this.optional('selflearning_verify', { conversation_id: conversationId, ...args }); }
  trackTokenUsage(conversationId, usage) { return this.optional('track_token_usage', { conversation_id: conversationId, ...usage }); }
}

/* --------------------------- Local DEV adapter --------------------------- */

const tokens = s => new Set(String(s).toLowerCase().match(/[a-z0-9]+/g) || []);

export class LocalDevAdapter {
  constructor() {
    this.mode = 'dev-offline';
    this.docs = []; this.memories = []; this.conversations = new Map(); this.artifacts = [];
    this.calls = []; this.n = 0;
  }
  async init() { return { mode: this.mode, detail: 'DEV / offline in-memory keyword store — NOT Meko' }; }
  async seedKnowledge(docs) { this.docs = docs.map(d => ({ ...d })); return docs.map(d => ({ id: d.id, status: 'dev-seeded' })); }
  async startConversation({ agentId, title, sessionId }) {
    const id = `dev-conv-${sessionId || ++this.n}`;
    if (!this.conversations.has(id)) this.conversations.set(id, { id, agentId, title, messages: [] });
    return id;
  }
  async addTraceTurn(t) {
    const c = this.conversations.get(t.conversationId);
    if (c && !c.messages.some(m => m.seed === t.seed)) c.messages.push(t);
    return { status: 'accepted', message_id: `dev-${t.seed}` };
  }
  #rank(items, query, limit) {
    const q = tokens(query);
    return items.map(it => {
      const t = tokens(it.text); let hit = 0; for (const w of q) if (t.has(w)) hit++;
      return { ...it, score: q.size ? +(hit / q.size).toFixed(3) : 0 };
    }).filter(x => x.score > 0).sort((a, b) => b.score - a.score).slice(0, limit);
  }
  async searchContext({ query, limit = 5 }) {
    const hits = this.#rank([
      ...this.memories.map(m => ({ id: m.id, text: m.text, source: m.promoted ? 'promoted-memory' : 'memory', metadata: m.metadata })),
      ...this.docs.map(d => ({ id: d.id, text: d.text, source: 'knowledge_base' })),
    ], query, limit);
    return { hits, tokenSavings: null, raw: null };
  }
  async searchKnowledge({ query, limit = 3 }) {
    return this.#rank(this.docs.map(d => ({ id: d.id, text: d.text, source: 'knowledge_base' })), query, limit);
  }
  async addMemory({ agentId, text, metadata }) {
    const id = `dev-mem-${++this.n}`;
    this.memories.push({ id, agentId, text, metadata, promoted: false });
    return { id };
  }
  async promoteMemory({ memoryIds }) {
    for (const m of this.memories) if (memoryIds.includes(m.id)) m.promoted = true;
    return { inserted_ids: memoryIds };
  }
  async putArtifact({ filename, bytes }) {
    const contentHash = await sha256Hex(bytes);
    this.artifacts.push({ filename, contentHash });
    return { id: `dev-art-${this.artifacts.length}`, contentHash };
  }
  async getConversation({ conversationId }) { return this.conversations.get(conversationId); }
}
