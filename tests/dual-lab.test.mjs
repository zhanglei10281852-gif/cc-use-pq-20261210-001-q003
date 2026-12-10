import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { performance } from 'node:perf_hooks';
import { Archive } from '../src/evidence/archive.mjs';
import { operatorNote } from '../src/evidence/operator-note.mjs';
import { excerpt } from '../src/evidence/excerpt.mjs';
import { review } from '../src/evidence/review.mjs';
import { assess } from '../src/release/assess.mjs';
import { compareReports } from '../src/release/history.mjs';
import { evidenceServer } from '../src/http/evidence.mjs';

const suitePath = 'fixtures/dual-intake.json';
const referencePath = 'build/dual-reference.elf';
const maxAssessmentMs = 30000;
const maxArchivedTraceBytes = 6 * 1024 * 1024;

async function workspace(t) {
  const path = await mkdtemp(join(tmpdir(), 'sortline-dual-test-'));
  t.after(() => rm(path, { force: true, recursive: true }));
  return path;
}

function archivedTraceBytes(report) {
  return report.cases.reduce((total, item) =>
    total + item.reference.capture.traceBytes + item.candidate.capture.traceBytes, 0);
}

test('dual intake assessment attributes each item its confirmation, path and source', async (t) => {
  const root = await workspace(t);
  const archive = new Archive(join(root, 'evidence'));
  const request = { archive, suitePath, referencePath, candidatePath: 'build/dual-rollout.elf' };
  const start = performance.now();
  const blocked = await assess(request);
  const elapsed = performance.now() - start;
  assert.equal(blocked.outcome, 'created');
  assert.equal(blocked.report.schema, 2);
  assert.equal(blocked.report.summary.decision, 'blocked');
  assert.deepEqual(blocked.report.summary.counts, { approved: 0, inconclusive: 0, blocked: 1 });
  assert.deepEqual(blocked.report.summary.observedRoutes, { optical: 1, review: 1 });
  assert.ok(elapsed < maxAssessmentMs, 'dual assessment exceeded 30 s');
  assert.ok(archivedTraceBytes(blocked.report) <= maxArchivedTraceBytes, 'archived traces exceed 6 MiB');

  const merged = blocked.report.cases[0];
  assert.equal(merged.decision, 'blocked');
  assert.deepEqual(merged.items.map((item) => item.id), ['pv-readable', 'manual-check']);
  assert.deepEqual(merged.items.map((item) => item.decision), ['blocked', 'approved']);
  const candidatePv = merged.candidate.analysis.items[0];
  const candidateManual = merged.candidate.analysis.items[1];
  assert.equal(candidatePv.phase, 'uncertain');
  assert.equal(candidatePv.route, 'optical');
  assert.equal(candidatePv.committed, true);
  assert.deepEqual(candidatePv.path, ['begin', 'uncertain', 'optical', 'commit', 'end']);
  assert.equal(candidateManual.phase, 'uncertain');
  assert.equal(candidateManual.route, 'review');
  assert.equal(candidateManual.committed, true);
  assert.ok(candidatePv.threads.every((thread) => Number.isInteger(thread)));
  assert.ok(candidatePv.threads.length >= 1);
  const commitCue = candidatePv.cues.find((cue) => cue.event === 'commit');
  assert.equal(commitCue.symbol, 'first_route_commit');
  assert.ok(Number.isInteger(commitCue.line));
  assert.equal(merged.candidate.analysis.unassigned.cues.length, 0);
  assert.equal(merged.reference.analysis.items[0].phase, 'valid');
  assert.deepEqual(merged.reasons.map((reason) => reason.item), ['pv-readable', 'pv-readable']);

  const verified = await review(archive, blocked.report.id);
  assert.equal(verified.status, 'verified');
  assert.equal(verified.traces.length, 2);
  assert.equal(verified.results[0].disposition, 'blocked');
  assert.deepEqual(verified.results[0].items.map((item) => item.disposition), ['blocked', 'approved']);
  assert.ok(verified.results[0].items[0].candidateInstructions > 10);

  const clipped = await excerpt(archive, blocked.report.id, {
    caseId: 'merged-pair', itemId: 'pv-readable', role: 'candidate', event: 'uncertain', radius: 1,
  });
  assert.equal(clipped.trace, '001-candidate.trace');
  assert.equal(clipped.lines.length, 3);
  assert.equal(clipped.lines[1].probe.symbol, 'first_uncertain_scan');
  await assert.rejects(excerpt(archive, blocked.report.id, {
    caseId: 'merged-pair', role: 'candidate', event: 'commit',
  }), /item.*required/);
  await assert.rejects(excerpt(archive, blocked.report.id, {
    caseId: 'merged-pair', itemId: 'pv-readable', role: 'candidate', event: 'battery',
  }), /not observed/);

  const note = await operatorNote(archive, blocked.report.id);
  assert.ok(note.includes('## merged-pair · 阻止放行'));
  assert.ok(note.includes('### pv-readable · 阻止放行'));
  assert.ok(note.includes('### manual-check · 可放行'));
  assert.ok(note.includes('工位确认 · 已确认 · 来源 first_route_commit'));
  assert.ok(note.includes('读数待核查 → 光伏材料'));

  const repaired = await assess({ ...request, candidatePath: referencePath });
  assert.equal(repaired.report.summary.decision, 'approved');
  assert.ok(archivedTraceBytes(repaired.report) <= maxArchivedTraceBytes);
  const diff = await compareReports(archive, blocked.report.id, repaired.report.id);
  assert.deepEqual(diff.counts, { same: 0, cleared: 1, 'new-concern': 0, 'now-confirmed': 0, 'now-unverified': 0 });
  assert.equal(diff.cases[0].transition, 'cleared');
  const reused = await assess(request);
  assert.equal(reused.outcome, 'reused');
  assert.deepEqual(reused.report, blocked.report);
  assert.equal((await archive.list()).length, 2);
});

test('missing handoff relation keeps the item pending while the other stands on its evidence', async (t) => {
  const root = await workspace(t);
  const archive = new Archive(join(root, 'evidence'));
  const result = await assess({
    archive, suitePath, referencePath, candidatePath: 'build/dual-unattributed.elf',
  });
  assert.equal(result.report.summary.decision, 'inconclusive');
  const merged = result.report.cases[0];
  assert.deepEqual(merged.items.map((item) => item.decision), ['approved', 'inconclusive']);
  const candidate = merged.candidate.analysis;
  assert.equal(candidate.items[0].state, 'verified');
  assert.deepEqual(candidate.items[0].path, ['begin', 'valid', 'optical', 'commit', 'end']);
  assert.equal(candidate.items[0].committed, true);
  assert.equal(candidate.items[1].state, 'insufficient');
  assert.deepEqual(candidate.items[1].path, []);
  assert.equal(candidate.items[1].committed, false);
  assert.deepEqual(candidate.unassigned.counts, { begin: 1, commit: 1, end: 1, review: 1, uncertain: 1 });
  assert.equal(merged.candidate.capture.stdout, 'optical\nreview\n');
  assert.ok(archivedTraceBytes(result.report) <= maxArchivedTraceBytes);

  const verified = await review(archive, result.report.id);
  assert.deepEqual(verified.results[0].items.map((item) => item.disposition), ['approved', 'inconclusive']);

  const stray = await excerpt(archive, result.report.id, {
    caseId: 'merged-pair', itemId: 'unassigned', role: 'candidate', event: 'commit', radius: 0,
  });
  assert.equal(stray.lines.length, 1);
  assert.equal(stray.lines[0].probe.symbol, 'route_commit');
  assert.equal(stray.lines[0].probe.slot, undefined);

  const note = await operatorNote(archive, result.report.id);
  assert.ok(note.includes('### manual-check · 证据不足'));
  assert.ok(note.includes('工位确认 · 未确认'));
  assert.ok(note.includes('未归属记录'));
  assert.ok(note.includes('缺少交接关系'));

  const server = evidenceServer(archive);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const endpoint = 'http://127.0.0.1:' + server.address().port;
  const response = await fetch(endpoint + '/reports/' + result.report.id);
  assert.equal(response.status, 200);
  const body = await response.json();
  const [pv, manual] = body.cases[0].items;
  assert.equal(pv.id, 'pv-readable');
  assert.equal(pv.decision, 'approved');
  assert.equal(pv.candidate.observedRoute, 'optical');
  assert.equal(pv.candidate.committed, true);
  assert.deepEqual(pv.candidate.buildPath, ['begin', 'valid', 'optical', 'commit', 'end']);
  assert.equal(manual.id, 'manual-check');
  assert.equal(manual.decision, 'inconclusive');
  assert.equal(manual.candidate.observedRoute, null);
  assert.equal(manual.candidate.committed, false);
  assert.deepEqual(manual.candidate.buildPath, []);
  assert.equal(body.cases[0].candidate.termination, 'complete');
  const verification = await fetch(endpoint + '/reports/' + result.report.id + '/verify');
  assert.equal(verification.status, 200);
  assert.equal((await verification.json()).results[0].items[1].disposition, 'inconclusive');
});

test('guest exit mid-intake keeps partial per-item evidence inconclusive', async (t) => {
  const root = await workspace(t);
  const archive = new Archive(join(root, 'evidence'));
  const result = await assess({
    archive, suitePath, referencePath, candidatePath: 'build/dual-interrupted.elf',
  });
  assert.equal(result.report.summary.decision, 'inconclusive');
  const merged = result.report.cases[0];
  assert.equal(merged.candidate.capture.termination, 'guest-error');
  assert.equal(merged.candidate.capture.exitCode, 71);
  assert.deepEqual(merged.candidate.analysis.items[0].path, ['begin']);
  assert.deepEqual(merged.candidate.analysis.items[1].path, []);
  assert.deepEqual(merged.items.map((item) => item.decision), ['inconclusive', 'inconclusive']);
  assert.equal((await review(archive, result.report.id)).results[0].disposition, 'inconclusive');
  const recovered = await assess({
    archive, suitePath, referencePath, candidatePath: referencePath,
  });
  assert.equal(recovered.report.summary.decision, 'approved');
  const change = await compareReports(archive, result.report.id, recovered.report.id);
  assert.equal(change.cases[0].transition, 'cleared');
  assert.equal(change.cases[0].before.termination, 'guest-error');
});

test('controller layout must match the suite intake mode', async (t) => {
  const root = await workspace(t);
  const archive = new Archive(join(root, 'evidence'));
  await assert.rejects(assess({
    archive, suitePath, referencePath: 'build/reference.elf', candidatePath: 'build/rollout.elf',
  }), /probe layout does not match suite schema 2/);
  await assert.rejects(assess({
    archive, suitePath: 'fixtures/intake.json', referencePath, candidatePath: referencePath,
  }), /probe layout does not match suite schema 1/);
  await assert.rejects(assess({
    archive, suitePath, referencePath, candidatePath: 'build/rollout.elf',
  }), /probe layout does not match suite schema 2/);
  assert.deepEqual(await archive.list(), []);
  const valid = await assess({ archive, suitePath, referencePath, candidatePath: referencePath });
  assert.equal(valid.report.summary.decision, 'approved');
  assert.deepEqual(await readdir(archive.root), [valid.report.id]);
});
