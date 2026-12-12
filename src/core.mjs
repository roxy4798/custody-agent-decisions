// Custody core: five deterministic agents, one shared context, a hash-chained
// decision trace. Determinism is a feature here, not a shortcut: an auditor
// must be able to re-run a decision and get the same answer, so the control
// flow is rules + retrieval, and a language model (if one is plugged in at
// `summarise`) may only phrase the explanation — never change the outcome.
import { CASES, POLICIES, POLICY_DOCS } from './data.mjs';
import { sha256Hex } from './adapters.mjs';

export const AGENTS = [
  { id: 'custody-intake', name: 'Intake', job: 'validates the request and seals its input hash' },
  { id: 'custody-policy', name: 'Policy', job: 'retrieves the policy text and applies quote/security/category rules' },
  { id: 'custody-vendor-risk', name: 'Vendor-Risk', job: 'searches shared memory for this vendor before judging the paperwork' },
  { id: 'custody-budget', name: 'Budget', job: 'checks the remaining department budget and the hard ceiling' },
  { id: 'custody-approver', name: 'Approver', job: 'combines verdicts; a hard reject anywhere wins' },
  { id: 'custody-auditor', name: 'Auditor', job: 'reads only the trace: explains, replays, resumes' },
];

const money = n => `$${n.toLocaleString('en-US')}`;
// Recursive canonical JSON. An earlier version used JSON.stringify's array
// replacer, which silently FILTERED nested fields (verdict.level/reasons)
// out of the hash — a forged verdict still verified. This serialises the
// whole structure, and a test tampers with the verdict to prove it.
export const stable = o => o === null || typeof o !== 'object' ? JSON.stringify(o)
  : Array.isArray(o) ? `[${o.map(stable).join(',')}]`
  : `{${Object.keys(o).sort().filter(k => o[k] !== undefined).map(k => `${JSON.stringify(k)}:${stable(o[k])}`).join(',')}}`;

// A procurement-policy document for the wrong version must never appear as
// evidence in a trace (v1 text in a v2 trace was a real review finding).
// Vendor-risk/budget documents have no v1, so they apply to both.
const policyDocApplies = (hit, version) => {
  const m = /procurement policy (v\d+)/i.exec(`${hit.id || ''} ${hit.text || ''}`)
    || /policy-procurement-(v\d+)/i.exec(hit.id || '');
  if (m) return m[1].toLowerCase() === version;
  // Retrieved chunks may lose the document heading; rule ids still betray
  // the version (Q1/S1 are v1-only, Q2/S2 v2-only).
  const t = hit.text || '';
  if (version === 'v2' && (/\b[QS]1\b/.test(t) || /superseded/i.test(t))) return false;
  if (version === 'v1' && /\b[QS]2\b/.test(t)) return false;
  return true;
};

export class Custody {
  constructor(adapter, { summarise = null, runLabel = 'run' } = {}) {
    this.ctx = adapter; this.summarise = summarise; this.runLabel = runLabel;
    this.traces = new Map(); this.pendingFindings = []; this.caseInputs = new Map();
  }

  async init({ seedKnowledge = true } = {}) {
    this.info = await this.ctx.init();
    this.systemConversation = await this.ctx.startConversation({
      agentId: 'custody-intake', title: 'Custody system', sessionId: `custody-system-${this.runLabel}`,
    });
    if (seedKnowledge) {
      this.knowledgeSeed = await this.ctx.seedKnowledge(POLICY_DOCS, this.systemConversation)
        .catch(e => [{ id: 'seed', status: `failed: ${e.message}` }]);
    }
    return this.info;
  }

  /**
   * Run one case through the five deciding agents.
   * options: policyVersion, ignoreMemory (counterfactual / no-memory arm),
   * excludeEvidenceIds, stopAfter (simulate a crash), record (write trace to
   * the context store), learn (store a verified finding as private memory).
   */
  async runCase(c, options = {}) {
    const { policyVersion = 'v2', ignoreMemory = false, excludeEvidenceIds = [],
      stopAfter = null, record = true, learn = true, resumeFrom = null, traceLabel = null } = options;
    this.caseInputs.set(c.id, c);
    const P = POLICIES[policyVersion];
    const conversationId = resumeFrom?.conversationId || (record
      ? await this.ctx.startConversation({ agentId: 'custody-intake', title: `Case ${c.id} — ${c.vendor}`, sessionId: `custody-${this.runLabel}-${c.id}${traceLabel ? `-${traceLabel}` : ''}` })
      : this.systemConversation);
    const steps = resumeFrom ? [...resumeFrom.steps] : [];
    const verdicts = resumeFrom ? [...resumeFrom.verdicts] : [];
    let prevHash = steps.length ? steps[steps.length - 1].hash : 'GENESIS';
    const done = new Set(steps.map(s => s.agent));
    const retrievedPayload = [];

    const caseSummary = { id: c.id, department: c.department, category: c.category, vendor: c.vendor, amount: c.amount };
    const step = async (agent, { input, output, reasoning, plan, rules = [], evidence = [], verdict = null }) => {
      // caseSummary is inside every hashed step: explain() reads it, so a
      // forged top-level vendor/amount must break verification (review
      // finding). No wall-clock `at` field: it was unhashed and unused, and
      // hashing it would break replay-identical step hashes; the store's
      // own turn timestamp remains the record of when.
      const body = { seq: steps.length + 1, agent, caseId: c.id, caseSummary, policyVersion, input, output, reasoning, rules, evidence, verdict, prevHash };
      const hash = await sha256Hex(stable(body)); // full body: verdict, rules, evidence, caseSummary included
      const s = { ...body, hash, recorded: false };
      steps.push(s); prevHash = hash;
      if (verdict) verdicts.push({ agent, ...verdict });
      if (record) {
        // Meko locks a conversation to the agent that created it (verified
        // against local Meko 1.20261210.0: other agents' turns are rejected
        // with agent_id_mismatch). The case conversation is owned by Intake;
        // the acting agent is recorded in metadata and in the turn text, so
        // attribution is never lost.
        await this.ctx.addTraceTurn({
          conversationId, agentId: 'custody-intake', input: `[${agent}] ${input}`, output, reasoning, plan: plan || '',
          seed: `${this.runLabel}-${c.id}${traceLabel ? `-${traceLabel}` : ''}-${s.seq}-${agent}`,
          metadata: { case_id: c.id, seq: s.seq, agent, acting_agent: agent, policy_version: policyVersion, hash, prev_hash: s.prevHash, rules: rules.map(r => r.rule), evidence_ids: evidence.map(e => e.id), verdict: verdict?.level || null,
            // The full hashed step, so a crashed run can be rebuilt from the
            // stored conversation alone (resumeFromStore), not from process memory.
            custody_step: JSON.stringify({ ...s, recorded: undefined }) },
        }).then(() => { s.recorded = true; }).catch(e => { s.recordError = e.message; });
      }
      return s;
    };
    const crash = a => stopAfter === a;

    if (!done.has('custody-intake')) {
      const inputHash = await sha256Hex(JSON.stringify({ ...c, expected: undefined }));
      await step('custody-intake', {
        input: `${c.id}: ${c.department} asks to buy ${c.category} from ${c.vendor} for ${money(c.amount)} (${c.quotes} quotes, risk ${c.riskScore}). Synthetic case.`,
        output: `Request accepted for review. Input sealed as sha256:${inputHash.slice(0, 16)}…`,
        reasoning: 'All required fields present; amount, vendor, category, quotes, budget and risk score recorded exactly as submitted, so later agents cannot quietly see different numbers.',
        plan: 'Policy → Vendor-Risk → Budget → Approver, each turn written to the shared trace.',
        rules: [{ rule: 'IN-1', text: 'required fields present', result: 'pass' }],
        evidence: [{ id: `input:${inputHash.slice(0, 16)}`, source: 'input', text: c.justification }],
      });
      if (crash('custody-intake')) return this.#partial(c, conversationId, steps, verdicts, policyVersion);
    }

    if (!done.has('custody-policy')) {
      const query = `procurement policy quotes security review ${c.category} ${c.amount > P.securityThreshold ? 'above 100000' : ''}`;
      let retrievalError = null;
      const returned = await this.ctx.searchKnowledge({ conversationId, agentId: 'custody-policy', query, limit: 3 })
        .catch(e => { retrievalError = e.message; return []; });
      retrievedPayload.push(...returned.map(h => h.text));
      const hits = returned.filter(h => policyDocApplies(h, policyVersion));
      const rules = [], reasons = []; let level = 'ok';
      if (!hits.length) { // fail closed: no policy text, no approval
        level = 'escalate';
        rules.push({ rule: 'KB-0', text: 'policy retrieval empty or failed', result: 'escalate' });
        reasons.push(`no applicable ${policyVersion} policy text could be retrieved${retrievalError ? ` (${retrievalError})` : ''}, so the case fails closed to a human (KB-0)`);
      }
      if (c.flags.includes('prohibited')) { level = 'reject'; rules.push({ rule: 'X1', text: 'prohibited category', result: 'reject' }); reasons.push(`${c.category} is a prohibited category (X1)`); }
      if (c.amount > P.quoteThreshold && c.quotes < P.quotesRequired) { if (level === 'ok') level = 'escalate'; rules.push({ rule: policyVersion === 'v2' ? 'Q2' : 'Q1', text: `above ${money(P.quoteThreshold)} needs ${P.quotesRequired} quotes`, result: 'escalate' }); reasons.push(`only ${c.quotes} quote(s) for ${money(c.amount)}, policy ${policyVersion} wants ${P.quotesRequired} above ${money(P.quoteThreshold)}`); }
      if (c.amount > P.securityThreshold && !c.securityReview) { if (level === 'ok') level = 'escalate'; rules.push({ rule: policyVersion === 'v2' ? 'S2' : 'S1', text: `above ${money(P.securityThreshold)} needs security review`, result: 'escalate' }); reasons.push(`no completed security review above ${money(P.securityThreshold)}`); }
      if (c.flags.includes('residency')) { if (level === 'ok') level = 'escalate'; rules.push({ rule: 'R1', text: 'data residency exception', result: 'escalate' }); reasons.push('a data-residency exception was requested (R1)'); }
      if (!rules.length) rules.push({ rule: policyVersion === 'v2' ? 'Q2/S2' : 'Q1/S1', text: 'quotes and security review thresholds', result: 'pass' });
      // Honest split: thresholds are code constants (POLICIES, kept in sync
      // with the documents by a test); retrieval supplies the rule text cited
      // as evidence and gates the decision via KB-0. Numbers are not parsed
      // out of retrieved chunks.
      await step('custody-policy', {
        input: `Policy ${policyVersion} for ${money(c.amount)}, ${c.quotes} quotes, security review ${c.securityReview ? 'done' : 'missing'}.`,
        output: level === 'ok' ? 'Policy: no objection.' : `Policy: ${level} — ${reasons.join('; ')}.`,
        reasoning: `Retrieved ${hits.length} applicable ${policyVersion} policy passage(s) from the knowledge base (wrong-version procurement text is filtered out; empty retrieval fails closed), then applied the ${policyVersion} thresholds — code constants mirrored in those documents — to the sealed numbers.`,
        rules, evidence: hits.map(h => ({ id: h.id, source: h.source, score: h.score, text: h.text.slice(0, 240) })),
        verdict: { level, reasons },
      });
      if (crash('custody-policy')) return this.#partial(c, conversationId, steps, verdicts, policyVersion);
    }

    if (!done.has('custody-vendor-risk')) {
      const query = `${c.vendor} incident audit subcontractor verified finding`;
      let memoryError = null;
      const found = ignoreMemory ? { hits: [] }
        : await this.ctx.searchContext({ conversationId, agentId: 'custody-vendor-risk', query, limit: 5 })
            .catch(e => { memoryError = e.message; return { hits: [] }; });
      retrievedPayload.push(...found.hits.map(h => h.text));
      // Semantic search is allowed to be generous; the decision is not. Only
      // a PROMOTED memory that actually names this vendor may move a verdict.
      // Unpromoted private memory is excluded here, in the engine, whatever
      // the adapter returns — the author agent's own private memory coming
      // back from search (possible in both DEV and Meko, where writer and
      // searcher are the same agent_id) must change nothing until a human
      // promotes it. A test checks the middle state, before promotion.
      const memoryHits = found.hits.filter(h =>
        h.source === 'promoted-memory' && h.text.toLowerCase().includes(c.vendor.toLowerCase())
        && !excludeEvidenceIds.includes(h.id));
      const rules = [], reasons = []; let level = 'ok';
      if (memoryError) { level = 'escalate'; rules.push({ rule: 'V0', text: 'shared-memory search failed', result: 'escalate' }); reasons.push(`shared memory could not be searched (${memoryError}), so the case fails closed to a human (V0)`); }
      for (const [flag, label] of [['sanctioned', 'vendor is sanctioned'], ['conflict', 'undeclared conflict of interest'], ['expired', 'vendor registration expired']]) {
        if (c.flags.includes(flag)) { level = 'reject'; rules.push({ rule: 'V1', text: label, result: 'reject' }); reasons.push(`${label} (V1)`); }
      }
      if (c.riskScore >= P.riskEscalate) { if (level === 'ok') level = 'escalate'; rules.push({ rule: 'V2', text: `risk score ${c.riskScore} ≥ ${P.riskEscalate}`, result: 'escalate' }); reasons.push(`vendor risk score ${c.riskScore} is at or above ${P.riskEscalate} (V2)`); }
      if (memoryHits.length) { if (level === 'ok') level = 'escalate'; rules.push({ rule: 'V3', text: 'verified incident in shared memory', result: 'escalate' }); reasons.push(`shared memory holds a verified incident for ${c.vendor} (V3)`); }
      if (c.auditFinding) { if (level === 'ok') level = 'escalate'; rules.push({ rule: 'V3', text: 'audit finding in this case', result: 'escalate' }); reasons.push('this case itself surfaced a verified audit finding'); }
      if (!rules.length) rules.push({ rule: 'V1–V3', text: 'sanctions, risk score, remembered incidents', result: 'pass' });
      await step('custody-vendor-risk', {
        input: `What do we already know about ${c.vendor}? (risk score ${c.riskScore})`,
        output: level === 'ok' ? 'Vendor-Risk: no objection.' : `Vendor-Risk: ${level} — ${reasons.join('; ')}.`,
        reasoning: ignoreMemory
          ? 'Memory deliberately switched off for this run (control arm / counterfactual): the paperwork was judged alone.'
          : `Searched shared context before judging. ${memoryHits.length} promoted-memory hit(s) name ${c.vendor}; private unpromoted memory, policy text and other vendors' incidents were filtered out so semantic similarity alone can never move a decision.`,
        rules, evidence: memoryHits.map(h => ({ id: h.id, source: h.source, score: h.score, text: h.text.slice(0, 320) })),
        verdict: { level, reasons },
      });

      if (c.auditFinding && learn && record) {
        const mem = await this.ctx.addMemory({
          conversationId, agentId: 'custody-vendor-risk', text: c.auditFinding,
          metadata: { vendor: c.vendor, case_id: c.id, kind: 'verified-incident', verified_by: c.findingVerifiedBy },
        });
        this.pendingFindings.push({ memoryId: mem.id, vendor: c.vendor, caseId: c.id, conversationId, text: c.auditFinding });
        await step('custody-vendor-risk', {
          input: `Verified finding from ${c.id}, checked by ${c.findingVerifiedBy}.`,
          output: `Stored as private memory ${mem.id}. It changes nothing for other agents until a human promotes it.`,
          reasoning: 'An agent may remember; only a verified, promoted memory becomes collective knowledge. That gate is the difference between learning and gossip.',
          rules: [{ rule: 'V3', text: 'memory_add, awaiting promotion', result: 'stored' }],
          evidence: [{ id: mem.id, source: 'private-memory-stored', text: c.auditFinding }],
        });
      }
      if (crash('custody-vendor-risk')) return this.#partial(c, conversationId, steps, verdicts, policyVersion);
    }

    if (!done.has('custody-budget')) {
      const rules = [], reasons = []; let level = 'ok';
      if (c.amount > c.budgetRemaining * P.hardBudgetMultiple) { level = 'reject'; rules.push({ rule: 'B2', text: `above ${P.hardBudgetMultiple}× remaining budget`, result: 'reject' }); reasons.push(`${money(c.amount)} is more than ${P.hardBudgetMultiple}× the ${money(c.budgetRemaining)} left (B2)`); }
      else if (c.amount > c.budgetRemaining) { level = 'escalate'; rules.push({ rule: 'B1', text: 'above remaining budget', result: 'escalate' }); reasons.push(`${money(c.amount)} exceeds the ${money(c.budgetRemaining)} remaining (B1)`); }
      else rules.push({ rule: 'B1/B2', text: 'within remaining budget', result: 'pass' });
      await step('custody-budget', {
        input: `${c.department} has ${money(c.budgetRemaining)} left; request is ${money(c.amount)}.`,
        output: level === 'ok' ? 'Budget: no objection.' : `Budget: ${level} — ${reasons.join('; ')}.`,
        reasoning: 'Compared the sealed amount with the remaining budget and the hard ceiling no reviewer can waive.',
        rules, verdict: { level, reasons },
      });
      if (crash('custody-budget')) return this.#partial(c, conversationId, steps, verdicts, policyVersion);
    }

    const deciding = verdicts.filter(v => v.agent !== 'custody-approver');
    const decision = deciding.some(v => v.level === 'reject') ? 'REJECTED'
      : deciding.some(v => v.level === 'escalate') ? 'ESCALATED' : 'APPROVED';
    const reasons = deciding.flatMap(v => v.reasons);
    if (!done.has('custody-approver')) {
      await step('custody-approver', {
        input: `Verdicts: ${deciding.map(v => `${v.agent.replace('custody-', '')}=${v.level}`).join(', ')}.`,
        output: `${decision}${reasons.length ? ` — ${reasons.join('; ')}` : ' — every check passed'}.`,
        reasoning: 'A hard reject from any agent wins; otherwise any escalation sends the case to a human. No agent can overrule another silently, and this turn names every reason it relied on.',
        rules: [{ rule: 'A1', text: 'reject > escalate > approve', result: decision.toLowerCase() }],
        verdict: { level: decision.toLowerCase(), reasons }, // decision itself is inside the hash chain
      });
    }

    const trace = {
      caseId: c.id, vendor: c.vendor, decision, reasons, policyVersion, conversationId,
      steps, verdicts, complete: true, mode: this.ctx.mode,
      caseSummary: steps[0]?.caseSummary ? { ...steps[0].caseSummary } : { id: c.id, department: c.department, category: c.category, vendor: c.vendor, amount: c.amount },
      retrievedChars: retrievedPayload.join('\n').length,
      // Fair stuffing baseline, per case: every policy document + every known
      // audit finding + THIS case's own file (label removed). An earlier
      // version stuffed all 40 case files, labels included, into every case
      // and reported a flattering number; an independent review caught it.
      stuffedChars: POLICY_DOCS.map(d => d.text).join('\n').length
        + CASES.filter(x => x.auditFinding).map(x => x.auditFinding).join('\n').length
        + JSON.stringify({ ...c, expected: undefined }).length,
    };
    if (record) {
      trace.artifact = await this.ctx.putArtifact({
        conversationId, agentId: 'custody-auditor', filename: `audit-${c.id}-${this.runLabel}.json`,
        bytes: JSON.stringify({ ...trace, synthetic: true }, null, 2),
      }).catch(e => ({ error: e.message }));
      this.traces.set(c.id, trace);
    }
    return trace;
  }

  #partial(c, conversationId, steps, verdicts, policyVersion) {
    return { caseId: c.id, vendor: c.vendor, decision: null, complete: false, conversationId, steps, verdicts, policyVersion, mode: this.ctx.mode };
  }

  /** Human gate: promote verified findings into collective memory. */
  async promotePending() {
    const out = [];
    for (const f of this.pendingFindings.splice(0)) {
      out.push({ ...f, result: await this.ctx.promoteMemory({ conversationId: f.conversationId, memoryIds: [f.memoryId] }) });
    }
    return out;
  }

  /** Auditor: plain-language explanation built only from the trace. */
  explain(trace) {
    // Trace only: caseSummary was recorded into the trace at decision time;
    // CASES is never consulted (a custom case that exists nowhere else
    // explains fine, and a test proves it).
    const c = trace.steps?.find(x => x.caseSummary)?.caseSummary || trace.caseSummary || { department: 'A department', category: 'a purchase', vendor: trace.vendor, amount: 0 };
    const memory = trace.steps.flatMap(s => s.evidence || []).filter(e => e.source === 'promoted-memory');
    const lines = [
      `${trace.caseId} — ${c.department} wanted to buy ${c.category} from ${c.vendor} for ${money(c.amount)}. Decision: ${trace.decision}.`,
      trace.reasons.length ? `Why: ${trace.reasons.join('; ')}.` : 'Why: quotes, security review, vendor risk and budget all passed, and shared memory held nothing against this vendor.',
      memory.length ? `What the system remembered: “${memory[0].text}” (evidence ${memory[0].id}, ${memory[0].source}).` : 'No remembered incident was used.',
      `Who decided: ${trace.steps.map(s => s.agent.replace('custody-', '')).join(' → ')}. Policy ${trace.policyVersion}. Every turn is hash-chained to the one before it, so a quietly edited step breaks the chain.`,
      `Synthetic case, context mode: ${trace.mode}.`,
    ];
    return lines.join('\n');
  }

  /** Auditor: re-run with one thing changed, without recording anything. */
  async counterfactual(caseId, change = {}) {
    const c = this.caseInputs.get(caseId) || CASES.find(x => x.id === caseId);
    if (!c) throw new Error(`unknown case ${caseId}`);
    return this.runCase(c, { record: false, learn: false, ...change });
  }

  async verifyChain(trace) {
    let prev = 'GENESIS';
    for (const s of trace.steps) {
      if (s.prevHash !== prev) return { ok: false, at: s.seq, why: 'prevHash mismatch' };
      const { hash, recordError, recorded, ...body } = s;
      const again = await sha256Hex(stable(body));
      if (again !== hash) return { ok: false, at: s.seq, why: 'step hash mismatch' };
      prev = hash;
    }
    const sealedSummary = trace.steps.find(x => x.caseSummary)?.caseSummary;
    if (sealedSummary) {
      if (trace.caseSummary && stable(trace.caseSummary) !== stable(sealedSummary))
        return { ok: false, at: trace.steps[0].seq, why: 'trace caseSummary does not match hashed step caseSummary' };
      if (trace.vendor && trace.vendor !== sealedSummary.vendor)
        return { ok: false, at: trace.steps[0].seq, why: 'trace vendor does not match hashed step caseSummary' };
      if (trace.caseId && trace.caseId !== sealedSummary.id)
        return { ok: false, at: trace.steps[0].seq, why: 'trace caseId does not match hashed step caseSummary' };
    }
    const approver = trace.steps.find(x => x.agent === 'custody-approver');
    if (approver?.verdict && trace.decision) {
      if (approver.verdict.level !== trace.decision.toLowerCase())
        return { ok: false, at: approver.seq, why: 'trace decision does not match hashed approver verdict' };
      if (stable(approver.verdict.reasons) !== stable(trace.reasons || []))
        return { ok: false, at: approver.seq, why: 'trace reasons do not match hashed approver verdict' };
    }
    return { ok: true, steps: trace.steps.length };
  }

  /**
   * Resume from the STORED conversation, not from process memory: read the
   * conversation back through the adapter, recover each hashed step from turn
   * metadata, verify the chain and the sealed input hash, then continue.
   * Proven against the DEV store by tests; against Meko it depends on
   * conversation_get returning turn metadata, which the smoke script checks
   * explicitly on the next real Meko run (not yet re-verified — see README).
   */
  async resumeFromStore(c, conversationId, options = {}) {
    const conv = await this.ctx.getConversation({ conversationId, agentId: 'custody-intake' });
    const found = [];
    const walk = v => {
      if (!v || typeof v !== 'object') return;
      if (typeof v.custody_step === 'string') { try { found.push(JSON.parse(v.custody_step)); } catch {} }
      if (typeof v.metadata === 'string') { try { walk(JSON.parse(v.metadata)); } catch {} }
      for (const x of Object.values(v)) walk(x);
    };
    walk(conv);
    const steps = [...new Map(found.filter(x => x.caseId === c.id).map(x => [x.seq, x])).values()]
      .sort((a, b) => a.seq - b.seq);
    if (!steps.length) throw new Error(`no stored Custody steps found in conversation ${conversationId}`);
    const check = await this.verifyChain({ steps, decision: null });
    if (!check.ok) throw new Error(`stored trace failed verification at step ${check.at}: ${check.why}`);
    const sealed = steps[0]?.evidence?.find(e => e.source === 'input')?.id;
    const inputHash = await sha256Hex(JSON.stringify({ ...c, expected: undefined }));
    if (sealed && sealed !== `input:${inputHash.slice(0, 16)}`)
      throw new Error('case inputs do not match the sealed input hash in the stored trace');
    const verdicts = steps.filter(x => x.verdict).map(x => ({ agent: x.agent, ...x.verdict }));
    return this.runCase(c, { ...options, policyVersion: steps[0].policyVersion,
      resumeFrom: { conversationId, steps, verdicts } });
  }

  /** Full labelled run, in order. This benchmark harness auto-promotes the
   *  synthetic findings whose data already says "verified by a human
   *  reviewer" — it is a harness convenience, labelled as such. In the UI
   *  memory story, promotion is an explicit human click, and the case is
   *  shown unchanged before that click. */
  async runAll({ record = true, ignoreMemory = false, onCase = null } = {}) {
    const traces = [];
    for (const c of CASES) {
      const t = await this.runCase(c, { record, ignoreMemory, learn: !ignoreMemory });
      traces.push(t);
      if (!ignoreMemory && this.pendingFindings.length) await this.promotePending();
      onCase?.(t);
    }
    return traces;
  }
}

/** Metrics computed from actual traces — nothing here is typed in by hand. */
export async function metrics(engine, traces, { replay = null } = {}) {
  const labelled = traces.map(t => ({ t, expected: CASES.find(c => c.id === t.caseId)?.expected })).filter(x => x.expected);
  const correct = labelled.filter(x => x.t.decision === x.expected);
  const fields = ['agent', 'input', 'output', 'reasoning', 'rules', 'hash', 'prevHash', 'policyVersion'];
  let present = 0, total = 0;
  for (const t of traces) for (const s of t.steps) for (const f of fields) { total++; if (s[f] !== undefined && s[f] !== '' && !(Array.isArray(s[f]) && !s[f].length)) present++; }
  const chains = [];
  for (const t of traces) chains.push((await engine.verifyChain(t)).ok);
  const retrieved = traces.reduce((a, t) => a + (t.retrievedChars || 0), 0);
  const stuffed = traces.reduce((a, t) => a + (t.stuffedChars || 0), 0);
  return {
    mode: traces[0]?.mode, cases: traces.length, synthetic: true,
    accuracy: `${correct.length}/${labelled.length}`,
    accuracyPct: labelled.length ? +(100 * correct.length / labelled.length).toFixed(1) : null,
    misses: labelled.filter(x => x.t.decision !== x.expected).map(x => `${x.t.caseId}: got ${x.t.decision}, labelled ${x.expected}`),
    decisions: Object.fromEntries(['APPROVED', 'ESCALATED', 'REJECTED'].map(d => [d, traces.filter(t => t.decision === d).length])),
    traceSteps: traces.reduce((a, t) => a + t.steps.length, 0),
    traceTurnsWritten: traces.reduce((a, t) => a + t.steps.filter(x => x.recorded).length, 0),
    traceWriteErrors: traces.flatMap(t => t.steps.filter(x => x.recordError).map(x => `${t.caseId}#${x.seq}: ${x.recordError}`)),
    traceCompletenessPct: +(100 * present / total).toFixed(1),
    hashChainsValid: `${chains.filter(Boolean).length}/${chains.length}`,
    memoryDrivenCases: traces.filter(t => t.steps.some(s => (s.evidence || []).some(e => e.source === 'promoted-memory'))).map(t => t.caseId),
    retrievedChars: retrieved, contextStuffingChars: stuffed,
    payloadReductionPct: stuffed ? +(100 * (1 - retrieved / stuffed)).toFixed(1) : null,
    payloadNote: 'Characters actually retrieved per case vs a fair stuffing baseline: every policy document + every known audit finding + that case\'s own file (label removed), per case. Payload size, not an LLM bill.',
    ...(replay ? { replayDeterminism: replay } : {}),
  };
}

const FLAGS = ['prohibited', 'residency', 'sanctioned', 'conflict', 'expired'];
/** A judge-supplied case, sanitised. Still synthetic/demo input: it is decided
 *  by the same agents and can be caught by promoted memory (try Nimbus). */
export function normalizeCustomCase(input = {}, n = Date.now().toString(36)) {
  const num = (v, d, lo, hi) => { const x = Number(v); return Number.isFinite(x) ? Math.min(hi, Math.max(lo, x)) : d; };
  const str = (v, d) => String(v || d).trim().slice(0, 80) || d;
  return {
    id: `CUSTOM-${n}`, vendor: str(input.vendor, 'Unnamed Vendor'),
    category: str(input.category, 'services'), department: str(input.department, 'Judge'),
    amount: num(input.amount, 10000, 0, 1e9), budgetRemaining: num(input.budgetRemaining, 200000, 0, 1e9),
    quotes: Math.round(num(input.quotes, 3, 0, 99)), riskScore: num(input.riskScore, 30, 0, 100),
    securityReview: input.securityReview !== false && input.securityReview !== 'false',
    flags: Array.isArray(input.flags) ? input.flags.filter(f => FLAGS.includes(f)) : [],
    currency: 'USD', synthetic: true, custom: true,
    requester: 'judge-supplied (demo)', justification: 'Judge-supplied demo case.',
  };
}

/** Aggregate audit report built from traces (theme 7 asks for one a judge can
 *  open, not just per-case JSON). Returns markdown + the structured data. */
export async function auditReport(engine, traces) {
  const m = await metrics(engine, traces);
  const rows = [];
  for (const t of traces) rows.push({
    caseId: t.caseId, vendor: t.vendor, decision: t.decision, policyVersion: t.policyVersion,
    reasons: t.reasons, steps: t.steps.length, chain: await engine.verifyChain(t),
    writeErrors: t.steps.filter(x => x.recordError).map(x => x.recordError),
    promotedMemory: t.steps.flatMap(x => x.evidence || []).filter(e => e.source === 'promoted-memory').map(e => e.id),
    explanation: t.decision ? engine.explain(t) : null,
  });
  const md = [`# Custody audit report`, '',
    `Context: ${m.mode} · synthetic data · ${m.cases} cases · decisions ${JSON.stringify(m.decisions)}`,
    `Hash chains valid: ${m.hashChainsValid} · trace turns written: ${m.traceTurnsWritten}/${m.traceSteps} · write errors: ${m.traceWriteErrors.length}`,
    `Cases moved by promoted memory: ${m.memoryDrivenCases.join(', ') || 'none'}`,
    `Retrieved payload vs fair stuffing baseline: ${m.retrievedChars} vs ${m.contextStuffingChars} chars (${m.payloadReductionPct}% reduction). ${m.payloadNote}`, '',
    ...rows.flatMap(r => [`## ${r.caseId} — ${r.vendor}: ${r.decision}`,
      `Policy ${r.policyVersion} · ${r.steps} turns · chain ${r.chain.ok ? 'valid' : `BROKEN at ${r.chain.at}: ${r.chain.why}`}${r.promotedMemory.length ? ` · promoted memory ${r.promotedMemory.join(', ')}` : ''}`,
      '', r.explanation || '(incomplete)', ''])].join('\n');
  return { metrics: m, cases: rows, markdown: md };
}
