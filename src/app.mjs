import { CASES, caseById } from './data.mjs';
import { Custody, metrics, normalizeCustomCase, auditReport } from './core.mjs';
import { LocalDevAdapter } from './adapters.mjs';

const $ = s => document.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
let current = null, explanation = '', api = null, local = null, decisions = {}, lastTraces = [];

/* One client, two backends: the server (which may hold a real Meko key) or,
   on a static page, an offline DEV engine in the browser. The mode stamp is
   set from whichever actually answered. */
async function connect() {
  try {
    const r = await fetch('api/health'); if (!r.ok) throw 0;
    const h = await r.json();
    api = async (path, body) => {
      const x = await fetch(`api/${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {}) });
      const j = await x.json(); if (!x.ok) throw new Error(j.error || x.status); return j;
    };
    return h;
  } catch {
    local = new Custody(new LocalDevAdapter(), { runLabel: 'browser' });
    return local.init();
  }
}
const client = {
  async reset() { if (api) return api('reset'); local = new Custody(new LocalDevAdapter(), { runLabel: `browser-${Date.now()}` }); return local.init(); },
  async run(caseId, options) {
    if (api) return api('run', { caseId, options });
    const trace = await local.runCase(caseById(caseId), options || {});
    return { trace, explanation: trace.decision ? local.explain(trace) : null, pending: local.pendingFindings };
  },
  async promote() { return api ? api('promote') : { promoted: await local.promotePending() }; },
  async counterfactual(caseId, change) { return api ? api('counterfactual', { caseId, change }) : { trace: await local.counterfactual(caseId, change) }; },
  async runCustom(input) {
    if (api) return api('run-custom', { case: input });
    const trace = await local.runCase(normalizeCustomCase(input));
    return { trace, explanation: local.explain(trace), pending: local.pendingFindings };
  },
  async resumeDemo(caseId) {
    if (api) return api('resume-demo', { caseId });
    const c = local.caseInputs.get(caseId) || caseById(caseId);
    const partial = await local.runCase(c, { stopAfter: 'custody-policy', traceLabel: `resume-${Date.now().toString(36)}` });
    const trace = await local.resumeFromStore(c, partial.conversationId); // rebuilt from the stored conversation
    return { partial, trace, explanation: local.explain(trace) };
  },
  async runAll() {
    if (api) return api('run-all');
    await this.reset();
    const traces = await local.runAll();
    const c = new Custody(new LocalDevAdapter(), { runLabel: 'control' }); await c.init();
    const control = await c.runAll({ ignoreMemory: true, record: false });
    return { traces, metrics: await metrics(local, traces), controlMode: 'dev-offline', controlMisses: control.filter(t => t.decision !== caseById(t.caseId).expected).map(t => t.caseId) };
  },
};

function docket() {
  $('#cases').innerHTML = CASES.map(c => `<button class="case ${current?.caseId === c.id ? 'sel' : ''}" data-id="${c.id}">
    ${c.id} · ${esc(c.vendor)}<span class="amt">$${c.amount.toLocaleString()}</span><br>
    <span class="verdict ${decisions[c.id] || ''}">${decisions[c.id] || esc(c.category)}</span></button>`).join('');
  document.querySelectorAll('.case').forEach(b => b.onclick = () => busy(async () => show(await client.run(b.dataset.id))));
}

function show({ trace, explanation: ex }) {
  current = trace; explanation = ex || '';
  if (trace.decision) decisions[trace.caseId] = trace.decision;
  const c = trace.caseSummary || caseById(trace.caseId);
  $('#traceBody').innerHTML = `
    <p class="mono" style="color:var(--faint)">${c.id} · ${esc(c.department)} · synthetic · context: ${esc(trace.mode)}${trace.conversationId ? ` · conversation ${esc(trace.conversationId)}` : ''}</p>
    <p class="big">${esc(c.vendor)} — $${c.amount.toLocaleString()} for ${esc(c.category)}<br>
    <span class="${trace.decision || ''}">${trace.decision || 'INTERRUPTED'}</span></p>
    ${trace.artifact?.contentHash ? `<p class="note">Audit artifact stored, sha256 ${esc(trace.artifact.contentHash)}</p>` : ''}
    <div class="chain">${trace.steps.map(s => `
      <article class="step" data-seq="${s.seq}">
        <div class="agent">${esc(s.agent.replace('custody-', ''))} · policy ${esc(s.policyVersion)}</div>
        <p class="out">${esc(s.output)}</p>
        <p class="why">${esc(s.reasoning)}</p>
        <div>${(s.rules || []).map(r => `<span class="tag ${r.result}">${esc(r.rule)} ${esc(r.text)} → ${esc(r.result)}</span>`).join('')}</div>
        ${(s.evidence || []).filter(e => /memory|knowledge/.test(e.source)).slice(0, 3).map(e => `
          <div class="evidence ${/memory/.test(e.source) ? '' : 'policy'}"><span class="mono" style="font-size:11px">${esc(e.source)} · ${esc(e.id)}${e.score != null ? ` · score ${Number(e.score).toFixed(3)}` : ''}</span><br>${esc(e.text)}</div>`).join('')}
        <div class="hash">hash ${esc(s.hash)}<br>prev ${esc(s.prevHash)}</div>
      </article>`).join('')}</div>`;
  docket();
}

async function busy(fn) {
  document.querySelectorAll('button').forEach(b => b.disabled = true);
  try { await fn(); } catch (e) { $('#cfOut').textContent = `Failed, and not hidden: ${e.message}`; }
  document.querySelectorAll('button').forEach(b => b.disabled = false);
}

const info = await connect();
const live = /meko/.test(info.mode);
$('#mode').className = `stamp ${live ? 'live' : ''}`;
$('#mode').textContent = live ? `Live context: ${info.mode} — ${info.detail}` : `DEV / offline store — NOT Meko. ${info.detail}`;
docket();

$('#story').onclick = () => busy(async () => {
  await client.reset(); decisions = {}; lastTraces = []; $('#gate').innerHTML = '';
  const clean = await client.run('PR-018', { record: false, learn: false });
  const finding = await client.run('PR-007');
  const middle = await client.run('PR-018', { record: false, learn: false });
  decisions['PR-007'] = finding.trace.decision;
  show(middle);
  $('#cfOut').innerHTML = `Same clean case. Before any memory: <b>${clean.trace.decision}</b>. PR-007 then caught Nimbus with an expired SOC 2 report and stored a <em>private</em> memory — and PR-018 is still <b>${middle.trace.decision}</b>, because unpromoted memory changes nothing for other cases. The gate below is yours.`;
  $('#gate').innerHTML = `<div class="evidence"><b>Human gate.</b> One verified finding is waiting: Nimbus Hosting (PR-007). Nothing becomes collective knowledge until you say so.<br>
    <button id="promoteBtn" style="margin-top:8px">I verify this finding — promote it to shared memory</button></div>`;
  $('#promoteBtn').onclick = () => busy(async () => {
    await client.promote();
    const after = await client.run('PR-018');
    lastTraces = [finding.trace, after.trace];
    $('#gate').innerHTML = '<p class="note">Promoted by you, explicitly. PR-018 re-decided below.</p>';
    show(after);
    $('#cfOut').innerHTML = `After your promotion, the same clean paperwork: <b>${after.trace.decision}</b>, citing the promoted memory in the trace.`;
  });
});

$('#all').onclick = () => busy(async () => {
  const r = await client.runAll(); lastTraces = r.traces;
  decisions = Object.fromEntries(r.traces.map(t => [t.caseId, t.decision]));
  const m = r.metrics;
  $('#metrics').innerHTML = `<table>
    <tr><td>Context</td><td>${esc(m.mode)}</td></tr>
    <tr><td>Hand-labelled cases correct</td><td>${m.accuracy} (${m.accuracyPct}%)</td></tr>
    <tr><td>Approved / escalated / rejected</td><td>${m.decisions.APPROVED}/${m.decisions.ESCALATED}/${m.decisions.REJECTED}</td></tr>
    <tr><td>Trace turns written (of ${m.traceSteps})</td><td>${m.traceTurnsWritten}${m.traceWriteErrors.length ? ` — ${m.traceWriteErrors.length} write errors` : ''}</td></tr>
    <tr><td>Trace completeness (required fields, our definition)</td><td>${m.traceCompletenessPct}%</td></tr>
    <tr><td>Hash chains valid</td><td>${m.hashChainsValid}</td></tr>
    <tr><td>Retrieved vs fair stuffing baseline</td><td>${m.payloadReductionPct >= 0 ? '−' : '+'}${Math.abs(m.payloadReductionPct)}%</td></tr>
    ${r.mekoCalls ? `<tr><td>Meko MCP calls (failed)</td><td>${r.mekoCalls} (${r.mekoFailed})</td></tr>` : ''}
    </table>
    <p class="note">${esc(m.payloadNote)}<br>Memory-off control arm (same adapter: ${esc(r.controlMode || 'dev-offline')}) misses: ${esc((r.controlMisses || []).join(', ') || 'none')} — the downstream cases only promoted shared memory catches (the two source cases escalate on their own finding either way). Synthetic labels, written before the engine; 40 cases is a demonstration, not a benchmark of procurement.</p>`;
  show({ trace: r.traces.find(t => t.caseId === 'PR-018'), explanation: '' });
  explanation = '';
});

let tick;
$('#explainBtn').onclick = () => {
  if (!current) return;
  $('#explain').textContent = explanation || 'Run this case on its own to generate its auditor explanation.';
  let left = 120; clearInterval(tick);
  tick = setInterval(() => { left = Math.max(0, left - 1); $('#timer').textContent = `${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}`; if (!left) clearInterval(tick); }, 1000);
};
const cf = (change, label) => busy(async () => {
  if (!current) return;
  const { trace } = await client.counterfactual(current.caseId, change);
  $('#cfOut').innerHTML = `${label}: <b>${trace.decision}</b> (recorded decision: ${current.decision}). ${esc(trace.reasons.join('; ') || 'Every check passes.')}`;
});
$('#cfMemory').onclick = () => cf({ ignoreMemory: true }, 'With memory switched off');
$('#cfV1').onclick = () => cf({ policyVersion: 'v1' }, 'Under superseded policy v1');
$('#resume').onclick = () => busy(async () => {
  const r = await client.resumeDemo(current?.caseId || 'PR-003');
  show(r);
  $('#cfOut').textContent = `Crashed after ${r.partial.steps.length} turns, then resumed from the stored conversation (chain re-verified, no process memory) and finished at ${r.trace.steps.length} turns: ${r.trace.decision}. No step was re-decided.`;
});
$('#verify').onclick = () => busy(async () => {
  if (!current) return;
  const checker = new Custody(new LocalDevAdapter());
  const v = await checker.verifyChain(current);
  $('#cfOut').textContent = v.ok ? `Hash chain valid across ${v.steps} turns. Edit any recorded step and this fails — there is a test that does exactly that.` : `Chain broken at step ${v.at}: ${v.why}`;
});

$('#custom').onclick = () => busy(async () => {
  const r = await client.runCustom({
    vendor: $('#cuVendor').value, category: $('#cuCategory').value,
    amount: $('#cuAmount').value, budgetRemaining: $('#cuBudget').value,
    quotes: $('#cuQuotes').value, riskScore: $('#cuRisk').value,
    securityReview: $('#cuSecurity').checked,
  });
  lastTraces = [...lastTraces.filter(t => t.caseId !== r.trace.caseId), r.trace];
  show(r);
});
$('#exportAudit').onclick = () => busy(async () => {
  const traces = lastTraces.length ? lastTraces : current ? [current] : [];
  if (!traces.length) { $('#cfOut').textContent = 'Run a case (or all 40) first — the report is built from real traces.'; return; }
  const report = await auditReport(new Custody(new LocalDevAdapter()), traces);
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([report.markdown], { type: 'text/markdown' }));
  a.download = 'custody-audit-report.md'; a.click(); URL.revokeObjectURL(a.href);
});
