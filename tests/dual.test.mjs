import assert from 'node:assert/strict';
import { test } from 'node:test';
import { analyzeIntake } from '../src/trace/intake.mjs';
import { compareDualCase } from '../src/release/decision.mjs';
import { controllerMode, inspectElf, loadElf } from '../src/elf/controller.mjs';
import { caseArguments, loadSuite, normalizeSuite, suiteDigest } from '../src/contract/suite.mjs';

const { description } = await loadElf('build/dual-reference.elf');
const suite = await loadSuite('fixtures/dual-intake.json');
const [scenario] = suite.cases;
const probes = new Map(description.probes.map((probe) => [probe.name, probe]));

function frame(pc, thread = 1) {
  return 'Trace ' + thread + ': 0x7f7700012345 [0000000000000000/' + pc + '/1040c0b3/00000201] symbol\n';
}

const suffixByEvent = {
  begin: 'cycle_begin', valid: 'valid_scan', uncertain: 'uncertain_scan',
  battery: 'battery_lane', optical: 'optical_lane', mixed: 'mixed_lane', review: 'review_lane',
  commit: 'route_commit', end: 'cycle_end',
};

function slotEvent(slot, event) {
  const prefix = slot === 1 ? 'first_' : 'second_';
  return probes.get(prefix + suffixByEvent[event]).pc;
}

function genericEvent(event) {
  return description.probes.find((probe) => probe.slot === 0 && probe.event === event).pc;
}

function run(lines, stdout = 'optical\nreview\n', termination = 'complete', exitCode = 0) {
  return {
    stdout,
    exitCode,
    signal: null,
    termination,
    trace: Buffer.from(lines.join('')),
  };
}

function slotCycle(slot, events, thread) {
  return events.map((event) => frame(slotEvent(slot, event), thread));
}

test('slot probes attribute interleaved stages to the same item across threads', () => {
  const lines = [
    ...slotCycle(1, ['begin', 'valid'], 3),
    ...slotCycle(2, ['begin', 'uncertain'], 4),
    frame(slotEvent(1, 'optical'), 5),
    frame(slotEvent(2, 'review'), 5),
    frame(slotEvent(1, 'commit'), 6),
    frame(slotEvent(1, 'end'), 6),
    frame(slotEvent(2, 'commit'), 7),
    frame(slotEvent(2, 'end'), 7),
  ];
  const result = analyzeIntake(description, run(lines));
  assert.equal(result.mode, 'dual');
  assert.equal(result.state, 'verified');
  assert.deepEqual(result.items[0].path, ['begin', 'valid', 'optical', 'commit', 'end']);
  assert.deepEqual(result.items[1].path, ['begin', 'uncertain', 'review', 'commit', 'end']);
  assert.equal(result.items[0].state, 'verified');
  assert.equal(result.items[1].state, 'verified');
  assert.equal(result.items[0].phase, 'valid');
  assert.equal(result.items[1].phase, 'uncertain');
  assert.equal(result.items[0].route, 'optical');
  assert.equal(result.items[1].route, 'review');
  assert.ok(result.items[0].committed);
  assert.ok(result.items[1].committed);
  assert.deepEqual(result.items[0].threads, [3, 5, 6]);
  assert.deepEqual(result.items[1].threads, [4, 5, 7]);
  assert.deepEqual(result.outputs, ['optical', 'review']);
  assert.equal(result.items[0].output, 'optical');
  assert.equal(result.items[1].output, 'review');
  assert.equal(result.unassigned.cues.length, 0);
  assert.equal(result.items[0].cues[3].symbol, 'first_route_commit');
  assert.equal(result.items[1].cues[3].symbol, 'second_route_commit');
});

test('thread-chain stop markers from the emulator are tolerated as artifacts', () => {
  const lines = [
    'Stopped execution of TB chain before 0x79da641409c0 [0000000000460c92] __clone\n',
    ...slotCycle(1, ['begin', 'valid', 'optical', 'commit', 'end'], 1),
    ...slotCycle(2, ['begin', 'uncertain', 'review', 'commit', 'end'], 2),
  ];
  const result = analyzeIntake(description, run(lines));
  assert.equal(result.state, 'verified');
  assert.equal(result.chainStops, 1);
  assert.equal(result.unknownLines, 0);
});

test('generic probes cannot hand stages to an item, so that item stays unverified', () => {
  const lines = [
    ...slotCycle(1, ['begin', 'valid', 'optical', 'commit', 'end'], 1),
    frame(genericEvent('begin'), 2),
    frame(genericEvent('uncertain'), 2),
    frame(genericEvent('review'), 3),
    frame(genericEvent('commit'), 3),
    frame(genericEvent('end'), 3),
  ];
  const result = analyzeIntake(description, run(lines));
  assert.equal(result.state, 'insufficient');
  assert.equal(result.items[0].state, 'verified');
  assert.deepEqual(result.items[0].path, ['begin', 'valid', 'optical', 'commit', 'end']);
  assert.equal(result.items[1].state, 'insufficient');
  assert.deepEqual(result.items[1].path, []);
  assert.equal(result.items[1].phase, null);
  assert.equal(result.items[1].route, null);
  assert.equal(result.items[1].committed, false);
  assert.equal(result.unassigned.cues.length, 5);
  assert.deepEqual(result.unassigned.counts, { begin: 1, commit: 1, end: 1, review: 1, uncertain: 1 });
  assert.equal(result.unassigned.cues[3].symbol, 'route_commit');
  assert.equal(result.items[1].issueCounts['cycle-incomplete'], 1);
});

test('structurally identical events on two threads stay unattributed without a handoff relation', () => {
  const lines = [
    ...slotCycle(1, ['begin', 'valid', 'optical'], 1),
    frame(genericEvent('commit'), 2),
    frame(genericEvent('commit'), 3),
    frame(genericEvent('end'), 2),
    frame(genericEvent('end'), 3),
    ...slotCycle(2, ['begin', 'uncertain', 'review'], 4),
  ];
  const result = analyzeIntake(description, run(lines));
  assert.equal(result.items[0].state, 'insufficient');
  assert.equal(result.items[1].state, 'insufficient');
  assert.equal(result.items[0].committed, false);
  assert.equal(result.items[1].committed, false);
  assert.deepEqual(result.unassigned.counts, { commit: 2, end: 2 });
  const completed = [
    ...slotCycle(1, ['begin', 'valid', 'optical', 'commit', 'end'], 1),
    frame(genericEvent('commit'), 2),
    frame(genericEvent('commit'), 3),
    ...slotCycle(2, ['begin', 'uncertain', 'review'], 4),
  ];
  const partial = analyzeIntake(description, run(completed));
  assert.equal(partial.items[0].state, 'verified');
  assert.equal(partial.items[1].state, 'insufficient');
  assert.deepEqual(partial.unassigned.counts, { commit: 2 });
});

test('per-item output lines are checked against the attributed route', () => {
  const lines = [
    ...slotCycle(1, ['begin', 'valid', 'optical', 'commit', 'end'], 1),
    ...slotCycle(2, ['begin', 'uncertain', 'review', 'commit', 'end'], 2),
  ];
  const conflict = analyzeIntake(description, run(lines, 'optical\nmixed\n'));
  assert.equal(conflict.items[0].state, 'verified');
  assert.equal(conflict.items[1].state, 'insufficient');
  assert.equal(conflict.items[1].issueCounts['route-output-conflict'], 1);
  const missing = analyzeIntake(description, run(lines, 'optical\n'));
  assert.equal(missing.outputs, null);
  assert.equal(missing.issueCounts['invalid-controller-output'], 1);
  assert.equal(missing.items[0].state, 'insufficient');
});

test('guest failure and truncated traces taint both items of the run', () => {
  const lines = [
    ...slotCycle(1, ['begin', 'valid'], 1),
    ...slotCycle(2, ['begin', 'uncertain', 'review', 'commit', 'end'], 2),
  ];
  const failed = analyzeIntake(description, run(lines, '', 'guest-error', 71));
  assert.equal(failed.items[0].state, 'insufficient');
  assert.equal(failed.items[1].state, 'insufficient');
  assert.equal(failed.issueCounts['incomplete-execution'], 1);
  assert.equal(failed.items[1].route, 'review');
  const truncated = analyzeIntake(description, {
    ...run(lines.slice(0, 2)),
    trace: Buffer.from(lines[0] + lines[1].slice(0, 30)),
  });
  assert.equal(truncated.issueCounts['incomplete-trace-line'], 1);
  assert.equal(truncated.items[0].state, 'insufficient');
});

test('duplicate slot stages break only the affected item chain', () => {
  const lines = [
    ...slotCycle(1, ['begin', 'valid', 'optical', 'commit', 'commit', 'end'], 1),
    ...slotCycle(2, ['begin', 'uncertain', 'review', 'commit', 'end'], 2),
  ];
  const result = analyzeIntake(description, run(lines));
  assert.equal(result.items[0].state, 'insufficient');
  assert.equal(result.items[0].issueCounts['out-of-sequence'], 1);
  assert.equal(result.items[1].state, 'verified');
});

test('dual case comparison keeps per-item dispositions and tags reasons with the item', () => {
  const reference = analyzeIntake(description, run([
    ...slotCycle(1, ['begin', 'valid', 'optical', 'commit', 'end'], 1),
    ...slotCycle(2, ['begin', 'uncertain', 'review', 'commit', 'end'], 2),
  ]));
  const drifted = analyzeIntake(description, run([
    ...slotCycle(1, ['begin', 'uncertain', 'optical', 'commit', 'end'], 1),
    ...slotCycle(2, ['begin', 'uncertain', 'review', 'commit', 'end'], 2),
  ]));
  const compared = compareDualCase(scenario, reference, drifted);
  assert.equal(compared.decision, 'blocked');
  assert.deepEqual(compared.items.map((item) => item.decision), ['blocked', 'approved']);
  assert.equal(compared.items[0].pathChanged, true);
  assert.equal(compared.pathChanged, true);
  assert.deepEqual(compared.reasons.map((reason) => reason.item), ['pv-readable', 'pv-readable']);
  assert.deepEqual(compared.reasons.map((reason) => reason.code), ['phase', 'path-changed']);
  const unattributed = analyzeIntake(description, run([
    ...slotCycle(1, ['begin', 'valid', 'optical', 'commit', 'end'], 1),
    frame(genericEvent('begin'), 2),
    frame(genericEvent('uncertain'), 2),
    frame(genericEvent('review'), 3),
    frame(genericEvent('commit'), 3),
    frame(genericEvent('end'), 3),
  ]));
  const partial = compareDualCase(scenario, reference, unattributed);
  assert.equal(partial.decision, 'inconclusive');
  assert.deepEqual(partial.items.map((item) => item.decision), ['approved', 'inconclusive']);
  assert.equal(partial.items[1].reasons[0].code, 'unverified-observation');
  const clean = compareDualCase(scenario, reference, reference);
  assert.equal(clean.decision, 'approved');
  assert.equal(clean.pathChanged, false);
  assert.deepEqual(clean.reasons, []);
});

test('schema 2 suites normalize two-item cases and reject malformed handoffs', () => {
  const normalized = normalizeSuite(JSON.parse(JSON.stringify(suite)));
  assert.equal(normalized.schema, 2);
  assert.equal(normalized.cases[0].items.length, 2);
  assert.deepEqual(caseArguments(normalized.cases[0]),
    ['913', '0', '700', '1', '4200', '1800', '700', '0']);
  const raw = JSON.parse(JSON.stringify(suite));
  raw.cases[0].items[1].id = raw.cases[0].items[0].id;
  assert.throws(() => normalizeSuite(raw), /duplicate item pv-readable/);
  const single = JSON.parse(JSON.stringify(suite));
  single.cases[0].items.pop();
  assert.throws(() => normalizeSuite(single), /expected exactly 2 items/);
  const triple = JSON.parse(JSON.stringify(suite));
  triple.cases[0].items.push(structuredClone(triple.cases[0].items[0]));
  assert.throws(() => normalizeSuite(triple), /expected exactly 2 items/);
  const unknown = JSON.parse(JSON.stringify(suite));
  unknown.cases[0].items[0].slot = 1;
  assert.throws(() => normalizeSuite(unknown), /items\[0\].slot: unknown field/);
  const swapped = JSON.parse(JSON.stringify(suite));
  swapped.cases[0].items.reverse();
  assert.notEqual(suiteDigest(swapped), suiteDigest(suite));
  const legacy = normalizeSuite({ schema: 1, id: 'single', cases: [{ id: 'one', reading: { grams: 1, millivolts: 2, reflectance: 3, readable: true }, expect: { route: 'review', phase: 'uncertain' } }] });
  assert.equal(legacy.schema, 1);
  assert.throws(() => normalizeSuite({ schema: 3, id: 'future', cases: [] }), /expected schema 1 or 2/);
});

test('dual ELF layout exposes slot probes while single controllers stay unchanged', async () => {
  assert.equal(controllerMode(description), 'dual');
  assert.equal(description.probes.length, 27);
  assert.equal(description.probes.filter((probe) => probe.slot === 1).length, 9);
  assert.equal(description.probes.filter((probe) => probe.slot === 2).length, 9);
  assert.equal(description.probes.filter((probe) => probe.slot === 0).length, 9);
  const single = (await loadElf('build/reference.elf')).description;
  assert.equal(controllerMode(single), 'single');
  assert.equal(single.probes.length, 9);
  assert.ok(!single.probes.some((probe) => Object.hasOwn(probe, 'slot')));
  const bytes = await loadElf('build/dual-reference.elf');
  assert.equal(controllerMode(bytes.description), 'dual');
});

test('incomplete slot probe sets are rejected during ELF inspection', async () => {
  const { bytes } = await loadElf('build/dual-reference.elf');
  const renamed = Buffer.from(bytes);
  const target = renamed.indexOf('first_route_commit');
  assert.notEqual(target, -1);
  renamed.write('xxxxx', target, 'ascii');
  assert.throws(() => inspectElf(renamed), /missing slot probes: first_route_commit/);
  const genericOnly = Buffer.from(bytes);
  for (const prefix of ['first_', 'second_']) {
    let from = 0;
    while (true) {
      const at = genericOnly.indexOf(prefix, from);
      if (at === -1) break;
      genericOnly.write('______', at, 'ascii');
      from = at + 1;
    }
  }
  const description2 = inspectElf(genericOnly);
  assert.equal(controllerMode(description2), 'single');
});
