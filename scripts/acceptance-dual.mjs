import assert from 'node:assert/strict';
import { once } from 'node:events';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { performance } from 'node:perf_hooks';
import { Archive } from '../src/evidence/archive.mjs';
import { evidenceServer } from '../src/http/evidence.mjs';

const root = await mkdtemp(join(tmpdir(), 'sortline-dual-acceptance-'));
const archive = new Archive(join(root, 'evidence'));
const maxMilliseconds = 30000;
const maxArchivedTraceBytes = 6 * 1024 * 1024;

function cli(args, expectedCode) {
  const result = spawnSync(process.execPath, ['src/cli.mjs', ...args], {
    encoding: 'utf8',
    timeout: maxMilliseconds,
    maxBuffer: 2 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  assert.equal(result.status, expectedCode, result.stderr || result.stdout);
  return JSON.parse(result.stdout);
}

function run(candidate, disposition) {
  const started = performance.now();
  const report = cli([
    'assess', '--suite', 'fixtures/dual-intake.json', '--reference', 'build/dual-reference.elf',
    '--candidate', 'build/' + candidate + '.elf', '--store', archive.root,
  ], disposition);
  return { report, milliseconds: performance.now() - started };
}

function archivedTraceBytes(report) {
  return report.cases.reduce((total, item) =>
    total + item.reference.capture.traceBytes + item.candidate.capture.traceBytes, 0);
}

async function verifyEndpoints(reportId) {
  const server = evidenceServer(archive);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const endpoint = 'http://127.0.0.1:' + server.address().port;
  try {
    const response = await fetch(endpoint + '/reports/' + reportId);
    assert.equal(response.status, 200);
    const report = await response.json();
    const [pv, manual] = report.cases[0].items;
    assert.equal(pv.id, 'pv-readable');
    assert.equal(manual.id, 'manual-check');
    assert.equal(pv.candidate.observedRoute, 'optical');
    assert.equal(pv.candidate.committed, true);
    assert.equal(manual.candidate.observedRoute, 'review');
    assert.equal(manual.candidate.committed, true);
    const verification = await fetch(endpoint + '/reports/' + reportId + '/verify');
    assert.equal(verification.status, 200);
    const decoded = await verification.json();
    assert.equal(decoded.traces.length, 2);
    assert.deepEqual(decoded.results[0].items.map((item) => item.disposition), ['approved', 'approved']);
    return { pv: pv.decision, manual: manual.decision };
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

try {
  const started = performance.now();
  const clean = run('dual-reference', 0);
  const blocked = run('dual-rollout', 3);
  const ambiguous = run('dual-unattributed', 4);
  const interrupted = run('dual-interrupted', 4);
  const repeated = run('dual-rollout', 3);
  assert.equal(repeated.report.outcome, 'reused');
  assert.equal(repeated.report.id, blocked.report.id);
  for (const assessment of [clean, blocked, ambiguous, interrupted]) {
    assert.ok(assessment.milliseconds < maxMilliseconds, 'dual assessment exceeded time budget');
    const stored = await archive.read(assessment.report.id);
    assert.ok(archivedTraceBytes(stored) <= maxArchivedTraceBytes,
      'dual assessment archived more than 6 MiB of traces');
  }
  assert.equal(clean.report.counts.approved, 1);
  assert.deepEqual(blocked.report.affected, ['merged-pair']);
  assert.deepEqual(ambiguous.report.affected, ['merged-pair']);
  assert.deepEqual(interrupted.report.affected, ['merged-pair']);

  const blockedReport = await archive.read(blocked.report.id);
  assert.deepEqual(blockedReport.cases[0].items.map((item) => item.decision), ['blocked', 'approved']);
  const ambiguousReport = await archive.read(ambiguous.report.id);
  const [pv, manual] = ambiguousReport.cases[0].items;
  assert.equal(pv.decision, 'approved');
  assert.equal(manual.decision, 'inconclusive');
  const candidateAnalysis = ambiguousReport.cases[0].candidate.analysis;
  assert.equal(candidateAnalysis.items[0].state, 'verified');
  assert.equal(candidateAnalysis.items[1].state, 'insufficient');
  assert.deepEqual(candidateAnalysis.unassigned.counts, { begin: 1, commit: 1, end: 1, review: 1, uncertain: 1 });
  const interruptedReport = await archive.read(interrupted.report.id);
  assert.equal(interruptedReport.cases[0].candidate.capture.exitCode, 71);

  const endpoint = await verifyEndpoints(clean.report.id);
  const stray = cli([
    'excerpt', '--id', ambiguous.report.id, '--case', 'merged-pair', '--item', 'unassigned',
    '--role', 'candidate', '--event', 'commit', '--radius', '0', '--store', archive.root,
  ], 0);
  assert.equal(stray.lines[0].probe.symbol, 'route_commit');
  const delta = cli([
    'compare', '--before', blocked.report.id, '--after', clean.report.id, '--store', archive.root,
  ], 0);
  assert.equal(delta.counts.cleared, 1);
  const elapsedMilliseconds = Math.round(performance.now() - started);
  assert.ok(elapsedMilliseconds < maxMilliseconds, 'dual acceptance scenarios exceeded time budget');
  console.log(JSON.stringify({
    baseline: clean.report.decision,
    attributed: endpoint,
    blockedItem: blockedReport.cases[0].items[0].id,
    pendingItem: manual.id,
    unassigned: candidateAnalysis.unassigned.counts,
    earlyExit: interrupted.report.decision,
    recovered: delta.counts.cleared,
    archivedTraceBytes: archivedTraceBytes(await archive.read(clean.report.id)),
    elapsedMilliseconds,
  }));
} finally {
  await rm(root, { recursive: true, force: true });
}
