import test from 'node:test';
import assert from 'node:assert/strict';
import { Custody, metrics } from '../src/core.mjs';
import { LocalDevAdapter, MekoMcpAdapter } from '../src/adapters.mjs';
import { CASES, caseById } from '../src/data.mjs';

const fresh = async label => { const e = new Custody(new LocalDevAdapter(), { runLabel: label }); await e.init(); return e; };

test('labelled synthetic set: 40 cases, engine scored against hand labels', async () => {
  const e = await fresh('test-all');
  const traces = await e.runAll();
  const m = await metrics(e, traces);
  console.log(JSON.stringify(m, null, 1));
  assert.equal(traces.length, 40);
  assert.equal(m.misses.length, 0, m.misses.join('; '));
  assert.equal(m.traceCompletenessPct, 100);
  assert.equal(m.hashChainsValid, '40/40');
  assert.ok(traces.every(t => t.steps.length >= 5));
});

test('promoted memory changes a later, otherwise clean case (and only after promotion gate)', async () => {
  const e = await fresh('test-memory');
  const before = await e.runCase(caseById('PR-018'), { record: false, learn: false });
  assert.equal(before.decision, 'APPROVED'); // clean paperwork, no memory yet
  await e.runCase(caseById('PR-007'));
  assert.equal(e.pendingFindings.length, 1);
  // Middle state (the review's leak): private memory exists, not promoted.
  const middle = await e.runCase(caseById('PR-018'), { record: false, learn: false });
  assert.equal(middle.decision, 'APPROVED');
  await e.promotePending();
  const after = await e.runCase(caseById('PR-018'));
  assert.equal(after.decision, 'ESCALATED');
  const evidence = after.steps.flatMap(s => s.evidence || []).filter(x => /memory/.test(x.source));
  assert.ok(evidence.some(x => x.text.includes('Nimbus Hosting')));
  assert.match(e.explain(after), /Nimbus Hosting/);
});

test('counterfactual replay: no memory, and policy v1, flip decisions without recording', async () => {
  const e = await fresh('test-cf');
  await e.runCase(caseById('PR-007')); await e.promotePending();
  assert.equal((await e.counterfactual('PR-018')).decision, 'ESCALATED');
  assert.equal((await e.counterfactual('PR-018', { ignoreMemory: true })).decision, 'APPROVED');
  // PR-002: $40k, one quote. v2 escalates (>$25k), v1 did not (>$50k).
  assert.equal((await e.counterfactual('PR-002')).decision, 'ESCALATED');
  assert.equal((await e.counterfactual('PR-002', { policyVersion: 'v1' })).decision, 'APPROVED');
});

test('replay determinism: same inputs, same decisions and step hashes', async () => {
  const run = async () => { const e = await fresh('test-replay'); return (await e.runAll()).map(t => [t.caseId, t.decision, t.steps.map(s => s.hash).join(',')]); };
  assert.deepEqual(await run(), await run());
});

test('resume from trace after a simulated crash', async () => {
  const e = await fresh('test-resume');
  const partial = await e.runCase(caseById('PR-003'), { stopAfter: 'custody-policy' });
  assert.equal(partial.complete, false);
  assert.equal(partial.steps.length, 2);
  const resumed = await e.runCase(caseById('PR-003'), { resumeFrom: partial });
  assert.equal(resumed.decision, 'ESCALATED');
  assert.equal((await e.verifyChain(resumed)).ok, true);
});

test('tamper evidence: editing a recorded step breaks the hash chain', async () => {
  const e = await fresh('test-tamper');
  const t = await e.runCase(caseById('PR-001'));
  assert.equal((await e.verifyChain(t)).ok, true);
  const forged = structuredClone(t);
  forged.steps[1].output = 'Policy: no objection. (quietly edited)';
  assert.equal((await e.verifyChain(forged)).ok, false);
});

test('no-memory control arm misses exactly the memory-labelled cases', async () => {
  const e = await fresh('test-control');
  const traces = await e.runAll({ ignoreMemory: true, record: false });
  const misses = traces.filter(t => t.decision !== caseById(t.caseId).expected).map(t => t.caseId);
  console.log('control-arm misses:', misses.join(', '));
  // Exactly the 3 DOWNSTREAM cases. The 2 source cases (PR-007/PR-021)
  // escalate on their own finding with memory off too.
  assert.deepEqual(misses, ['PR-018', 'PR-031', 'PR-034']);
});

test('Meko adapter refuses to start without env credentials (no invented keys)', () => {
  assert.throws(() => new MekoMcpAdapter({ url: 'https://mcp.mekodata.ai/mcp', apiKey: '' }), /needs url and apiKey/);
  assert.equal(new MekoMcpAdapter({ url: 'http://127.0.0.1:7777/mcp', apiKey: 'x' }).mode, 'meko-local');
  assert.equal(CASES.every(c => c.synthetic), true);
});
