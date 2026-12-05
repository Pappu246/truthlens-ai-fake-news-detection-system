#!/usr/bin/env node
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const TOTAL = 19998;
const RANGE_COUNT = 16;
const RANGES = Array.from({ length: RANGE_COUNT }, (_, i) => {
  const count = i < 14 ? 1250 : 1249;
  const start = i < 14 ? i * 1250 : 17500 + (i - 14) * 1249;
  return { start, count };
});
const REQUIRED_LABELS = new Set(['SUPPORTS', 'REFUTES', 'NOT ENOUGH INFO']);

function parseArgs(argv) {
  const result = {};
  for (const item of argv) {
    if (!item.startsWith('--')) continue;
    const at = item.indexOf('=');
    if (at < 0) result[item.slice(2)] = '';
    else result[item.slice(2, at)] = item.slice(at + 1);
  }
  return result;
}
function stable(value) { return JSON.stringify(value); }
async function* readLines(file) {
  let pending = '';
  const handle = await fs.open(file, 'r');
  try {
    const stream = handle.createReadStream({ encoding: 'utf8' });
    for await (const chunk of stream) {
      const parts = (pending + chunk).split(/\r?\n/);
      pending = parts.pop() || '';
      for (const part of parts) if (part.trim()) yield part;
    }
    if (pending.trim()) yield pending;
  } finally {
    await handle.close();
  }
}
async function collectReports(dir, found = []) {
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) await collectReports(full, found);
    else if (entry.name === 'truthlens-adapter-report.json') found.push(full);
  }
  return found;
}
function requireSameProvenance(reports) {
  const first = reports[0];
  const fields = [
    ['protocol_version'],
    ['gold_evidence_in_retrieval'],
    ['dataset', 'name'],
    ['dataset', 'version_or_split'],
    ['dataset', 'claims_sha256'],
    ['dataset', 'corpus_sha256'],
    ['model'],
    ['runtime_config'],
    ['provenance', 'commit_sha'],
    ['provenance', 'configuration_sha256'],
    ['provenance', 'protocol_manifest_sha256'],
    ['provenance', 'model_manifest_sha256']
  ];
  for (const report of reports.slice(1)) {
    for (const field of fields) {
      let a = first;
      let b = report;
      for (const key of field) { a = a?.[key]; b = b?.[key]; }
      if (stable(a) !== stable(b)) {
        throw new Error('Shard provenance mismatch: ' + field.join('.'));
      }
    }
  }
}
function evidenceKey(page, line) { return String(page) + '::' + String(line); }

export async function aggregate({ candidateFile, shardRoot, predictionsPath, reportPath }) {
  const candidateIter = readLines(candidateFile)[Symbol.asyncIterator]();
  const reportFiles = await collectReports(shardRoot);
  if (reportFiles.length !== RANGES.length) {
    throw new Error('Expected exactly ' + RANGES.length + ' shard reports, found ' + reportFiles.length);
  }
  const reportsByStart = new Map();
  for (const reportPath of reportFiles) {
    const report = JSON.parse(await fs.readFile(reportPath, 'utf8'));
    const start = report.dataset?.evaluation_start_index;
    if (!Number.isSafeInteger(start) || reportsByStart.has(start)) {
      throw new Error('Invalid or duplicate shard start index: ' + start);
    }
    reportsByStart.set(start, { reportPath, report });
  }
  const predictions = [];
  const reports = [];
  let labelCorrect = 0;
  let productionCorrectWeighted = 0;
  let recallHits = 0;
  let recallDenominator = 0;
  let globalIndex = 0;

  for (const range of RANGES) {
    const match = reportsByStart.get(range.start);
    if (!match) throw new Error('Missing shard report at start=' + range.start);
    const { reportPath, report } = match;
    if (report.benchmark_id !== 'fever' ||
        report.dataset.evaluation_count !== range.count ||
        report.dataset.evaluation_end_index !== range.start + range.count) {
      throw new Error('Shard report range/count mismatch at start=' + range.start);
    }
    const shardPredictionsPath = path.join(path.dirname(reportPath), 'truthlens-predictions.json');
    const shardPredictions = JSON.parse(await fs.readFile(shardPredictionsPath, 'utf8'));
    if (!Array.isArray(shardPredictions) || shardPredictions.length !== range.count) {
      throw new Error('Shard prediction count mismatch at start=' + range.start);
    }

    for (const actual of shardPredictions) {
      const candidateLine = await candidateIter.next();
      if (candidateLine.done) throw new Error('Candidate file ended before prediction rows');
      const expected = JSON.parse(candidateLine.value);
      if (actual.id !== expected.id || actual.label !== expected.label) {
        throw new Error('Prediction/candidate identity mismatch at row=' + globalIndex);
      }
      if (typeof actual.claim !== 'string' || actual.claim !== expected.claim) {
        throw new Error('Prediction claim mismatch at row=' + globalIndex);
      }
      if (stable(actual.evidence) !== stable(expected.gold_evidence)) {
        throw new Error('Gold evidence mismatch at row=' + globalIndex);
      }
      if (!REQUIRED_LABELS.has(actual.predicted_label)) {
        throw new Error('Invalid FEVER predicted label at row=' + globalIndex);
      }
      if (!Array.isArray(actual.predicted_evidence)) {
        throw new Error('Predicted evidence must be an array at row=' + globalIndex);
      }
      const candidateEvidence = new Set((expected.candidates || []).map(
        item => evidenceKey(item.fever_page, item.fever_line)
      ));
      for (const item of actual.predicted_evidence) {
        if (!Array.isArray(item) || item.length !== 2 ||
            !candidateEvidence.has(evidenceKey(item[0], item[1]))) {
          throw new Error('Predicted evidence is not grounded in retrieved candidates at row=' + globalIndex);
        }
      }
      if (actual.predicted_label === expected.label) labelCorrect++;
      predictions.push(actual);
      globalIndex++;
    }

    const metrics = report.metrics || {};
    if (!Number.isFinite(metrics.production_policy_mapped_accuracy) ||
        !Number.isFinite(metrics.open_candidate_recall_hits) ||
        !Number.isFinite(metrics.open_candidate_recall_denominator) ||
        metrics.open_candidate_recall_hits < 0 ||
        metrics.open_candidate_recall_denominator < metrics.open_candidate_recall_hits) {
      throw new Error('Invalid shard metrics at start=' + range.start);
    }
    productionCorrectWeighted += metrics.production_policy_mapped_accuracy * range.count;
    recallHits += metrics.open_candidate_recall_hits;
    recallDenominator += metrics.open_candidate_recall_denominator;
    reports.push(report);
  }

  if (globalIndex !== TOTAL) throw new Error('Combined count mismatch: ' + globalIndex);
  if (!(await candidateIter.next()).done) throw new Error('Candidate file has rows beyond the expected full split');
  requireSameProvenance(reports);

  const first = reports[0];
  const combined = {
    benchmark_id: 'fever',
    protocol_version: first.protocol_version,
    gold_evidence_in_retrieval: first.gold_evidence_in_retrieval,
    dataset: {
      ...first.dataset,
      evaluation_count: TOTAL,
      evaluation_start_index: 0,
      evaluation_end_index: TOTAL,
      candidate_recall_denominator: recallDenominator
    },
    model: first.model,
    runtime_config: first.runtime_config,
    provenance: {
      ...first.provenance,
      generated_at: new Date().toISOString()
    },
    performance: {
      aggregation: '16 isolated shards; embedding cache statistics are shard-local',
      shard_count: reports.length
    },
    metrics: {
      label_accuracy: labelCorrect / TOTAL,
      production_policy_mapped_accuracy: productionCorrectWeighted / TOTAL,
      open_candidate_recall: recallDenominator ? recallHits / recallDenominator : null,
      open_candidate_recall_hits: recallHits,
      open_candidate_recall_denominator: recallDenominator
    },
    predictions_output: path.resolve(predictionsPath),
    aggregation: { shard_count: reports.length, shard_ranges: RANGES }
  };
  await fs.mkdir(path.dirname(path.resolve(predictionsPath)), { recursive: true });
  await fs.writeFile(path.resolve(predictionsPath), JSON.stringify(predictions) + '\n');
  await fs.mkdir(path.dirname(path.resolve(reportPath)), { recursive: true });
  await fs.writeFile(path.resolve(reportPath), JSON.stringify(combined, null, 2) + '\n');
  console.log(JSON.stringify({
    evaluation_count: TOTAL,
    shard_count: reports.length,
    metrics: combined.metrics
  }, null, 2));
  return combined;
}

async function selfTest() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'truthlens-fever-shard-test-'));
  try {
    const candidatesPath = path.join(root, 'candidates.jsonl');
    const shardRoot = path.join(root, 'shards');
    await fs.mkdir(shardRoot, { recursive: true });
    const candidateLines = [];
    for (let i = 0; i < TOTAL; i++) {
      candidateLines.push(JSON.stringify({
        id: i,
        claim: 'claim ' + i,
        label: 'SUPPORTS',
        gold_evidence: [[[0, 0, 'page-' + i, 0]]],
        candidates: [{ fever_page: 'page-' + i, fever_line: 0 }]
      }));
    }
    await fs.writeFile(candidatesPath, candidateLines.join('\n') + '\n');
    for (const range of RANGES) {
      const dir = path.join(shardRoot, 'shard-' + range.start);
      await fs.mkdir(dir);
      const shardPredictions = [];
      for (let i = range.start; i < range.start + range.count; i++) {
        shardPredictions.push({
          id: i,
          claim: 'claim ' + i,
          label: 'SUPPORTS',
          predicted_label: 'SUPPORTS',
          evidence: [[[0, 0, 'page-' + i, 0]]],
          predicted_evidence: [['page-' + i, 0]]
        });
      }
      const report = {
        benchmark_id: 'fever',
        protocol_version: 'test-v1',
        gold_evidence_in_retrieval: false,
        dataset: {
          name: 'FEVER',
          version_or_split: 'shared_task_dev',
          claims_sha256: 'test-claims',
          corpus_sha256: 'test-corpus',
          evaluation_count: range.count,
          evaluation_start_index: range.start,
          evaluation_end_index: range.start + range.count
        },
        model: { name: 'fixture', manifest_sha256: 'fixture-model' },
        runtime_config: { fixture: true },
        provenance: {
          commit_sha: 'a'.repeat(40),
          configuration_sha256: 'fixture-config',
          protocol_manifest_sha256: 'fixture-protocol',
          model_manifest_sha256: 'fixture-model',
          generated_at: 'per-shard timestamp'
        },
        metrics: {
          production_policy_mapped_accuracy: 1,
          open_candidate_recall_hits: range.count,
          open_candidate_recall_denominator: range.count
        }
      };
      await fs.writeFile(path.join(dir, 'truthlens-adapter-report.json'), JSON.stringify(report));
      await fs.writeFile(path.join(dir, 'truthlens-predictions.json'), JSON.stringify(shardPredictions));
    }
    const result = await aggregate({
      candidateFile: candidatesPath,
      shardRoot,
      predictionsPath: path.join(root, 'combined', 'truthlens-predictions.json'),
      reportPath: path.join(root, 'combined', 'truthlens-adapter-report.json')
    });
    const predictions = JSON.parse(await fs.readFile(path.join(root, 'combined', 'truthlens-predictions.json'), 'utf8'));
    if (predictions.length !== TOTAL || result.metrics.label_accuracy !== 1 ||
        result.metrics.production_policy_mapped_accuracy !== 1 ||
        result.metrics.open_candidate_recall !== 1) {
      throw new Error('FEVER shard aggregator self-test failed');
    }
    console.log('FEVER shard aggregator self-test: PASS');
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

const args = parseArgs(process.argv.slice(2));
if (args['self-test'] !== undefined) {
  selfTest().catch(error => { console.error(error?.stack || error); process.exit(1); });
} else {
  const required = ['candidates', 'shards', 'predictions', 'report'];
  for (const key of required) if (!args[key]) throw new Error('Missing --' + key + '=...');
  aggregate({
    candidateFile: path.resolve(args.candidates),
    shardRoot: path.resolve(args.shards),
    predictionsPath: path.resolve(args.predictions),
    reportPath: path.resolve(args.report)
  }).catch(error => { console.error(error?.stack || error); process.exit(1); });
}
