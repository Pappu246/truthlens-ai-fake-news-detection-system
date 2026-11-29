import type { NliClassification } from '../server/v2/types.js';

export interface EvidenceWindow {
  evidenceIndex: number;
  windowIndex: number;
  text: string;
}

/** Split only text already supplied by retrieval. No labels or gold rationale enter this function. */
export function buildRetrievedEvidenceWindows(passages: string[], maxChars = 300, overlapChars = 80): EvidenceWindow[] {
  if (!Number.isInteger(maxChars) || maxChars < 1) throw new Error('maxChars must be a positive integer.');
  if (!Number.isInteger(overlapChars) || overlapChars < 0 || overlapChars >= maxChars) throw new Error('overlapChars must be a non-negative integer smaller than maxChars.');
  const result: EvidenceWindow[] = [];
  for (const [evidenceIndex, passage] of passages.entries()) {
    const sentences = String(passage || '').match(/[^.!?]+(?:[.!?]+["')\]]*)?|[.!?]+/g) || [];
    let current: string[] = [];
    let windowIndex = 0;
    const flush = () => {
      const text = current.join(' ').trim();
      if (text) result.push({ evidenceIndex, windowIndex: windowIndex++, text });
      current = [];
    };
    for (const raw of sentences) {
      const sentence = raw.trim();
      if (!sentence) continue;
      if (sentence.length > maxChars) {
        flush();
        for (let start = 0; start < sentence.length; start += maxChars - overlapChars) {
          const text = sentence.slice(start, Math.min(start + maxChars, sentence.length)).trim();
          if (text) result.push({ evidenceIndex, windowIndex: windowIndex++, text });
        }
        continue;
      }
      if (current.length && current.join(' ').length + 1 + sentence.length > maxChars) flush();
      current.push(sentence);
    }
    flush();
  }
  return result;
}

/** Pick one actual model output per retrieved evidence passage; never pool window scores. */
export function selectEvidenceWindowResults(
  windows: EvidenceWindow[],
  results: NliClassification[],
  evidenceCount: number
): NliClassification[] {
  if (windows.length !== results.length) throw new Error('Window/result count mismatch.');
  const best = new Map<number, { result: NliClassification; margin: number; index: number }>();
  for (let i = 0; i < windows.length; i++) {
    const { evidenceIndex } = windows[i];
    if (!Number.isInteger(evidenceIndex) || evidenceIndex < 0 || evidenceIndex >= evidenceCount) throw new Error('Invalid evidence index.');
    const result = results[i];
    const margin = Math.max(result.scores.supports, result.scores.refutes) - Math.max(result.scores.neutral, result.scores.unclear);
    const current = best.get(evidenceIndex);
    if (!current || margin > current.margin || (margin === current.margin && result.confidence > current.result.confidence)) {
      best.set(evidenceIndex, { result, margin, index: i });
    }
  }
  return Array.from({ length: evidenceCount }, (_, evidenceIndex) => {
    const chosen = best.get(evidenceIndex);
    if (!chosen) throw new Error(`No classified window for retrieved evidence ${evidenceIndex}.`);
    return chosen.result;
  });
}
