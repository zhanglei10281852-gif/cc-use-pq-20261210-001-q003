import { join } from 'node:path';
import { captureRecord } from '../capture/qemu.mjs';
import { readBounded, sha256 } from '../contract/suite.mjs';
import { analyzeCycle } from '../trace/cycle.mjs';
import { analyzeIntake } from '../trace/intake.mjs';
import { compareCase, compareDualCase, dualDecisionSchema } from '../release/decision.mjs';
import { ArchiveError } from './archive.mjs';

function equal(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

function predicate(flag, message) {
  if (!flag) throw new ArchiveError('integrity', message);
}

async function reconstruct(directory, report, side, role) {
  const trace = await readBounded(join(directory, side.traceFile), report.limits.traceBytes);
  const captured = { ...side.capture, trace };
  predicate(captured.traceSha256 === sha256(trace), role + ' trace changed during review');
  const analysis = report.schema === dualDecisionSchema
    ? analyzeIntake(report.controllers[role], captured)
    : analyzeCycle(report.controllers[role], captured);
  return {
    capture: captureRecord(captured, report.emulator),
    analysis,
  };
}

function reviewDual(report, item, index, reference, candidate) {
  const comparison = compareDualCase(report.suite.cases[index], reference.analysis, candidate.analysis);
  predicate(comparison.id === item.id && comparison.decision === item.decision &&
    comparison.pathChanged === item.pathChanged && equal(comparison.reasons, item.reasons) &&
    equal(comparison.items, item.items),
    'comparison changed on replay: ' + item.id);
  return {
    id: item.id,
    disposition: comparison.decision,
    items: comparison.items.map((sub, itemIndex) => ({
      id: sub.id,
      disposition: sub.decision,
      referenceInstructions: reference.analysis.items[itemIndex].cycleInstructionCount,
      candidateInstructions: candidate.analysis.items[itemIndex].cycleInstructionCount,
    })),
  };
}

export async function review(archive, id) {
  const { report, controllers, traces } = await archive.read(id, { full: true });
  const directory = archive.path(id);
  const results = [];
  for (const [index, item] of report.cases.entries()) {
    const reference = await reconstruct(directory, report, item.reference, 'reference');
    const candidate = await reconstruct(directory, report, item.candidate, 'candidate');
    predicate(equal(reference.analysis, item.reference.analysis), 'reference path changed on replay: ' + item.id);
    predicate(equal(candidate.analysis, item.candidate.analysis), 'candidate path changed on replay: ' + item.id);
    predicate(equal(reference.capture, item.reference.capture), 'reference capture identity mismatch: ' + item.id);
    predicate(equal(candidate.capture, item.candidate.capture), 'candidate capture identity mismatch: ' + item.id);
    if (report.schema === dualDecisionSchema) {
      results.push(reviewDual(report, item, index, reference, candidate));
      continue;
    }
    const comparison = compareCase(report.suite.cases[index], reference.analysis, candidate.analysis);
    predicate(comparison.id === item.id && comparison.decision === item.decision &&
      comparison.pathChanged === item.pathChanged && equal(comparison.reasons, item.reasons),
      'comparison changed on replay: ' + item.id);
    results.push({
      id: item.id,
      disposition: comparison.decision,
      referenceInstructions: reference.analysis.cycleInstructionCount,
      candidateInstructions: candidate.analysis.cycleInstructionCount,
    });
  }
  return { id, status: 'verified', controllers, traces, results };
}

