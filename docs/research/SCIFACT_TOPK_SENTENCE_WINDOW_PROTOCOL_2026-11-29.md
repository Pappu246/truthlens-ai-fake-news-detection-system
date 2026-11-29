# SciFact Top-K Sentence/Window NLI Diagnostic Protocol — 2026-11-29

## Status

Protocol only. This document records the completed trace-enabled SciFact run and defines the next research-only experiment. The sentence/window experiment has **not** been run yet. No score below should be interpreted as its result.

## Frozen benchmark evidence

Source: GitHub Actions SciFact E2E run `46171688316`, artifact `15278229725`, workflow branch `research/nli-evidence-trace-2026-11-01`, evaluated PR head `5fbcebab743e6070d4c929a806ffb4a32a0d8caf`.

- Frozen SciFact dev: 300 claims, 5,183 corpus documents.
- Claims SHA-256: `86f0435d08fdb65d1aa41d1472684f57e6e71930626497bdf4d7a9ec1a632217`.
- Corpus SHA-256: `b8d6c89624cb2ed74dee8938effc4f5d8bd2086887880af8110d64be4ceade62`.
- NLI: `Xenova/nli-deberta-v3-xsmall`, seal `q8@3fac2500`.
- Embedding: `Xenova/all-MiniLM-L6-v2`, seal `q8@afdb6f1a`.
- Config: candidate pool 100, dense retrieval 300, final pipeline K=8, relatedness floor 0.15, full-text enrichment disabled.
- Top-level benchmark provenance records the evaluated source commit as the PR head above. The workflow ran on `refs/pull/164/merge`; diagnostic sidecars must be checked individually for provenance before attributing their outputs to the head.

### End-to-end results

| Metric | Result |
|---|---:|
| Open candidate recall | 187/188 = 99.47% |
| Gold evidence Recall@5 | 164/188 = 87.23% |
| Directional accuracy | 36.67% |
| Directional macro-F1 | 35.42% |
| Production-policy mapped accuracy | 32.33% |
| Abstention rate | 68.67% |
| Non-abstain coverage | 31.33% |
| Non-abstain accuracy | 26.60% |

The directional confusion matrix shows a serious false-refutation pattern: SUPPORT was predicted correctly for 19/124 claims and as CONTRADICT for 58/124; NEI was predicted as CONTRADICT for 66/112. Claim-cluster bootstrap intervals for those false-CONTRADICT rates were 37.90–55.65% (SUPPORT) and 50.00–67.86% (NEI).

The NLI error audit did not establish a reliable separation between false and correct refutations using either raw contradiction probability or relatedness cosine: both 95% claim-cluster intervals for the false-minus-true differences include zero. This is not a basis for changing a threshold.

### Trace integrity and context diagnostics

- The main artifact contains 2,400 per-evidence trace entries: exactly 8 retrieved/reranked evidence items per each of 300 claims.
- All 2,400 are SciFact `SUMMARY` passages.
- 130/2,400 entries were stopped by the relatedness gate; 2,270 reached the cross-encoder.
- For evaluated NLI entries, the largest recorded post-truncation token count was 331/384; none reached the 384-token boundary. This does not prove that the 800-character passage cap is optimal; it only shows the model token limit was not reached in this run.
- Gold-rationale passage granularity: rationale-sentence accuracy 39.94% versus full-abstract accuracy 21.60% across 338 oracle rationale/document pairs. This is not an open-retrieval score.
- Gold-rationale matched-context: rationale-only accuracy 39.94%; rationale-preserving context-window accuracy 31.36%; paired context-minus-rationale delta −8.58 pp, 95% claim-cluster bootstrap interval −14.12 to −3.24 pp. This remains an oracle component diagnostic.

## Next experiment: sentence/window NLI on actual retrieved top-K evidence

### Question

Does classifying short sentence windows from the **same evidence documents already retrieved and reranked by the frozen pipeline** improve directional discrimination, without using gold rationale locations or adding documents?

### Design

1. Reuse only the 2,400 evidence records already present in the trace-enabled end-to-end artifact (the final K=8 records per claim). Do not search the corpus again and do not inject any gold evidence document.
2. Resolve each `evidence_id` to its document in the exact frozen SciFact corpus. Fail closed if any ID is missing or duplicated unexpectedly.
3. Reconstruct the exact pipeline passage with the same evidence sanitizer and 800-character cap. Split only that retrieved passage into source-order sentence windows: individual sentences and adjacent two-sentence windows. Never consult `evidence`, rationale sentence indices, gold evidence IDs, or gold labels while constructing/selecting windows.
4. Run the same sealed NLI adapter, model hashes, relatedness floor, and hypothesis handling on each window. Preserve a per-window trace and record empty/too-short passages, gated windows, and all denominators.
5. Use a predeclared document-level selector: among directional window predictions (`SUPPORTS` or `REFUTES`), retain the window with the largest directional confidence; deterministic ties use earliest source position, then single-sentence before two-sentence. If no window yields a directional label, retain `NEUTRAL`/ `UNCLEAR` as the non-directional document result. Do not use gold labels to select windows.
6. Compare each document-level result against the existing full-passage result for the *same claim/document*. Keep the original document rerank score and duplicate penalty unchanged. For the claim-level benchmark view, apply the already documented single-source SciFact evaluator to the same fixed K=8 documents; do not alter production verdict aggregation.
7. Report paired deltas for accuracy, macro-F1, per-class recall, false SUPPORT→CONTRADICT and NEI→CONTRADICT rates, directional prediction counts, coverage, and calibration. Use claim-cluster bootstrap resampling (all evidence documents/windows for a sampled claim remain together; 10,000 resamples; seed recorded).
8. Include ablations for sentence-only versus two-sentence windows, but treat them as exploratory and keep one primary predeclared comparison. No threshold fitting on SciFact dev.

### Validity safeguards

- The primary comparison is on actual retrieved top-K documents, not gold-rationale passages.
- Gold annotations are joined only after all predictions are generated, for metric calculation.
- Retrieval candidates, reranking, source metadata, NLI weights, thresholds, verdict policy, and production code remain unchanged.
- This experiment is diagnostic only. No candidate promotion, threshold change, or production release decision can be made from SciFact dev alone.
- Validate the artifact's source commit, frozen data hashes, sealed model manifest, fixed document IDs, and complete claim-level denominators before interpreting any metric.

## Current decision

Retrieval recall is strong enough to justify isolating the NLI passage-granularity question. Directional performance is not acceptable as a production-quality result. Do not promote a model or tune confidence/relatedness thresholds from these findings. The next implementation should be a standalone analysis runner plus deterministic helper tests, wired as a separate artifact step; it must not change the live V2 pipeline or its aggregation behavior.

## Provenance correction identified after artifact inspection

The top-level E2E report, NLI error audit, matched-context report, and matched-context bootstrap all identify evaluated PR head `5fbcebab743e6070d4c929a806ffb4a32a0d8caf`. The historical passage-granularity sidecar instead recorded merge SHA `1266ce8e2485f13ee9b6e2d355647e5779711a2d`, because its runner read `GITHUB_SHA` rather than the explicit evaluated-head variable. The old sidecar is therefore not exact-head-bound and must not be described as exact-head evidence.

Corrected on the research branch:
- `scripts/v2ScifactPassageGranularity.ts` now prefers `TRUTHLENS_EVALUATED_COMMIT_SHA` and falls back to `GITHUB_SHA`.
- The SciFact workflow now fails unless the passage-granularity artifact's source commit and frozen dataset hashes match the main benchmark artifact.

These corrections are committed after the historical run. A fresh exact-head SciFact workflow run is required to validate the fix; the old run remains historically provenance-mismatched for this one sidecar.

