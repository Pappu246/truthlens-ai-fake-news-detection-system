#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';

const args = Object.fromEntries(process.argv.slice(2).map((item) => {
  const i = item.indexOf('=');
  return i < 0 ? [item.replace(/^--/, ''), ''] : [item.slice(2, i), item.slice(i + 1)];
}));
const required = ['candidates', 'shards', 'predictions', 'report'];
for (const key of required) if (!args[key]) throw new Error('Missing --' + key + '=...');
const TOTAL = 7890;
const RANGES = Array.from({ length: 16 }, (_, i) => {
  const start = i < 2 ? i * 494 : 988 + (i - 2) * 493;
  return { start, count: i < 2 ? 494 : 493 };
});

async function* lines(file) {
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
  } finally { await handle.close(); }
}
async function collectFiles(dir, wanted, found = []) {
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) await collectFiles(full, wanted, found);
    else if (entry.name === wanted) found.push(full);
  }
  return found;
}
function stable(value) { return JSON.stringify(value); }
async function main() {
  const candidateFile = path.resolve(args.candidates);
  const shardRoot = path.resolve(args.shards);
  const candidateIter = lines(candidateFile)[Symbol.asyncIterator]();
  const reportFiles = await collectFiles(shardRoot, 'truthlens-adapter-report.json');
  if (reportFiles.length !== RANGES.length) throw new Error('Expected exactly ' + RANGES.length + ' shard reports, found ' + reportFiles.length);
  await fs.mkdir(path.dirname(path.resolve(args.predictions)), { recursive: true });
  const predictionOut = await fs.open(path.resolve(args.predictions), 'w');
  const reports = [];
  let globalIndex = 0;
  let labelCorrect = 0;
  let productionAccuracyWeighted = 0;
  let recallHits = 0;
  let recallDenominator = 0;
  try {
    for (const range of RANGES) {
      const matches = [];
      for (const reportPath of reportFiles) {
        const report = JSON.parse(await fs.readFile(reportPath, 'utf8'));
        if (report.dataset?.evaluation_start_index === range.start) matches.push({ reportPath, report });
      }
      if (matches.length !== 1) throw new Error('Expected one shard report for start=' + range.start + ', found ' + matches.length);
      const { reportPath, report } = matches[0];
      const count = range.count;
      if (report.benchmark_id !== 'feverous' ||
          report.dataset.evaluation_count !== count ||
          report.dataset.evaluation_end_index !== range.start + count) {
        throw new Error('Shard report range/count mismatch at start=' + range.start);
      }
      const predictionsPath = path.join(path.dirname(reportPath), 'truthlens-predictions.jsonl');
      let shardCount = 0;
      for await (const raw of lines(predictionsPath)) {
        if (shardCount >= count) throw new Error('Too many predictions in shard start=' + range.start);
        const candidate = await candidateIter.next();
        if (candidate.done) throw new Error('Candidate file ended before shard predictions');
        const expected = JSON.parse(candidate.value);
        const actual = JSON.parse(raw);
        if (actual.id !== expected.id || actual.claim !== expected.claim || actual.label !== expected.label) {
          throw new Error('Prediction/candidate identity mismatch at global row ' + globalIndex);
        }
        if (!Array.isArray(actual.predicted_evidence) || actual.evidence === undefined ||
            stable(actual.evidence) !== stable(expected.gold_evidence)) {
          throw new Error('Prediction schema/gold-evidence mismatch at global row ' + globalIndex);
        }
        const candidateIds = new Set((expected.candidates || []).map((item) => item.feverous_id));
        if (actual.predicted_evidence.some((id) => typeof id !== 'string' || !candidateIds.has(id))) {
          throw new Error('Predicted evidence is not grounded in the candidate set at global row ' + globalIndex);
        }
        if (!['SUPPORTS', 'REFUTES', 'NOT ENOUGH INFO'].includes(actual.predicted_label)) {
          throw new Error('Invalid FEVEROUS predicted label at global row ' + globalIndex);
        }
        await predictionOut.write(raw + '\n');
        if (actual.predicted_label === expected.label) labelCorrect++;

        shardCount++;
        globalIndex++;
      }
      if (shardCount !== count) throw new Error('Shard prediction count mismatch at start=' + range.start);
      if (!Number.isFinite(report.metrics?.label_accuracy) || !Number.isFinite(report.metrics?.production_policy_mapped_accuracy)) throw new Error('Shard metrics missing at start=' + range.start);
      productionAccuracyWeighted += report.metrics.production_policy_mapped_accuracy * count;
      reports.push(report);
      recallHits += report.metrics.open_candidate_recall_hits;
      recallDenominator += report.metrics.open_candidate_recall_denominator;
    }
    if (globalIndex !== TOTAL) throw new Error('Combined count mismatch: ' + globalIndex + ' != ' + TOTAL);
    if (!(await candidateIter.next()).done) throw new Error('Candidate file contains rows beyond expected full split');
  } finally {
    await predictionOut.close();
  }
  const first = reports[0];
  for (const report of reports.slice(1)) {
    for (const key of ['protocol_version', 'gold_evidence_in_retrieval', 'scorer_revision']) {
      if (report[key] !== first[key]) throw new Error('Shard provenance mismatch: ' + key);
    }
    if (stable(report.model) !== stable(first.model) ||
        stable(report.runtime_config) !== stable(first.runtime_config) ||
        stable(report.provenance) !== stable(first.provenance)) {
      throw new Error('Shard model/runtime/commit/config provenance mismatch');
    }
  }
  const combined = {
    ...first,
    dataset: {
      ...first.dataset,
      evaluation_count: TOTAL,
      evaluation_start_index: 0,
      evaluation_end_index: TOTAL,
      candidate_recall_denominator: recallDenominator
    },
    performance: { aggregation: '16 isolated shards; cache statistics are shard-local', shard_count: reports.length },
    metrics: {
      label_accuracy: labelCorrect / TOTAL,
      production_policy_mapped_accuracy: productionAccuracyWeighted / TOTAL,
      open_candidate_recall: recallDenominator ? recallHits / recallDenominator : null,
      open_candidate_recall_hits: recallHits,
      open_candidate_recall_denominator: recallDenominator
    },
    predictions_output: path.resolve(args.predictions),
    generated_at: new Date().toISOString(),
    aggregation: { shard_count: reports.length, shard_ranges: RANGES }
  };
  await fs.mkdir(path.dirname(path.resolve(args.report)), { recursive: true });
  await fs.writeFile(path.resolve(args.report), JSON.stringify(combined, null, 2) + '\n');
  console.log(JSON.stringify({ evaluation_count: TOTAL, shards: reports.length, metrics: combined.metrics }, null, 2));
}
main().catch((error) => { console.error(error?.stack || error); process.exit(1); });
