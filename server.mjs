// Zero-dependency server. If MEKO_MCP_URL + MEKO_API_KEY are set, every case
// runs against real Meko and the key stays on the server. Otherwise it runs
// the clearly-labelled DEV adapter — the UI always shows which one is live.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Custody, metrics, normalizeCustomCase, auditReport } from './src/core.mjs';
import { LocalDevAdapter, MekoMcpAdapter } from './src/adapters.mjs';
import { CASES, caseById } from './src/data.mjs';

const root = fileURLToPath(new URL('.', import.meta.url));
const port = Number(process.env.PORT || 4173);
let engine, info, runSeq = 0;

async function boot() {
  runSeq++;
  const label = `web-${Date.now().toString(36)}-${runSeq}`;
  const adapter = process.env.MEKO_MCP_URL && process.env.MEKO_API_KEY
    ? new MekoMcpAdapter({ url: process.env.MEKO_MCP_URL, apiKey: process.env.MEKO_API_KEY, datapackName: process.env.MEKO_DATAPACK || `custody-${label}` })
    : new LocalDevAdapter();
  engine = new Custody(adapter, { runLabel: label });
  info = await engine.init();
  console.log(`Custody context: ${info.mode} — ${info.detail}`);
  return info;
}
await boot();

const json = (res, code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
// Client-supplied run options are whitelisted, never passed through raw.
const safeOptions = (o = {}) => ({
  ...(o.policyVersion === 'v1' || o.policyVersion === 'v2' ? { policyVersion: o.policyVersion } : {}),
  ...Object.fromEntries(['ignoreMemory', 'record', 'learn'].filter(k => typeof o[k] === 'boolean').map(k => [k, o[k]])),
});
// Static allowlist: exactly the page and its modules. An earlier version
// served any repo file that was not dot-blocked (.git/, .env.example, tests).
const STATIC = new Set(['index.html', 'src/app.mjs', 'src/core.mjs', 'src/adapters.mjs', 'src/data.mjs']);
const TYPES = { '.html': 'text/html', '.mjs': 'text/javascript', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.md': 'text/plain', '.svg': 'image/svg+xml' };

createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x');
    if (url.pathname.startsWith('/api/')) {
      let body = {};
      if (req.method === 'POST') { const chunks = []; for await (const ch of req) chunks.push(ch); body = JSON.parse(Buffer.concat(chunks).toString() || '{}'); }
      if (url.pathname === '/api/health') return json(res, 200, { ...info, cases: CASES.length, synthetic: true, knowledgeSeed: engine.knowledgeSeed });
      if (url.pathname === '/api/reset') return json(res, 200, await boot());
      if (url.pathname === '/api/run') {
        const c = caseById(body.caseId); if (!c) return json(res, 404, { error: 'unknown case' });
        const trace = await engine.runCase(c, safeOptions(body.options));
        return json(res, 200, { trace, explanation: trace.decision ? engine.explain(trace) : null, pending: engine.pendingFindings.map(f => ({ vendor: f.vendor, caseId: f.caseId, memoryId: f.memoryId })) });
      }
      if (url.pathname === '/api/promote') return json(res, 200, { promoted: (await engine.promotePending()).map(p => ({ vendor: p.vendor, caseId: p.caseId, memoryId: p.memoryId })) });
      if (url.pathname === '/api/run-custom') {
        const c = normalizeCustomCase(body.case || {});
        const trace = await engine.runCase(c);
        return json(res, 200, { trace, explanation: engine.explain(trace), pending: engine.pendingFindings.map(f => ({ vendor: f.vendor, caseId: f.caseId, memoryId: f.memoryId })) });
      }
      if (url.pathname === '/api/audit-report') {
        const traces = [...engine.traces.values()];
        if (!traces.length) return json(res, 400, { error: 'no recorded traces yet — run a case first' });
        return json(res, 200, await auditReport(engine, traces));
      }
      if (url.pathname === '/api/counterfactual') return json(res, 200, { trace: await engine.counterfactual(body.caseId, safeOptions(body.change)) });
      if (url.pathname === '/api/resume-demo') {
        const c = engine.caseInputs.get(body.caseId) || caseById(body.caseId || 'PR-003');
        if (!c) return json(res, 404, { error: 'unknown case' });
        const partial = await engine.runCase(c, { stopAfter: 'custody-policy', traceLabel: `resume-${Date.now().toString(36)}` });
        // The partial object is used only for its conversation id and turn
        // count; the resume itself is rebuilt from the stored conversation.
        const resumed = await engine.resumeFromStore(c, partial.conversationId);
        return json(res, 200, { partial, trace: resumed, explanation: engine.explain(resumed) });
      }
      if (url.pathname === '/api/run-all') {
        await boot();
        const traces = await engine.runAll();
        // Control arm on the SAME adapter kind (review finding: it used to
        // be DEV even beside live Meko, unlabelled). Fresh datapack/store,
        // memory ignored; mode is reported and shown in the UI.
        const controlAdapter = process.env.MEKO_MCP_URL && process.env.MEKO_API_KEY
          ? new MekoMcpAdapter({ url: process.env.MEKO_MCP_URL, apiKey: process.env.MEKO_API_KEY, datapackName: `custody-control-${Date.now().toString(36)}` })
          : new LocalDevAdapter();
        const control = new Custody(controlAdapter, { runLabel: 'control' }); await control.init();
        const controlTraces = await control.runAll({ ignoreMemory: true, record: false });
        return json(res, 200, {
          traces, metrics: await metrics(engine, traces),
          controlMode: controlAdapter.mode,
          controlMisses: controlTraces.filter(t => t.decision !== caseById(t.caseId).expected).map(t => t.caseId),
          mekoCalls: engine.ctx.calls?.length || 0, mekoFailed: engine.ctx.calls?.filter(c => !c.ok).length || 0, mekoErrors: (engine.ctx.calls || []).filter(c => !c.ok).map(c => `${c.tool}: ${c.error || 'failed'}`),
        });
      }
      return json(res, 404, { error: 'no such endpoint' });
    }
    const path = normalize(url.pathname === '/' ? 'index.html' : url.pathname.slice(1));
    if (!STATIC.has(path)) { res.writeHead(404, { 'content-type': 'text/plain' }); return res.end('not found'); }
    const file = await readFile(join(root, path));
    res.writeHead(200, { 'content-type': TYPES[extname(path)] || 'application/octet-stream' });
    res.end(file);
  } catch (e) {
    if (req.url?.startsWith('/api/')) return json(res, 500, { error: e.message });
    res.writeHead(404, { 'content-type': 'text/plain' }); res.end('not found');
  }
}).listen(port, () => console.log(`Custody on http://127.0.0.1:${port}  (mode: ${info.mode})`));
