import { captureFailure, makeIssueRecorder, scanLines, traceLine, validateSequence } from './cycle.mjs';

const cueLimit = 48;
const chainStop = /^Stopped execution of TB chain before 0x[0-9a-f]+ \[[0-9a-f]{16}\](?: .*)?$/;

function blankItem(slot) {
  return { slot, cues: [], open: false, cycleInstructionCount: 0, threads: new Set() };
}

function eventCounts(cues) {
  const counts = {};
  for (const cue of cues) counts[cue.event] = (counts[cue.event] ?? 0) + 1;
  return Object.fromEntries(Object.entries(counts).sort(([a], [b]) => a.localeCompare(b)));
}

function decodeDualOutput(stdout, add) {
  const normalized = stdout.replace(/\r\n/g, '\n');
  const match = /^(battery|optical|mixed|review)\n(battery|optical|mixed|review)\n$/.exec(normalized);
  if (!match) {
    add('invalid-controller-output');
    return null;
  }
  return [match[1], match[2]];
}

function analyzeItem(item, output, runIssueCounts) {
  const recorder = makeIssueRecorder();
  const observations = validateSequence(item.cues, recorder.add);
  if (output !== null && observations.route !== null && output !== observations.route) {
    recorder.add('route-output-conflict', null, observations.route + ' vs ' + output);
  }
  const diagnostics = recorder.result();
  const tainted = Object.keys(diagnostics.issueCounts).length > 0 ||
    Object.keys(runIssueCounts).length > 0;
  return {
    slot: item.slot,
    state: tainted ? 'insufficient' : 'verified',
    ...observations,
    output,
    path: item.cues.map(({ event }) => event),
    cues: item.cues,
    threads: [...item.threads].map(Number).sort((a, b) => a - b),
    cycleInstructionCount: item.cycleInstructionCount,
    ...diagnostics,
  };
}

export function analyzeIntake(controller, capture) {
  const indexed = new Map(controller.probes.map((probe) => [probe.pc, probe]));
  const recorder = makeIssueRecorder();
  const items = [blankItem(1), blankItem(2)];
  const unassigned = [];
  const threads = new Set();
  let instructionCount = 0;
  let unknownLines = 0;
  let chainStops = 0;

  scanLines(capture.trace, (line, ordinal, incomplete) => {
    if (incomplete) {
      recorder.add('incomplete-trace-line', ordinal);
      return;
    }
    if (chainStop.test(line)) {
      chainStops += 1;
      return;
    }
    const entry = traceLine.exec(line);
    if (!entry) {
      unknownLines += 1;
      recorder.add('unexpected-trace-line', ordinal, line.slice(0, 160));
      return;
    }
    const [, thread, pc] = entry;
    instructionCount += 1;
    threads.add(thread);
    const probe = indexed.get(pc);
    const owner = probe && probe.slot >= 1 ? items[probe.slot - 1] : null;
    if (owner && probe.event === 'begin') owner.open = true;
    for (const item of items) {
      if (item.open) item.cycleInstructionCount += 1;
    }
    if (owner && probe.event === 'end') owner.open = false;
    if (owner) {
      owner.threads.add(thread);
      if (owner.cues.length < cueLimit) {
        owner.cues.push({ event: probe.event, symbol: probe.name, pc, line: ordinal, thread: Number(thread) });
      } else {
        recorder.add('too-many-probes', ordinal, probe.name);
      }
    } else if (probe) {
      if (unassigned.length < cueLimit) {
        unassigned.push({ event: probe.event, symbol: probe.name, pc, line: ordinal, thread: Number(thread) });
      } else {
        recorder.add('too-many-probes', ordinal, probe.name);
      }
    }
  });

  if (instructionCount === 0) recorder.add('missing-execution');
  const outputs = decodeDualOutput(capture.stdout, recorder.add);
  const failure = captureFailure(capture);
  if (failure) recorder.add('incomplete-execution', null, failure.kind);
  const run = recorder.result();
  const analyses = items.map((item, index) =>
    analyzeItem(item, outputs === null ? null : outputs[index], run.issueCounts));
  return {
    mode: 'dual',
    state: analyses.every((analysis) => analysis.state === 'verified') ? 'verified' : 'insufficient',
    items: analyses,
    unassigned: { cues: unassigned, counts: eventCounts(unassigned) },
    outputs,
    instructionCount,
    unknownLines,
    chainStops,
    threads: [...threads].map(Number).sort((a, b) => a - b),
    ...run,
  };
}
