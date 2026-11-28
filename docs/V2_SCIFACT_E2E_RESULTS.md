# TruthLens V2 — SciFact and NLI Research Results

**Status: research-only. Not production-ready.** All measurements below are component or benchmark diagnostics, not universal fake-news accuracy. Production model weights, thresholds, retrieval, source rules, verdict policy and deployment settings remain unchanged.

## Latest exact-head SciFact end-to-end run

- Workflow: **V2 SciFact End-to-End Benchmark #601**
- Run ID: `46141371950`
- Result: **success**
- Evaluated source commit: `eb12e3fdb9ed35ea9a29dc2b923cbef67c2b487d`
- Artifact ID: `15269307997` (`truthlens-v2-scifact-end-to-end`)
- Dataset: SciFact dev, 300 claims, 5,183 corpus documents
- Claims SHA-256: `86f0435d08fdb65d1aa41d1472684f57e6e71930626497bdf4d7a9ec1a632217`
- Corpus SHA-256: `b8d6c89624cb2ed74dee8938effc4f5d8bd2086887880af8110d64be4ceade62`
- Candidate pool K=100, dense retrieval K=300, final pipeline K=8
- NLI: `Xenova/nli-deberta-v3-xsmall`, q8@3fac2500
- Embedding: `Xenova/all-MiniLM-L6-v2`, q8@afdb6f1a

### Open-retrieval results

| Metric | Result |
|---|---:|
| Open candidate recall | 187/188 = **99.47%** |
| Gold evidence claim-hit at top 5 | 162/188 = **86.17%** |
| Gold evidence claim-hit at final top 8 | 167/188 = **88.83%** |
| Directional accuracy | **37.33%** |
| Three-class directional macro-F1 | **35.65%** |

Among 180 gold evidence pairs present in final top 8, mean rank was 1.74 (median 1). Retrieval recall is not perfect, but these results do not support treating retrieval ranking as the sole cause of the directional errors.

Per-class recall:
- SUPPORT: **13.71%** (17/124)
- CONTRADICT: **75.00%** (48/64)
- NOT_ENOUGH_INFO: **41.96%** (47/112)

Predictions were skewed: 17 SUPPORT, 172 CONTRADICT, 111 NOT_ENOUGH_INFO.

### Production-policy view (separate from benchmark evaluator)

- Mapped accuracy: **34.67%**
- Mapped three-class macro-F1: **28.03%**
- Abstention: **70.00%**
- Non-abstain coverage: **30.00%**
- Non-abstain accuracy: **31.11%**
- Conflicted rate: **4.00%**

Classic SciFact uses cited-paper evidence; TruthLens production policy requires two independent directional sources. This policy mismatch is why the research benchmark's single-source-compatible directional evaluator and production-policy mapping are reported separately.

### Calibration

- Raw ECE-10: **39.77%**
- Raw Brier score: **0.4147**
- Deterministic even/odd split: 150 calibration / 150 holdout claims
- Temperature fitted on calibration half: **4**
- Holdout ECE-10: **38.90% raw**, **23.71% after research-only temperature scaling**

This calibration diagnostic does not change runtime confidence semantics.

## NLI contradiction error audit

Artifact: `scifact-nli-error-audit.json` in run #601. Bootstrap unit is the claim, with all evidence traces retained inside each sampled claim; 10,000 resamples, seed 20261128.

- Gold SUPPORT predicted CONTRADICT: **59/124 = 47.58%** (95% claim-bootstrap CI: 38.71–56.45%).
- Gold NOT_ENOUGH_INFO predicted CONTRADICT: **65/112 = 58.04%** (95% CI: 49.11–66.96%).
- False-versus-correct CONTRADICT raw contradiction-probability delta: **−2.73 pp** (95% CI: −7.78 to +2.42 pp).
- False-versus-correct relatedness-cosine delta: **−3.32 pp** (95% CI: −8.00 to +1.44 pp).

Both paired intervals include zero. Similar cosine distributions do not prove semantic relevance or entailment. The audit does not attribute causality to NLI alone: retrieval, NLI, aggregation and benchmark annotation can all contribute. **Do not tune the cosine floor or NLI confidence threshold from these findings.**

## Context / passage-granularity diagnostics

These use gold-annotated SciFact rationale sentences and are **oracle component diagnostics**, not open-retrieval results.

- On 338 rationale/document pairs, rationale-sentence input accuracy was **40.24%**, versus **20.12%** for the full abstract, using the same model, claim, document and relatedness floor.
- The separate matched-context experiment had 338 rationale pairs and 316 same-abstract, same-character-length context-only controls. The paired claim-cluster bootstrap compared rationale-only with rationale-centred context:
  - Context-minus-rationale accuracy: **−9.17 pp** (95% CI: −14.77 to −3.89 pp).
  - Context-minus-rationale two-class macro-F1 (SUPPORTS/REFUTES only): **−10.67 pp** (95% CI: −17.11 to −4.62 pp).
- Context-only controls have no gold label; no accuracy or F1 is computed for them.

The passage-granularity report uses a three-class macro-F1 definition, while the matched-context bootstrap uses two-class macro-F1. Those macro-F1 values must not be compared directly.

Interpretation: context dilution is a plausible research hypothesis. Gold rationale input is not available in normal open retrieval, so it cannot be treated as a production fix. A future experiment should test sentence/window extraction from actually retrieved documents, with a frozen retrieval set and no gold-rationale leakage.

## Task-fit NLI candidate comparison

Workflow: **V2 Model Quality External Evaluation #713**, run ID `46141371941`, success on the same exact head. Both models were compared on the same 469 frozen SciFact evidence pairs and the same relatedness gate.

| Metric | Current DeBERTa-v3-xsmall | DeBERTa-v3-base MNLI-FEVER-ANLI candidate |
|---|---:|---:|
| Accuracy | 52.67% | 46.70% |
| Macro-F1 | 53.86% | 47.07% |
| ECE (lower is better) | 30.39% | 25.80% |
| Coverage | 97.65% | 94.88% |
| NEUTRAL recall | 85.50% | 25.95% |

Candidate-minus-baseline claim-cluster bootstrap deltas (10,000 resamples):
- Accuracy: **−5.97 pp** (95% CI: −13.13 to +1.20 pp).
- Macro-F1: **−6.78 pp** (95% CI: −12.95 to −0.86 pp).
- ECE: **−4.59 pp** (95% CI: −11.63 to +2.01 pp).

Calibration's point estimate improved, but accuracy and macro-F1 worsened; the macro-F1 interval is entirely below zero. **Do not promote this candidate.** Its files are content-sealed but it remains comparison-only; provisioning success is not runtime eligibility.

## Publisher-held-out article candidate (separate task)

Workflow #61 completed a publisher-disjoint split inside PolyglotFakeFacts v2.0:
- Test: 2,494 articles across 80 held-out publisher domains.
- Accuracy: 94.51%; balanced accuracy: 94.51%; macro-F1: 94.50%; ROC-AUC: 96.55%.
- Frozen-policy coverage: 99.12%; operational balanced accuracy: 93.94%.
- Python/Node inference parity: 30/30 fixtures passed; canonical production artifact unchanged.

This is **not independent external validation**: train/validation/test are within the same corpus. The artifact explicitly records `independent_external_validation: false`, `release_gate_passed: false`, and `production_eligible: false`. The figures must not be described as real-world or production accuracy.

## Related article-classifier external-validity warning

The ISOT candidate's high within-dataset results must not be generalised:
- ISOT source audit found strict Reuters datelines in **86.93% of REAL rows and 0% of FAKE rows**.
- The LIAR extreme-label subset contained 790 eligible examples after excluding 477 intermediate-label examples.
- Canonical ISOT candidate LIAR diagnostic: accuracy **42.66%**, balanced accuracy **49.86%**, ROC-AUC **49.61%**, macro-F1 **30.45%**.
- Runtime-compatible candidate LIAR diagnostic: accuracy **43.16%**, balanced accuracy **49.86%**, ROC-AUC **49.61%**, macro-F1 **30.88%**.

These are restricted out-of-domain diagnostics, not complete LIAR benchmark scores. Both candidates remain candidate-only and production-ineligible. Do not report ISOT's ~99% in-domain scores as general fake-news accuracy.

## Validation and governance state

On exact head `eb12e3fdb9ed35ea9a29dc2b923cbef67c2b487d`:
- CI #1159: **PASS**
- Model Quality #713: **PASS** (local comparison completed; hosted evaluation job skipped because no external token)
- SciFact E2E #601: **PASS**
- Task-fit candidate provisioning #11: **PASS**
- Publisher-held-out candidate #61: **PASS** as a research artifact only
- Zenodo v1.1 archive audit #56: **PASS** as a schema audit only; its `release_gate_passed` remains **false**
- Phase 2 post-benchmark exit-gate run #620: syntax validation passed; gate job was **skipped** because its branch guard only accepts `research/phase2-current-head-evidence-20261024`, not this NLI research branch.

PR #164 remains **open and draft**. No merge or deployment was performed. No production model, weights, thresholds, verdict policy, retrieval, source policy, or deployment configuration was changed.

## Next research actions

1. Build a sentence/window NLI diagnostic using only sentences extracted from the actually retrieved top-K documents; do not use gold rationale indices at inference or selection time.
2. Keep retrieval fixed and compare full-abstract versus sentence-window evidence on the same claims, reporting class-wise recall, macro-F1, calibration, coverage, and claim-cluster bootstrap intervals.
3. Inspect false CONTRADICT cases with human-readable evidence in a separately controlled review; the aggregate trace audit intentionally emits no article text.
4. Obtain independent, source-labelled, task-matched full-article validation and verify overlap before any candidate release gate.
5. Keep all candidate artifacts sealed and comparison-only until independent validation, calibration, safety and runtime gates pass.
