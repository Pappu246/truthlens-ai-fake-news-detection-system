/**
 * Research-only sentence-window comparison on evidence retrieved by the real
 * SciFact pipeline. Gold labels are read only after both predictions exist.
 * Retrieval, reranking, decision policy, models, and production remain fixed.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { verifyClaimV2 } from '../server/v2/pipeline.js';
import { DEFAULT_DECISION_THRESHOLDS } from '../server/v2/decision/decisionPolicy.js';
import { PretrainedNliAdapter } from '../server/v2/nli/pretrainedNliAdapter.js';
import { TransformerEmbeddingModel } from '../server/v2/retrieval/transformerEmbeddingModel.js';
import { SciFactOpenCorpusSource, SciFactDocumentInput } from '../server/v2/retrieval/scifactCorpusSource.js';
import { disposeMlWorker } from '../server/v2/ml/mlWorkerClient.js';
import { ALL_MODEL_MANIFESTS, getV2ModelDir, verifyModelHashes } from '../server/v2/ml/modelManifest.js';
import { buildRetrievedEvidenceWindows, selectEvidenceWindowResults } from './v2ScifactTopKWindowHelpers.js';
import type { NliClassification } from '../server/v2/types.js';

type Gold = 'SUPPORT' | 'CONTRADICT' | 'NOT_ENOUGH_INFO';
interface Claim { id: number; claim: string; evidence: Record<string, Array<{ label: 'SUPPORT' | 'CONTRADICT'; sentences: number[] }>>; }
const CLAIMS_SHA = '86f0435d08fdb65d1aa41d1472684f57e6e71930626497bdf4d7a9ec1a632217';
const CORPUS_SHA = 'b8d6c89624cb2ed74dee8938effc4f5d8bd2086887880af8110d64be4ceade62';
const LABELS: Gold[] = ['SUPPORT', 'CONTRADICT', 'NOT_ENOUGH_INFO'];
const WINDOW_CHARS = 300;
const WINDOW_OVERLAP_CHARS = 80;

function arg(name: string): string | undefined { return process.argv.find(x => x.startsWith(`--${name}=`))?.slice(name.length + 3); }
function sha(value: Buffer | string): string { return crypto.createHash('sha256').update(value).digest('hex'); }
function shaFile(file: string): string { return sha(fs.readFileSync(file)); }
function shaJson(value: unknown): string { return sha(JSON.stringify(value)); }
function readJsonl<T>(file: string): T[] { return fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).map(x => JSON.parse(x) as T); }
function modelSeal() { return ALL_MODEL_MANIFESTS.map(m => ({ kind: m.kind, id: m.id, base_model: m.baseModel, quantization: m.quantization, version_seal: m.versionSeal, files: m.files.map(f => ({ path: f.path, bytes: f.bytes, sha256: f.sha256, git_blob_sha1: f.gitBlobSha1 ?? null })) })); }
function goldLabel(claim: Claim): Gold {
  const labels = Object.values(claim.evidence || {}).flat().map(x => x.label);
  if (!labels.length) return 'NOT_ENOUGH_INFO';
  if (labels.some(x => x !== labels[0])) throw new Error(`Mixed SciFact labels for claim ${claim.id}`);
  return labels[0] === 'SUPPORT' ? 'SUPPORT' : 'CONTRADICT';
}
function direction(result: Awaited<ReturnType<typeof verifyClaimV2>>): Gold {
  let supports = 0, refutes = 0;
  for (const e of result.provenance.evidence) {
    const vote = e.nli_label === 'SUPPORTS' ? 1 : e.nli_label === 'REFUTES' ? -1 : 0;
    const weight = e.nli_confidence * e.rerank_score * (e.is_duplicate_cluster ? 0.35 : 1);
    if (vote > 0) supports += weight; else if (vote < 0) refutes += weight;
  }
  if (supports <= 0 && refutes <= 0 || supports === refutes) return 'NOT_ENOUGH_INFO';
  return supports > refutes ? 'SUPPORT' : 'CONTRADICT';
}
function metrics(predicted: Gold[], gold: Gold[]) {
  const perClass = LABELS.map(label => {
    const tp = gold.reduce((n, g, i) => n + Number(g === label && predicted[i] === label), 0);
    const fp = gold.reduce((n, g, i) => n + Number(g !== label && predicted[i] === label), 0);
    const fn = gold.reduce((n, g, i) => n + Number(g === label && predicted[i] !== label), 0);
    const precision = tp + fp ? tp / (tp + fp) : 0;
    const recall = tp + fn ? tp / (tp + fn) : 0;
    return { label, support: tp + fn, precision, recall, f1: precision + recall ? 2 * precision * recall / (precision + recall) : 0 };
  });
  const accuracy = gold.length ? predicted.reduce((n, p, i) => n + Number(p === gold[i]), 0) / gold.length : 0;
  return { accuracy, macro_f1: perClass.reduce((n, x) => n + x.f1, 0) / LABELS.length, per_class: perClass, predicted_counts: Object.fromEntries(LABELS.map(label => [label, predicted.filter(x => x === label).length])), confidence_calibration: { note: 'Not measured: the benchmark directional mapping emits labels without calibrated claim-level confidence.', ece_10: null } };
}
function mean(values: number[]) { return values.length ? values.reduce((a, b) => a + b, 0) / values.length : null; }
function deltaCi(base: Gold[], candidate: Gold[], gold: Gold[], resamples = 10000) {
  const diffs: number[] = [];
  let state = 20261129;
  const rand = () => { state = (1664525 * state + 1013904223) >>> 0; return state / 0x100000000; };
  for (let r = 0; r < resamples; r++) {
    let correctBase = 0, correctCandidate = 0;
    for (let i = 0; i < gold.length; i++) { const j = Math.floor(rand() * gold.length); correctBase += Number(base[j] === gold[j]); correctCandidate += Number(candidate[j] === gold[j]); }
    diffs.push((correctCandidate - correctBase) / gold.length);
  }
  diffs.sort((a, b) => a - b);
  return { mean_accuracy_delta: mean(candidate.map((x, i) => Number(x === gold[i]) - Number(base[i] === gold[i]))), ci95: [diffs[Math.floor(resamples * 0.025)], diffs[Math.floor(resamples * 0.975)]], resamples, unit: 'paired claim row' };
}

async function main() {
  const dataDir = path.resolve(arg('data-dir') || process.env.TRUTHLENS_SCIFACT_DATA_DIR || '/tmp/truthlens-scifact/scifact');
  const claimsPath = path.join(dataDir, 'claims_dev.jsonl'), corpusPath = path.join(dataDir, 'corpus.jsonl');
  if (!fs.existsSync(claimsPath) || !fs.existsSync(corpusPath)) throw new Error(`SciFact data missing under ${dataDir}`);
  const claimsSha = shaFile(claimsPath), corpusSha = shaFile(corpusPath);
  if (claimsSha !== CLAIMS_SHA || corpusSha !== CORPUS_SHA) throw new Error('Frozen SciFact dataset hash mismatch.');
  const claims = readJsonl<Claim>(claimsPath).sort((a, b) => a.id - b.id);
  const corpus = readJsonl<SciFactDocumentInput>(corpusPath);
  if (claims.length !== 300 || corpus.length !== 5183) throw new Error('Frozen SciFact counts mismatch.');
  const modelDir = getV2ModelDir();
  for (const manifest of ALL_MODEL_MANIFESTS) { const v = await verifyModelHashes(modelDir, manifest); if (!v.ok) throw new Error(`Model seal failed for ${manifest.id}: ${v.mismatches.join('; ')}`); }
  const limit = Math.max(1, Math.min(Number(arg('max-claims') || 300), 300));
  const embedding = new TransformerEmbeddingModel();
  const baseAdapter = new PretrainedNliAdapter({ embeddingModel: embedding, relatednessFloor: 0.15, researchTrace: false });
  // Reuse one source so the expensive dense corpus index is built once, as in
  // the end-to-end runner. Candidate IDs are cleared between paired runs.
  const source = new SciFactOpenCorpusSource(corpus, { topK: 100, denseEmbeddingModel: embedding, denseTopK: 300, enableDenseRetrieval: true, denseBatchSize: 32 });
  const config = { task: 'retrieved_topk_sentence_window_vs_full_passage', split: 'dev', candidate_pool_k: 100, dense_retrieval_k: 300, final_pipeline_k: 8, per_query_top_k: 15, relatedness_floor: 0.15, max_window_chars: WINDOW_CHARS, long_sentence_overlap_chars: WINDOW_OVERLAP_CHARS, selection: 'one_window_per_evidence_by_directional_margin_then_confidence', gold_used_for_windowing_or_selection: false, decision_thresholds: DEFAULT_DECISION_THRESHOLDS };
  const rows: Array<{ claim_id: number; gold: Gold; baseline: Gold; window: Gold; retrieved_ids: string[]; retrieved_evidence_count: number; window_count: number }> = [];
  try {
    for (const claim of claims.slice(0, limit)) {
      source.resetCandidateIds();
      const baselineResult = await verifyClaimV2(claim.claim, { corpus: source, nliAdapter: baseAdapter, nliConcurrency: 8, retrieval: { embeddingModel: embedding, perQueryTopK: 15, finalTopK: 8 }, thresholds: DEFAULT_DECISION_THRESHOLDS, enableFullTextEnrichment: false, minCandidatesExpectedWarning: 0 });
      const baselineIds = [...source.getCandidateIds()].sort();
      const retrieved = baselineResult.provenance.evidence.map(e => ({ id: e.evidence_id, text: e.exact_passage }));
      const windows = buildRetrievedEvidenceWindows(retrieved.map(item => item.text), WINDOW_CHARS, WINDOW_OVERLAP_CHARS);
      const wrapped: typeof baseAdapter & { classifyBatch: (claimInput: Parameters<typeof baseAdapter.classifyBatch>[0], passages: string[]) => NliClassification[] } = Object.create(baseAdapter);
      wrapped.classify = (claimInput, passage) => {
        const evidenceIndex = retrieved.findIndex(item => item.text === passage);
        if (evidenceIndex < 0) throw new Error('Window adapter received passage outside fixed retrieval result.');
        const group = windows.filter(w => w.evidenceIndex === evidenceIndex);
        const classified = baseAdapter.classifyBatch(claimInput, group.map(w => w.text));
        return selectEvidenceWindowResults(group, classified, 1)[0];
      };
      wrapped.classifyBatch = (claimInput, passages) => {
        const flat = windows;
        const classified = baseAdapter.classifyBatch(claimInput, flat.map(x => x.text));
        const resultByEvidence = selectEvidenceWindowResults(windows, classified, retrieved.length);
        if (passages.length !== retrieved.length) throw new Error('Pipeline evidence count differs from baseline retrieved evidence.');
        return resultByEvidence;
      };
      source.resetCandidateIds();
      const windowResult = await verifyClaimV2(claim.claim, { corpus: source, nliAdapter: wrapped, nliConcurrency: 8, retrieval: { embeddingModel: embedding, perQueryTopK: 15, finalTopK: 8 }, thresholds: DEFAULT_DECISION_THRESHOLDS, enableFullTextEnrichment: false, minCandidatesExpectedWarning: 0 });
      const windowIds = [...source.getCandidateIds()].sort();
      if (JSON.stringify(baselineIds) !== JSON.stringify(windowIds)) throw new Error(`Retrieval changed between paired runs for claim ${claim.id}`);
      const windowEvidenceIds = windowResult.provenance.evidence.map(e => e.evidence_id);
      if (JSON.stringify(retrieved.map(item => item.id)) !== JSON.stringify(windowEvidenceIds)) throw new Error(`Final retrieved evidence changed between paired runs for claim ${claim.id}`);
      const baseline = direction(baselineResult), window = direction(windowResult);
      const gold = goldLabel(claim); // first point at which gold is consulted
      rows.push({ claim_id: claim.id, gold, baseline, window, retrieved_ids: baselineIds, retrieved_evidence_count: retrieved.length, window_count: windows.length });
      console.log(`processed ${rows.length}/${limit}`);
    }
    const gold = rows.map(row => row.gold);
    const baseline = rows.map(row => row.baseline), window = rows.map(row => row.window);
    const seal = modelSeal();
    const report = {
      protocol_version: 'truthlens-v2-scifact-retrieved-topk-window-v1', generated_at: new Date().toISOString(), benchmark: false, analysis_only: true, production_eligible: false,
      task: 'Paired end-to-end analysis; same retrieved documents, normal full passages versus retrieved sentence windows. Not a production release gate.',
      run_provenance: { source_commit_sha: process.env.TRUTHLENS_EVALUATED_COMMIT_SHA || process.env.GITHUB_SHA || null, source_ref: process.env.GITHUB_REF || null, event_name: process.env.GITHUB_EVENT_NAME || 'local', workflow_run_id: process.env.GITHUB_RUN_ID || null, config_sha256: shaJson(config), model_manifest_sha256: shaJson(seal) },
      config, dataset: { name: 'SciFact', split: 'dev', claims_evaluated: rows.length, corpus_documents: corpus.length, claims_sha256: claimsSha, corpus_sha256: corpusSha },
      models: { nli: baseAdapter.modelName, version: baseAdapter.modelVersion, sealed_manifest: seal },
      retrieval: { identical_candidate_ids_in_paired_runs: true, gold_used_for_retrieval_or_window_selection: false, evidence_windows_classified: rows.reduce((n, row) => n + row.window_count, 0) },
      results: { baseline_full_passage: metrics(baseline, gold), retrieved_sentence_window: metrics(window, gold), paired_accuracy_delta_bootstrap: deltaCi(baseline, window, gold), no_abstention_in_benchmark_directional_mapping: true },
      rows
    };
    const output = path.resolve(arg('output') || 'artifacts/v2-scifact-e2e/scifact-retrieved-topk-window.json');
    fs.mkdirSync(path.dirname(output), { recursive: true }); fs.writeFileSync(output, JSON.stringify(report, null, 2) + '\n');
    console.log(JSON.stringify({ output, claims: rows.length, baseline: report.results.baseline_full_passage, window: report.results.retrieved_sentence_window, paired_delta: report.results.paired_accuracy_delta_bootstrap }, null, 2));
  } finally { await disposeMlWorker(); }
}
main().catch(error => { console.error(error instanceof Error ? error.stack || error.message : error); process.exitCode = 1; });
