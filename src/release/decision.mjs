import { sha256 } from '../contract/suite.mjs';

export const decisionSchema = 1;
export const dualDecisionSchema = 2;
const severity = Object.freeze(['approved', 'inconclusive', 'blocked']);

function note(side, code, expected = null, observed = null) {
  return { side, code, expected, observed };
}

function sideCriteria(side, trace, contract) {
  if (trace.state !== 'verified') {
    return { verified: false, mismatches: [], reasons: [
      note(side, 'unverified-observation', 'verified cycle', trace.issueCounts),
    ] };
  }
  const mismatches = [];
  if (trace.phase !== contract.phase) {
    mismatches.push(note(side, 'phase', contract.phase, trace.phase));
  }
  if (trace.route !== contract.route) {
    mismatches.push(note(side, 'route', contract.route, trace.route));
  }
  return { verified: true, mismatches, reasons: [] };
}

export function compareCase(casePlan, reference, candidate) {
  const contract = casePlan.expect;
  const control = sideCriteria('reference', reference, contract);
  const rollout = sideCriteria('candidate', candidate, contract);
  const reasons = [...control.reasons, ...control.mismatches, ...rollout.reasons, ...rollout.mismatches];
  let pathChanged = null;
  if (control.verified && rollout.verified) {
    pathChanged = reference.path.length !== candidate.path.length ||
      reference.path.some((event, index) => event !== candidate.path[index]);
    if (pathChanged && contract.requireSamePath) {
      reasons.push(note('comparison', 'path-changed', reference.path, candidate.path));
    }
  }

  let decision = 'approved';
  if (rollout.mismatches.length > 0 || (control.mismatches.length === 0 && pathChanged && contract.requireSamePath)) {
    decision = 'blocked';
  } else if (!control.verified || !rollout.verified || control.mismatches.length > 0) {
    decision = 'inconclusive';
  }
  return { id: casePlan.id, decision, pathChanged, reasons };
}

export function compareDualCase(casePlan, reference, candidate) {
  const items = casePlan.items.map((itemPlan, index) => ({
    id: itemPlan.id,
    ...compareCase(itemPlan, reference.items[index], candidate.items[index]),
  }));
  const decision = [...severity].reverse().find((value) => items.some((item) => item.decision === value));
  const pathChanged = items.every((item) => item.pathChanged === null)
    ? null
    : items.some((item) => item.pathChanged);
  const reasons = items.flatMap((item) => item.reasons.map((reason) => ({ item: item.id, ...reason })));
  return { id: casePlan.id, decision, pathChanged, reasons, items };
}

export function summarizeCases(comparisons) {
  if (comparisons.length === 0) throw new Error('cannot summarize an empty suite');
  const counts = { approved: 0, inconclusive: 0, blocked: 0 };
  const affected = [];
  const observedRoutes = new Map();
  for (const item of comparisons) {
    if (!Object.hasOwn(counts, item.decision)) throw new Error('unknown decision ' + item.decision);
    counts[item.decision] += 1;
    if (item.decision !== 'approved') affected.push(item.id);
    const analyses = Array.isArray(item.items) ? item.candidate.analysis.items : [item.candidate.analysis];
    for (const analysis of analyses) {
      if (analysis.state === 'verified') {
        const route = analysis.route;
        observedRoutes.set(route, (observedRoutes.get(route) ?? 0) + 1);
      }
    }
  }
  return {
    decision: [...severity].reverse().find((value) => counts[value] > 0),
    total: comparisons.length,
    counts,
    affected,
    observedRoutes: Object.fromEntries([...observedRoutes].sort(([a], [b]) => a.localeCompare(b))),
  };
}

export function evidenceKey({ decisionSchema: schema = decisionSchema, suiteHash, reference, candidate, emulator, limits }) {
  const identity = {
    decisionSchema: schema,
    suiteHash,
    reference: reference.sha256,
    candidate: candidate.sha256,
    emulator,
    limits,
  };
  return sha256(JSON.stringify(identity));
}

export function makeReport(plan, cases, createdAt) {
  const summary = summarizeCases(cases);
  return {
    schema: plan.decisionSchema ?? decisionSchema,
    id: plan.id,
    createdAt,
    suite: plan.suite,
    suiteHash: plan.suiteHash,
    emulator: plan.emulator,
    limits: plan.limits,
    controllers: { reference: plan.reference, candidate: plan.candidate },
    summary,
    cases,
  };
}

