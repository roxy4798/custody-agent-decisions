// Regression tests for the independent review of 12 Dec 2026. Each test names
// the finding it pins down, so a claim cannot quietly drift from the code again.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { Custody, metrics, normalizeCustomCase, auditReport } from '../src/core.mjs';
import { LocalDevAdapter, MekoMcpAdapter } from '../src/adapters.mjs';
import { CASES, POLICIES, POLICY_DOCS, caseById } from '../src/data.mjs';

const fresh = async (label, adapter = new LocalDevAdapter()) => {
  const e = new Custody(adapter, { runLabel: label }); await e.init(); return e;
};

test('finding 1: promotion gate — private memory changes nothing, even if search returns it', async () => {
  const e = await fresh('gate');
  await e.runCase(caseById('PR-007'));
  // The DEV adapter really does return the unpromoted memory to search...
  const raw = await e.ctx.searchContext({ query: 'Nimbus Hosting incident audit', limit: 5 });
  assert.ok(raw.hits.some(h => h.source === 'memory'), 'private memory is in search results');
  // ...and the engine still refuses to let it move a verdict.
  assert.equal((await e.runCase(caseById('PR-018'), { record: false, learn: false })).decision, 'APPROVED');
  await e.promotePending();
  assert.equal((await e.runCase(caseById('PR-018'), { record: false, learn: false })).decision, 'ESCALATED');
});

test('finding 2: hash chain covers verdict, reasons and the final decision', async () => {
  const e = await fresh('hash');
  const t = await e.runCase(caseById('PR-002'));
  assert.equal((await e.verifyChain(t)).ok, true);
  const v = structuredClone(t);
  v.steps[1].verdict = { level: 'ok', reasons: ['forged'] };
  assert.equal((await e.verifyChain(v)).ok, false, 'forged verdict must fail');
  const d = structuredClone(t); d.decision = 'APPROVED';
  assert.equal((await e.verifyChain(d)).ok, false, 'edited decision must fail');
  const r = structuredClone(t); r.reasons = [];
  assert.equal((await e.verifyChain(r)).ok, false, 'edited reasons must fail');
  const ev = structuredClone(t); ev.steps[1].evidence = [];
  assert.equal((await e.verifyChain(ev)).ok, false, 'deleted evidence must fail');
});

test('finding 3: resume is rebuilt from the stored conversation by a new engine', async () => {
  const store = new LocalDevAdapter();
  const e1 = await fresh('resume-store', store);
  const partial = await e1.runCase(caseById('PR-003'), { stopAfter: 'custody-policy', traceLabel: 'r1' });
  const conversationId = partial.conversationId; // keep only the id, "crash" the rest
  const e2 = new Custody(store, { runLabel: 'resume-store' });
  e2.systemConversation = e1.systemConversation;
  const resumed = await e2.resumeFromStore(caseById('PR-003'), conversationId);
  assert.equal(resumed.decision, 'ESCALATED');
  assert.equal(resumed.steps.length, 5);
  assert.equal((await e2.verifyChain(resumed)).ok, true);
  // Inputs that do not match the sealed hash are refused.
  await assert.rejects(() => e2.resumeFromStore({ ...caseById('PR-003'), amount: 1 }, conversationId),
    /sealed input hash/);
});

test('finding 4/7: explain uses only the trace (custom case), near-miss vendor, audit report', async () => {
  const e = await fresh('custom');
  await e.runCase(caseById('PR-007')); await e.promotePending();
  const caught = await e.runCase(normalizeCustomCase({ vendor: 'Nimbus Hosting', amount: 22000, quotes: 3, riskScore: 38 }, 'a'));
  assert.equal(caught.decision, 'ESCALATED'); // judge input caught by promoted memory
  assert.ok(!CASES.some(c => c.id === caught.caseId));
  assert.match(e.explain(caught), /Nimbus Hosting.*ESCALATED/s);
  const nearMiss = await e.runCase(normalizeCustomCase({ vendor: 'Nimbus Catering', amount: 9000, quotes: 3, riskScore: 20 }, 'b'));
  assert.equal(nearMiss.decision, 'APPROVED'); // similar name is not the vendor
  const conflict = await e.runCase(normalizeCustomCase({ vendor: 'Nimbus Hosting', amount: 9000, flags: ['prohibited', 'nonsense'] }, 'c'));
  assert.equal(conflict.decision, 'REJECTED'); // hard reject beats memory escalation; junk flags dropped
  const report = await auditReport(e, [caught, nearMiss, conflict]);
  assert.match(report.markdown, /# Custody audit report/);
  assert.equal(report.cases.length, 3);
  assert.ok(report.cases.every(c => c.chain.ok));
});

test('finding 5: no v1 text in a v2 trace (or vice versa); empty retrieval fails closed; constants match docs', async () => {
  const e = await fresh('policy');
  const v2 = await e.runCase(caseById('PR-003'), { record: false, learn: false });
  const v2text = v2.steps[1].evidence.map(x => `${x.id} ${x.text}`).join('\n');
  assert.doesNotMatch(v2text, /superseded|procurement-v1|policy v1/i);
  const v1 = await e.runCase(caseById('PR-003'), { record: false, learn: false, policyVersion: 'v1' });
  assert.doesNotMatch(v1.steps[1].evidence.map(x => `${x.id} ${x.text}`).join('\n'), /Procurement policy v2|procurement-v2/);
  class EmptyKb extends LocalDevAdapter { async searchKnowledge() { return []; } }
  const e2 = await fresh('empty-kb', new EmptyKb());
  const closed = await e2.runCase(caseById('PR-001'), { record: false, learn: false });
  assert.equal(closed.decision, 'ESCALATED');
  assert.ok(closed.steps[1].rules.some(r => r.rule === 'KB-0'));
  class DeadMemory extends LocalDevAdapter { async searchContext() { throw new Error('store down'); } }
  const e3 = await fresh('dead-mem', new DeadMemory());
  assert.equal((await e3.runCase(caseById('PR-001'), { record: false, learn: false })).decision, 'ESCALATED');
  // Code constants are the numbers in the documents.
  const docs = Object.fromEntries(POLICY_DOCS.map(d => [d.id, d.text]));
  assert.ok(docs['policy-procurement-v2'].includes(String(POLICIES.v2.quoteThreshold)));
  assert.ok(docs['policy-procurement-v2'].includes(String(POLICIES.v2.securityThreshold)));
  assert.ok(docs['policy-procurement-v1'].includes(String(POLICIES.v1.quoteThreshold)));
  assert.ok(docs['policy-vendor-risk-v2'].includes(String(POLICIES.v2.riskEscalate)));
});

test('finding 3b: MCP instrumentation counts network, JSON-RPC and body errors', async () => {
  const a = new MekoMcpAdapter({ url: 'http://127.0.0.1:9/mcp', apiKey: 'test' });
  const real = globalThis.fetch;
  try {
    globalThis.fetch = async () => { throw new Error('ECONNREFUSED'); };
    await assert.rejects(() => a.call('context_search', {}), /ECONNREFUSED/);
    globalThis.fetch = async () => ({ headers: new Map(), status: 200,
      text: async () => JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'rpc boom' } }) });
    await assert.rejects(() => a.call('memory_add', {}), /rpc boom/);
    globalThis.fetch = async () => ({ headers: new Map(), status: 500, text: async () => 'gateway dead' });
    await assert.rejects(() => a.call('artifact_put', {}), /HTTP 500/);
  } finally { globalThis.fetch = real; }
  assert.equal(a.calls.length, 3);
  assert.equal(a.calls.filter(c => !c.ok).length, 3);
});

test('finding 6: static server serves only the allowlist, not repo internals', async () => {
  const port = 43173;
  const srv = spawn(process.execPath, ['server.mjs'], {
    cwd: new URL('..', import.meta.url), env: { ...process.env, PORT: String(port), MEKO_MCP_URL: '', MEKO_API_KEY: '' },
    stdio: 'ignore',
  });
  try {
    for (let i = 0; i < 50; i++) {
      try { if ((await fetch(`http://127.0.0.1:${port}/api/health`)).ok) break; } catch {}
      await new Promise(r => setTimeout(r, 100));
    }
    for (const ok of ['/', '/index.html', '/src/app.mjs', '/src/core.mjs'])
      assert.equal((await fetch(`http://127.0.0.1:${port}${ok}`)).status, 200, ok);
    for (const no of ['/.git/config', '/.env.example', '/README.md', '/server.mjs',
      '/test/custody.test.mjs', '/scripts/meko-smoke.mjs', '/package.json', '/../RESEARCH-2026-12-12.md'])
      assert.equal((await fetch(`http://127.0.0.1:${port}${no}`)).status, 404, no);
  } finally { srv.kill(); }
});

test('fair baseline: payload metric is recomputed, labels never stuffed', async () => {
  const e = await fresh('baseline');
  const traces = await e.runAll();
  const m = await metrics(e, traces);
  console.log('fair payload:', m.retrievedChars, 'vs', m.contextStuffingChars, '=', m.payloadReductionPct + '%',
    '| written', m.traceTurnsWritten + '/' + m.traceSteps, '| memory-driven', m.memoryDrivenCases.join(','));
  assert.deepEqual(m.memoryDrivenCases, ['PR-018', 'PR-031', 'PR-034']);
  assert.equal(m.traceTurnsWritten, m.traceSteps);
  assert.equal(m.traceWriteErrors.length, 0);
  // Per-case baseline is one case file, not forty: far below the old figure.
  assert.ok(traces.every(t => t.stuffedChars < 4000), 'baseline must not stuff the whole docket');
});

test('reevaluation: caseSummary/vendor inside hash chain; explain reads sealed summary', async () => {
  const e = await fresh('summary-hash');
  const t = await e.runCase(caseById('PR-002'));
  assert.equal((await e.verifyChain(t)).ok, true);
  assert.ok(t.steps.every(s => s.caseSummary?.vendor === t.vendor && !('at' in s)));
  const forgedTop = structuredClone(t);
  forgedTop.caseSummary.amount = 1; forgedTop.caseSummary.vendor = 'Forged Vendor'; forgedTop.vendor = 'Forged Vendor';
  assert.equal((await e.verifyChain(forgedTop)).ok, false, 'forged top-level summary must fail');
  assert.doesNotMatch(e.explain(forgedTop), /Forged Vendor|\$1\b/, 'explain must read the sealed step summary');
  const forgedStep = structuredClone(t);
  forgedStep.steps[0].caseSummary.amount = 1;
  assert.equal((await e.verifyChain(forgedStep)).ok, false, 'forged step summary must fail');
  const forgedAt = structuredClone(t);
  forgedAt.steps[0].at = '1970-01-01T00:00:00.000Z';
  assert.equal((await e.verifyChain(forgedAt)).ok, false, 'injected timestamp must fail');
});

test('meko rerun: context_search conversation bucket {hits,thread} shape accepted', async () => {
  const a = new MekoMcpAdapter({ url: 'http://127.0.0.1:7777/mcp', apiKey: 'test', datapackId: 'dp' });
  a.call = async () => ({ results: {
    memory: [{ id: 'm1', memory: 'private note', score: 0.5 }],
    knowledge_base: [{ id: 'k1', chunk_text: 'policy text', metadata_filters: { source: 'memory', memory_id: 'p1' } }],
    conversation: { hits: [{ message_id: 'c1', text: 'earlier turn' }], thread: [] },
  } });
  const { hits } = await a.searchContext({ conversationId: 'x', agentId: 'custody-vendor-risk', query: 'q' });
  assert.deepEqual(hits.map(h => h.source), ['memory', 'promoted-memory', 'conversation']);
  assert.equal(hits[1].id, 'p1');
});
