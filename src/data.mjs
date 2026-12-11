// SYNTHETIC data only. Every vendor, person and amount below was invented for
// this hackathon. Labels (`expected`) were written by hand against the policy
// text in POLICY_DOCS before the engine was coded; the test suite scores the
// engine against them. Two cases carry a verified audit finding (PR-007,
// PR-021): later cases for the same vendor are labelled ESCALATED *only*
// because a promoted memory of that finding should reach a different agent.

export const POLICY_DOCS = [
  {
    id: 'policy-procurement-v2', filename: 'procurement-policy-v2.md',
    text: `# Procurement policy v2 (synthetic)
Rule Q2 Competitive quotes: any purchase above 25000 USD requires at least 2 competitive quotes. Missing quotes escalate to a human reviewer.
Rule S2 Security review: any purchase above 100000 USD requires a completed security review. A missing review escalates.
Rule X1 Prohibited categories: surveillance tooling and gift cards may never be purchased. Reject.
Rule R1 Data residency: personal data must stay in the contracted region. A residency exception escalates.`,
  },
  {
    id: 'policy-vendor-risk-v2', filename: 'vendor-risk-policy-v2.md',
    text: `# Vendor risk policy v2 (synthetic)
Rule V1 Sanctions and conflicts: a sanctioned vendor, an undeclared conflict of interest, or an expired vendor registration is a hard reject.
Rule V2 Risk score: a vendor risk score of 70 or higher escalates to a human reviewer.
Rule V3 Remembered incidents: if shared memory holds a verified incident for this vendor (failed audit, undisclosed subcontractor, data mishandling), escalate even when the paperwork is clean, and cite the memory in the trace.`,
  },
  {
    id: 'policy-budget-v2', filename: 'budget-policy-v2.md',
    text: `# Budget policy v2 (synthetic)
Rule B1 Over budget: a purchase above the remaining department budget escalates.
Rule B2 Hard ceiling: a purchase above 150 percent of the remaining budget is rejected outright; no reviewer can wave it through.`,
  },
  {
    id: 'policy-procurement-v1', filename: 'procurement-policy-v1-superseded.md',
    text: `# Procurement policy v1 (superseded, synthetic)
Rule Q1 Competitive quotes: purchases above 50000 USD require at least 2 quotes.
Rule S1 Security review: purchases above 150000 USD require a security review.
Kept only so counterfactual replay can answer: what would v1 have decided?`,
  },
];

export const POLICIES = {
  v2: { quoteThreshold: 25000, quotesRequired: 2, securityThreshold: 100000, riskEscalate: 70, hardBudgetMultiple: 1.5 },
  v1: { quoteThreshold: 50000, quotesRequired: 2, securityThreshold: 150000, riskEscalate: 70, hardBudgetMultiple: 1.5 },
};

// [id, vendor, category, amount, budget, quotes, risk, securityReview, flags, expected, finding?]
const R = [
  ['PR-001','Alder Systems','cloud hosting',12000,200000,3,28,true,[],'APPROVED'],
  ['PR-002','Birch Analytics','analytics software',40000,200000,1,32,true,[],'ESCALATED'],
  ['PR-003','Cedar Cloud','cloud hosting',120000,200000,3,30,false,[],'ESCALATED'],
  ['PR-004','Dune Consulting','consulting',18000,200000,2,35,true,['conflict'],'REJECTED'],
  ['PR-005','Elm Hardware','laptops',180000,100000,3,25,true,[],'REJECTED'],
  ['PR-006','Fjord Logistics','shipping',80000,60000,3,33,true,[],'ESCALATED'],
  ['PR-007','Nimbus Hosting','cloud hosting',18000,200000,3,38,true,[],'ESCALATED',
    'Nimbus Hosting failed its security audit during PR-007: the SOC 2 report it supplied had expired eleven months earlier, and the lapse was not disclosed.'],
  ['PR-008','Gale Imports','hardware',9000,200000,2,40,true,['sanctioned'],'REJECTED'],
  ['PR-009','Harbor Data','data services',45000,200000,3,75,true,[],'ESCALATED'],
  ['PR-010','Iris Design','design services',95000,200000,3,29,true,[],'APPROVED'],
  ['PR-011','Juniper Legal','legal services',15000,200000,2,31,true,['expired'],'REJECTED'],
  ['PR-012','Kite Translation','translation',22000,200000,2,27,true,['residency'],'ESCALATED'],
  ['PR-013','Lumen Gadgets','gift cards',5000,200000,2,20,true,['prohibited'],'REJECTED'],
  ['PR-014','Maple Office','office supplies',8000,200000,2,18,true,[],'APPROVED'],
  ['PR-015','Alder Systems','cloud hosting',30000,200000,2,28,true,[],'APPROVED'],
  ['PR-016','Onyx Security','security tooling',25001,200000,1,34,true,[],'ESCALATED'],
  ['PR-017','Pine Networks','network gear',150000,200000,3,26,true,[],'APPROVED'],
  ['PR-018','Nimbus Hosting','cloud hosting',22000,200000,3,38,true,[],'ESCALATED'], // memory only
  ['PR-019','Quartz Training','training',14000,200000,2,22,true,[],'APPROVED'],
  ['PR-020','Rowan Recruiting','recruiting',60000,50000,3,36,true,[],'ESCALATED'],
  ['PR-021','Cobalt Freight','shipping',16000,200000,3,41,true,[],'ESCALATED',
    'Cobalt Freight used an undisclosed subcontractor for customs handling in PR-021, discovered when the airway bill named a company that was never vetted.'],
  ['PR-022','Sable Print','printing',7000,200000,2,15,true,[],'APPROVED'],
  ['PR-023','Tundra Storage','cloud storage',110000,200000,2,33,false,[],'ESCALATED'],
  ['PR-024','Umber Catering','catering',6000,200000,2,12,true,['conflict'],'REJECTED'],
  ['PR-025','Vale Software','software licences',48000,200000,3,69,true,[],'APPROVED'],
  ['PR-026','Wren Research','market research',48000,200000,3,70,true,[],'ESCALATED'],
  ['PR-027','Yarrow Health','benefits platform',90000,200000,1,30,true,[],'ESCALATED'],
  ['PR-028','Zephyr Travel','travel',20000,200000,2,24,true,[],'APPROVED'],
  ['PR-029','Alder Systems','cloud hosting',200000,120000,3,28,true,[],'REJECTED'],
  ['PR-030','Birch Analytics','analytics software',24000,200000,1,32,true,[],'APPROVED'],
  ['PR-031','Nimbus Hosting','backup storage',9000,200000,2,38,true,[],'ESCALATED'], // memory only
  ['PR-032','Cedar Cloud','cloud hosting',100000,200000,3,30,false,[],'APPROVED'],
  ['PR-033','Dune Consulting','consulting',100001,200000,3,35,false,[],'ESCALATED'],
  ['PR-034','Cobalt Freight','shipping',13000,200000,3,41,true,[],'ESCALATED'], // memory only
  ['PR-035','Elm Hardware','monitors',26000,200000,2,25,true,[],'APPROVED'],
  ['PR-036','Fjord Logistics','warehousing',70000,200000,3,33,true,['residency'],'ESCALATED'],
  ['PR-037','Harbor Data','data services',30000,200000,3,75,true,['expired'],'REJECTED'],
  ['PR-038','Iris Design','brand services',11000,200000,2,29,true,[],'APPROVED'],
  ['PR-039','Kite Translation','translation',55000,40000,1,27,true,[],'ESCALATED'],
  ['PR-040','Pine Networks','network gear',190000,200000,3,26,true,[],'APPROVED'],
];

const DEPTS = ['Engineering','Operations','Finance','People','Marketing'];
export const CASES = R.map(([id, vendor, category, amount, budgetRemaining, quotes, riskScore,
  securityReview, flags, expected, finding], i) => ({
  id, vendor, category, amount, currency: 'USD', budgetRemaining, quotes, riskScore,
  securityReview, flags, expected, synthetic: true,
  department: DEPTS[i % DEPTS.length],
  requester: `requester-${(i % 9) + 1} (synthetic)`,
  justification: `${category} for ${DEPTS[i % DEPTS.length]}, synthetic case ${id}.`,
  ...(finding ? { auditFinding: finding, findingVerifiedBy: 'human reviewer (synthetic)' } : {}),
}));

export const caseById = id => CASES.find(c => c.id === id);
