import { caseArguments, InputError, loadSuite, suiteDigest } from '../contract/suite.mjs';
import { controllerMode, loadElf } from '../elf/controller.mjs';
import { captureController, captureRecord, inspectEmulator, limits, withControllers } from '../capture/qemu.mjs';
import { analyzeCycle } from '../trace/cycle.mjs';
import { analyzeIntake } from '../trace/intake.mjs';
import { compareCase, compareDualCase, evidenceKey, makeReport } from './decision.mjs';

function abortIfRequested(signal) {
  if (signal?.aborted) throw signal.reason ?? new Error('assessment cancelled');
}

async function prepareAssessment(request) {
  const [suite, reference, candidate, emulator] = await Promise.all([
    loadSuite(request.suitePath),
    loadElf(request.referencePath),
    loadElf(request.candidatePath),
    inspectEmulator(),
  ]);
  abortIfRequested(request.signal);
  const mode = suite.schema === 2 ? 'dual' : 'single';
  for (const [role, loaded] of [['reference', reference], ['candidate', candidate]]) {
    if (controllerMode(loaded.description) !== mode) {
      throw new InputError(role, 'controller probe layout does not match suite schema ' + suite.schema);
    }
  }
  const identity = {
    decisionSchema: suite.schema,
    suiteHash: suiteDigest(suite),
    reference: reference.description,
    candidate: candidate.description,
    emulator,
    limits: limits(request.limits),
  };
  return {
    plan: { id: evidenceKey(identity), suite, mode, ...identity },
    binaries: { reference: reference.bytes, candidate: candidate.bytes },
  };
}

async function captureSide(context, role, item, index) {
  abortIfRequested(context.signal);
  const captured = await captureController(context.paths[role], caseArguments(item), {
    cwd: context.cwd,
    limits: context.plan.limits,
    signal: context.signal,
  });
  abortIfRequested(context.signal);
  const analysis = context.plan.mode === 'dual'
    ? analyzeIntake(context.plan[role], captured)
    : analyzeCycle(context.plan[role], captured);
  const traceFile = await context.publication.trace(index, role, captured.trace);
  return {
    traceFile,
    capture: captureRecord(captured, context.plan.emulator),
    analysis,
  };
}

async function assessCases(context) {
  const results = [];
  for (const [index, item] of context.plan.suite.cases.entries()) {
    const reference = await captureSide(context, 'reference', item, index);
    const candidate = await captureSide(context, 'candidate', item, index);
    const compared = context.plan.mode === 'dual'
      ? compareDualCase(item, reference.analysis, candidate.analysis)
      : compareCase(item, reference.analysis, candidate.analysis);
    results.push({ ...compared, reference, candidate });
  }
  return results;
}

export async function assess(request) {
  const { plan, binaries } = await prepareAssessment(request);
  const existing = await request.archive.existing(plan.id);
  if (existing) return { outcome: 'reused', report: existing.report };
  const publication = await request.archive.begin(plan.id);
  try {
    await publication.controller('reference', binaries.reference);
    await publication.controller('candidate', binaries.candidate);
    const cases = await withControllers(binaries, (paths, cwd) => assessCases({
      plan, publication, paths, cwd, signal: request.signal,
    }));
    abortIfRequested(request.signal);
    return await publication.commit(makeReport(plan, cases, new Date().toISOString()));
  } finally {
    await publication.discard();
  }
}

