# Custody — chain of custody for agent decisions

**ContextCon (Yugabyte × HackerEarth), theme: Best auditability / Show Your Work.**

Five agents decide whether a company may buy something. **Meko is the context
layer between them** — shared memory, knowledge base, decision trace and
artifact store — so a vendor caught lying in one case is still known in a later
case, by agents that were never there. A sixth agent, the Auditor, reads only
the trace and must be able to explain any decision to a non-technical person in
two minutes. There is a timer in the UI; hold us to it.

All data is **synthetic**: 40 invented procurement cases, invented vendors,
hand-written labels.

![Meko context](https://raw.githubusercontent.com/yugabyte/meko/main/assets/badges/meko-context.svg)

## The story in one run

`PR-018` is a clean $22,000 hosting purchase from Nimbus Hosting: three quotes,
security review done, budget fine. Decided alone, it is **APPROVED**.

`PR-007`, an earlier case, catches Nimbus supplying a SOC 2 report that had
expired eleven months earlier, undisclosed. Vendor-Risk stores that as a
*private* memory — and `PR-018` is still **APPROVED**, because unpromoted
memory changes nothing for other cases (the UI shows this middle state, and a
test pins it). A human then verifies the finding with an explicit click and
the memory is **promoted** into collective knowledge. Run `PR-018` again and
it is **ESCALATED**, with the
promoted memory cited in the trace (id, source, retrieval score) — because the
agent asked shared context what was already known before judging the paperwork.

An agent may remember; only a verified, promoted memory becomes collective
knowledge. That gate is the difference between learning and gossip.

## How Meko is used

One datapack per run. Every capability below except the Cloud-only row was
exercised against a real local Meko server on 12 Dec 2026, not a mock,
including a post-fix re-run of all 40 cases (see *Measured*).

| Meko capability | Tool | What Custody does with it |
|---|---|---|
| Datapacks | `datapack_list`, `datapack_create` | One isolated datapack per run; cases never leak between runs |
| Knowledge | `knowledgebase_upload_document`, `knowledgebase_document_status`, `knowledgebase_search` | Policy v2 (and superseded v1) uploaded as documents; the Policy agent retrieves the applicable rule text as cited evidence — wrong-version text is filtered out and empty retrieval fails closed (KB-0). Threshold numbers are code constants mirrored in the documents and kept in sync by a test; they are not parsed out of retrieved chunks |
| Memory | `memory_add` | A verified audit finding is remembered privately, with vendor/case metadata |
| Sharing / collective memory | `memory_promote` | Human gate: promotion turns one agent's memory into knowledge every agent retrieves |
| Context search | `context_search` | Vendor-Risk searches memory + knowledge + conversations before judging; only a **promoted** memory that actually names the vendor may move a verdict (private memory, policy text and conversation hits never do), so semantic similarity alone can never decide anything |
| Conversations / decision tracing | `conversation_create`, `conversation_add_message`, `conversation_get` | One conversation per case; every agent turn is a message with `reasoning`, `plan` and metadata (step hash, previous hash, rules fired, evidence ids, policy version, acting agent), deduplicated by `seed` |
| Artifacts | `artifact_put` | The finished audit JSON per case, stored by content hash |
| Self-learning, token usage | `selflearning_*`, `track_token_usage` | Cloud-only per the docs. The adapter asks the server's `tools/list` and calls them only when present; local Meko does not expose them, and we report that instead of faking it |

Two things we learned by running it, both handled in code with comments:
Meko locks a conversation to the agent that created it (other agents' turns are
rejected with `agent_id_mismatch`), so the case conversation is owned by Intake
and the acting agent is recorded in metadata and turn text; and a promoted
memory leaves `memory_search` and returns in the `knowledge_base` bucket of
`context_search` with `source: memory`, which is how the trace can label it
`promoted-memory`.

Postgres: Meko Cloud runs on YugabyteDB/Postgres; a local install keeps its data
in SQLite. Custody adds no database of its own — Meko is the store. We do not
claim a Postgres integration we did not build.

## Architecture

```
Intake ──► Policy ──► Vendor-Risk ──► Budget ──► Approver        Auditor
 seals     retrieves   asks shared     ceiling    reject >       reads only
 inputs    policy text memory first               escalate >     the trace:
                                                   approve        explain,
        └──────────── every turn ────────────────┘                replay,
                          │                                       resume
                    Meko datapack (MCP)
        conversations · memory · knowledge · artifacts
```

- `src/core.mjs` — the six agents, hash-chained trace, counterfactual replay,
  resume-from-trace, metrics computed from traces.
- `src/adapters.mjs` — one interface, two adapters: `MekoMcpAdapter` (MCP
  streamable HTTP, local or Cloud, key from env) and `LocalDevAdapter`
  (in-memory keyword store, labelled **DEV / offline** everywhere it surfaces).
- `src/data.mjs` — synthetic policy documents and the 40 hand-labelled cases.
- `server.mjs` — zero-dependency Node server; the Meko key never reaches the
  browser. `index.html` + `src/app.mjs` also work as a static page, in DEV mode
  and saying so in the stamp at the top.

**Deterministic on purpose.** An audit you cannot re-run is an anecdote, so
rules + retrieval decide. A language model can be plugged in to phrase
explanations (`summarise`), never to move a verdict. There is no pretend LLM in
this repo.

What is original here: **counterfactual replay** ("this flips to APPROVED if
memory is off / if policy v1 applied", re-decided from the sealed inputs,
recording nothing), **resume from the stored conversation** after a crash (chain re-verified,
sealed input hash checked, no step re-decided), a **judge-supplied case**
decided by the same agents, an **aggregate audit report** built from traces,
a **hash chain** over trace turns so a quietly edited step is detectable
(our feature, not claimed as Meko's), and the **two-minute auditor** view.

## Run it

Requires Node ≥ 20. No dependencies, nothing to install.

```bash
npm test            # 18 tests, offline
npm start           # http://127.0.0.1:4173 — DEV store unless Meko env is set
```

With real Meko, local open-source (no account —
<https://github.com/yugabyte/meko>) or Cloud:

```bash
MEKO_MCP_URL=http://127.0.0.1:7777/mcp MEKO_API_KEY=$(meko token) npm start
MEKO_MCP_URL=https://mcp.mekodata.ai/mcp MEKO_API_KEY=<Settings > API Keys> npm start

# integration check, and the full 40-case Meko run:
MEKO_MCP_URL=... MEKO_API_KEY=... npm run meko:smoke
MEKO_SMOKE_ALL=1 MEKO_MCP_URL=... MEKO_API_KEY=... npm run meko:smoke
```

See `.env.example`. Keys come from the environment only; none is committed, and
the adapter refuses to start without one rather than inventing a fallback that
looks like Meko.

## Measured

An independent review of this repo (12 Dec 2026) found that several claims had
outrun the code: the promotion gate leaked in the DEV store and was untested in
the middle state, the hash chain did not cover verdicts, resume came from
process memory, the control arm was over-counted, the payload baseline stuffed
all 40 labelled case files into every case, and MCP failures before a response
body were not counted. All of those are fixed above, each with a regression test
in `test/review-fixes.test.mjs`. Numbers from runs before those fixes are
superseded; we do not report them.

**Post-fix real Meko run (12 Dec 2026, local open-source Meko
1.20261210.0 over MCP, `MEKO_SMOKE_ALL=1 npm run meko:smoke`).** The story
checks passed in Meko itself: PR-018 `APPROVED` → PR-007 finding stored
privately → PR-018 still `APPROVED` before promotion → human promotes →
PR-018 `ESCALATED` citing promoted memory (score 0.913) → counterfactual
memory-off `APPROVED`. Tampering with a verdict or with the case summary on
the Meko trace breaks the hash chain, resume was rebuilt from the stored
Meko conversation (5 turns, chain valid), and the auditor explanation was
built from that trace. That first re-run also caught a real bug — Meko
returns the conversation bucket of `context_search` as `{hits, thread}`,
not an array; assuming an array made every case fail closed (V0). Fixed,
with a regression test, then re-run clean below.

| | Real local Meko run (current code) | DEV offline run (same code) |
|---|---|---|
| Hand-labelled cases correct | 40/40 | 40/40 |
| Approved / escalated / rejected | 14 / 18 / 8 | 14 / 18 / 8 |
| Trace turns written (write errors) | 202/202 (0) | 202/202 (0) |
| Trace completeness (required fields, our definition) | 100% | 100% |
| Hash chains valid (verdict, decision, case summary included) | 40/40 | 40/40 |
| Retrieved payload vs fair stuffing baseline | **−19.7%** (69,634 vs 86,738 chars) | −9.1% (78,825 vs 86,738 chars) |
| MCP calls, 40-case run (failed, median) | 389 (0 failed, 11 ms) | — |
| Cases moved by promoted memory | PR-018, PR-031, PR-034 | PR-018, PR-031, PR-034 |
| Replay determinism | — | 40/40 identical decisions *and* step hashes |

Memory story, Meko: as above. The memory-off control arm — same Meko
adapter, fresh datapack, memory ignored (63 calls, 0 failed) — misses
exactly the **3 downstream** cases (PR-018, PR-031, PR-034); the two source
cases escalate on their own finding either way.

The fair baseline is, per case: every policy document + every known audit
finding + that case's own file with its label removed. On a four-document
corpus retrieval saves little (−19.7% in Meko, −9.1% in DEV where keyword
search returns whole documents), and we would rather print that than a
flattering number. It is a payload size, **not** an LLM bill; no token or
cost saving is claimed. MCP call counts include initialize, tools/list and
the upload POST, count network/HTTP/JSON-RPC/body failures, and exclude
polling sleeps.

## Honest limits

- **Meko Cloud is not yet tested.** The same MCP adapter targets
  `https://mcp.mekodata.ai/mcp`, and self-learning/token-usage calls are
  gated on the server's `tools/list`, but Cloud behaviour, latency and
  free-tier quota are unverified; no Cloud key was used for the numbers
  above. What the local re-run did prove: `conversation_get` returns the
  turn metadata resume depends on, and the promotion gate holds in Meko
  where writer and searcher share an `agent_id`.
- 40 synthetic cases with labels written by the same author as the policy is a
  demonstration that the machinery works, not evidence about real procurement.
  40/40 should be read that way; the interesting number is the 3 downstream
  cases the memory-off arm misses. Judge-supplied cases and near-miss vendor
  probes are tested, but there is no blind or external case set yet.
- The static demo cannot hold a key, so it runs the DEV store and is stamped as
  such. The Meko demo is the server.
- Retrieval is Meko's; the guards (promoted only, must name the vendor,
  applicable policy version, fail closed) are ours. A vendor renamed between
  cases would still slip past the name guard.
- Policy thresholds are code constants mirrored in the knowledge-base
  documents, not parsed from retrieved text. The benchmark `runAll` harness
  auto-promotes findings whose synthetic data already says a human verified
  them; the UI story requires an explicit human click. One process, one user:
  no cross-user sharing, self-learning or token-usage call has run yet.
- The demo video was re-recorded from the post-fix Meko run above; any
  earlier recording carries superseded numbers and must not be submitted.
- No real company, vendor, person or purchase is represented.

## Tests

`npm test` (18) — labelled set, the promotion gate including the pre-promotion
middle state, counterfactuals, replay determinism, resume rebuilt from the
stored conversation by a new engine, tamper evidence for verdict/reasons/
decision/evidence/case-summary, the context_search bucket shape, the 3-case control arm, policy-version filtering and
fail-closed retrieval, MCP error counting, the static-file allowlist, custom
cases, the aggregate audit report, and refusal to start the Meko adapter
without credentials.

MIT. Built for ContextCon; Meko is Apache-2.0 by Yugabyte.
