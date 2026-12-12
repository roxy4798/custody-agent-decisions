// Real Meko integration check. Nothing is mocked and nothing is invented:
// if the env is missing this exits 2 and says so.
//
//   MEKO_MCP_URL=http://127.0.0.1:7777/mcp MEKO_API_KEY=$(meko token) npm run meko:smoke
//   MEKO_MCP_URL=https://mcp.mekodata.ai/mcp MEKO_API_KEY=...        npm run meko:smoke
//
// Optional: MEKO_DATAPACK (name, default custody-<timestamp> so a smoke run
// never pollutes a datapack you care about), MEKO_SMOKE_ALL=1 to run all 40
// labelled cases through Meko as well.
import { Custody, metrics } from '../src/core.mjs';
import { MekoMcpAdapter } from '../src/adapters.mjs';
import { caseById } from '../src/data.mjs';

const { MEKO_MCP_URL, MEKO_API_KEY } = process.env;
if (!MEKO_MCP_URL || !MEKO_API_KEY) {
  console.error('MEKO_MCP_URL and MEKO_API_KEY are required. No key is bundled with this repo.');
  process.exit(2);
}
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const adapter = new MekoMcpAdapter({
  url: MEKO_MCP_URL, apiKey: MEKO_API_KEY,
  datapackName: process.env.MEKO_DATAPACK || `custody-${stamp}`,
});
const engine = new Custody(adapter, { runLabel: `smoke-${stamp}` });
const t0 = Date.now();
console.log('init:', JSON.stringify(await engine.init()));
console.log('knowledge seed:', JSON.stringify(engine.knowledgeSeed));

const clean = await engine.runCase(caseById('PR-018'), { record: false, learn: false });
console.log(`PR-018 before any memory: ${clean.decision}`);
const finding = await engine.runCase(caseById('PR-007'));
console.log(`PR-007 (verified finding): ${finding.decision}, pending=${engine.pendingFindings.length}, artifact=${JSON.stringify(finding.artifact?.contentHash || finding.artifact)}`);
// The middle state an independent review found untested: private memory
// exists, a human has NOT promoted it, and the clean case must not change —
// even though writer and searcher are the same Meko agent_id.
const middle = await engine.runCase(caseById('PR-018'), { record: false, learn: false });
console.log(`PR-018 after private memory, BEFORE promotion: ${middle.decision} (must be APPROVED)`);
console.log('promote:', JSON.stringify((await engine.promotePending()).map(p => p.result)));
const after = await engine.runCase(caseById('PR-018'));
console.log(`PR-018 after promotion: ${after.decision}`);
console.log('evidence:', JSON.stringify(after.steps.flatMap(s => s.evidence || []).filter(e => /memory/.test(e.source)), null, 1));
console.log('counterfactual, memory off:', (await engine.counterfactual('PR-018', { ignoreMemory: true })).decision);
// Tamper + explain asserted on the real Meko trace, not just printed.
const forged = structuredClone(after); forged.steps[1].verdict = { level: 'ok', reasons: ['forged'] };
const forgedSummary = structuredClone(after); forgedSummary.caseSummary.vendor = 'Forged Vendor'; forgedSummary.vendor = 'Forged Vendor';
const tamperOk = !(await engine.verifyChain(forged)).ok && !(await engine.verifyChain(forgedSummary)).ok
  && !/Forged Vendor/.test(engine.explain(forgedSummary));
console.log('tamper verdict + caseSummary on Meko trace rejected:', tamperOk);
console.log('hash chain:', JSON.stringify(await engine.verifyChain(after)));
const conv = await adapter.getConversation({ conversationId: after.conversationId, agentId: 'custody-intake' }).catch(e => ({ error: e.message }));
console.log('conversation read back from Meko:', JSON.stringify(conv).slice(0, 400));
// Resume rebuilt from the conversation stored in Meko, not process memory.
const partial = await engine.runCase(caseById('PR-003'), { stopAfter: 'custody-policy', traceLabel: `resume-${stamp}` });
let resumed = null, resumeError = null;
try { resumed = await engine.resumeFromStore(caseById('PR-003'), partial.conversationId); }
catch (e) { resumeError = e.message; }
console.log('resume from stored Meko conversation:', resumed ? `${resumed.decision}, ${resumed.steps.length} turns, chain ${JSON.stringify(await engine.verifyChain(resumed))}` : `FAILED: ${resumeError}`);
console.log('\n--- auditor explanation ---\n' + engine.explain(after));

if (process.env.MEKO_SMOKE_ALL === '1') {
  const e2 = new Custody(new MekoMcpAdapter({
    url: MEKO_MCP_URL, apiKey: MEKO_API_KEY, datapackName: `custody-all-${stamp}`,
  }), { runLabel: `all-${stamp}` });
  await e2.init();
  const traces = await e2.runAll({ onCase: t => process.stdout.write(`${t.caseId} ${t.decision}\n`) });
  console.log('\nMETRICS (real Meko run):', JSON.stringify(await metrics(e2, traces), null, 1));
  console.log('Meko calls:', e2.ctx.calls.length, 'failed:', e2.ctx.calls.filter(c => !c.ok).length,
    'median ms:', e2.ctx.calls.map(c => c.ms).sort((a, b) => a - b)[Math.floor(e2.ctx.calls.length / 2)], '(every RPC incl. initialize/tools-list/upload POST; polling sleeps excluded; failures counted)');
  // Control arm: same Meko adapter kind, fresh datapack, memory ignored.
  const ctl = new Custody(new MekoMcpAdapter({
    url: MEKO_MCP_URL, apiKey: MEKO_API_KEY, datapackName: `custody-control-${stamp}`,
  }), { runLabel: `control-${stamp}` });
  await ctl.init();
  const controlTraces = await ctl.runAll({ ignoreMemory: true, record: false });
  const { CASES } = await import('../src/data.mjs');
  console.log('CONTROL (Meko, memory off) misses:', JSON.stringify(controlTraces.filter(t => t.decision !== CASES.find(c => c.id === t.caseId).expected).map(t => t.caseId)),
    'calls:', ctl.ctx.calls.length, 'failed:', ctl.ctx.calls.filter(c => !c.ok).length);
  if (ctl.ctx.calls.some(c => !c.ok) || e2.ctx.calls.some(c => !c.ok)) { console.error('SMOKE FAILED: failed calls in all/control run'); process.exit(1); }
}
console.log(`\nMeko calls this run: ${adapter.calls.length}, failed: ${adapter.calls.filter(c => !c.ok).length}, total ${Date.now() - t0}ms`);
// Failed calls fail the smoke. An earlier version printed "SMOKE PASSED"
// with 9 failed calls in its own log.
const failed = adapter.calls.filter(c => !c.ok);
if (failed.length) console.error('failed calls:', JSON.stringify(failed, null, 1));
if (clean.decision !== 'APPROVED' || middle.decision !== 'APPROVED' || after.decision !== 'ESCALATED'
  || !resumed || !tamperOk || failed.length) { console.error('SMOKE FAILED'); process.exit(1); }
console.log('SMOKE PASSED');
