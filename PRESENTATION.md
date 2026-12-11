# Custody — presentation (ContextCon, auditability)

Numbers below are from the current DEV run recorded in README.md (12 Dec 2026,
after the independent-review fixes). The post-fix Meko run is pending — no Meko
number may go on a slide until that run exists, and any video recorded before
the fixes carries superseded numbers and must be re-recorded.

1. **The question an auditor actually asks.** Not "was the model smart?" but
   "who decided this, on what evidence, and would it decide the same way
   tomorrow?" Multi-agent systems usually cannot answer, because context dies
   with the session.
2. **Custody.** Five agents decide a purchase — Intake, Policy, Vendor-Risk,
   Budget, Approver — and an Auditor reads only the trace. Meko is the shared
   context: datapack, knowledge, memory, conversations, artifacts.
3. **The memory story (live).** PR-018 clean → APPROVED. PR-007 catches Nimbus
   with an expired SOC 2 report → private memory → PR-018 *still* APPROVED,
   because unpromoted memory changes nothing. A human clicks the gate →
   promoted → PR-018 ESCALATED, memory cited with id and score.
   Line to say: "An agent may remember; only a verified, promoted memory
   becomes collective knowledge."
4. **Show your work.** One trace on screen: sealed input hash, retrieved
   applicable policy text, rules fired, evidence ids, reasoning, hash chain
   that covers the verdict and the decision itself. Start the two-minute
   timer and read the auditor explanation aloud. Offer the judge their own
   case, and the aggregate audit report download.
5. **Counterfactual replay.** Same sealed inputs, one thing removed: memory
   off → APPROVED; policy v1 → PR-002 flips. Nothing recorded, nothing changed.
6. **Crash and resume.** Kill it after Policy; resume rebuilt from the stored
   conversation, chain re-verified, no step re-decided. Then edit a verdict
   and watch the hash chain fail.
7. **How Meko is used.** The table from the README, including the two behaviours
   we found by running it (conversation ownership, promoted memory returning in
   the knowledge bucket), what is Cloud-only, and the honest split: thresholds
   are code constants mirrored in the documents; retrieval supplies cited rule
   text and fails closed when empty.
8. **Measured (DEV, current code; Meko column pending its re-run).** 40/40
   hand-labelled synthetic cases, 202/202 trace turns written with 0 write
   errors, 40/40 hash chains, retrieved payload −9.1% versus a fair stuffing
   baseline (all policy docs + all findings + the case's own unlabelled file).
   Memory-off control arm misses exactly the 3 downstream cases — that is the
   value of promoted shared memory, isolated. Say plainly that an independent
   review caught flattering numbers here and this is the corrected set.
9. **Honest limits.** Synthetic, same-author labels, Cloud and the post-fix
   Meko run not yet done, payload is not an LLM bill, deterministic on purpose,
   one process and one user so far. Say it before a judge has to ask.
10. **Where it goes.** Real procurement/approval flows, Cloud datapacks shared
    across teams, self-learning verify on weak searches, an LLM that phrases
    explanations but never moves a verdict.

Demo script order for the video (<5 min): stamp showing the live context →
memory story including the pre-promotion middle state and the human click →
trace → two-minute explanation → judge case → counterfactual → crash/resume →
run all 40 and the metrics table → limits.
