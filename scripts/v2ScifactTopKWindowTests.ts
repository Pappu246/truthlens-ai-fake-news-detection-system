import assert from 'node:assert/strict';
import { buildRetrievedEvidenceWindows, selectEvidenceWindowResults } from './v2ScifactTopKWindowHelpers.js';
import type { NliClassification } from '../server/v2/types.js';

const windows = buildRetrievedEvidenceWindows(['Alpha fact. Beta fact. Gamma fact.', ''], 18, 3);
assert.deepEqual(windows.map(x => x.evidenceIndex), [0, 0, 0]);
assert(windows.every(x => x.text.length <= 18));
assert.equal(windows.map(x => x.text).join(' ').replaceAll(' ', ''), 'Alphafact.Betafact.Gammafact.');
assert.deepEqual(buildRetrievedEvidenceWindows([''], 20, 3), []);
const long = 'x'.repeat(51);
const longWindows = buildRetrievedEvidenceWindows([long], 20, 5);
assert.deepEqual(longWindows.map(x => x.text.length), [20, 20, 20, 6]);
assert(longWindows[0].text.endsWith(longWindows[1].text.slice(0, 5)));

const nli = (label: NliClassification['label'], supports: number, refutes: number, neutral: number, confidence: number): NliClassification => ({
  label, scores: { supports, refutes, neutral, unclear: 0 }, confidence, modelName: 'fixture', modelVersion: '1', basis: 'fixture'
});
const choices = selectEvidenceWindowResults(
  [{ evidenceIndex: 0, windowIndex: 0, text: 'a' }, { evidenceIndex: 0, windowIndex: 1, text: 'b' }, { evidenceIndex: 1, windowIndex: 0, text: 'c' }],
  [nli('NEUTRAL' as NliClassification['label'], 0.45, 0.05, 0.5, 0.7), nli('SUPPORTS', 0.8, 0.05, 0.15, 0.8), nli('REFUTES', 0.05, 0.7, 0.25, 0.6)], 2
);
assert.deepEqual(choices.map(x => x.label), ['SUPPORTS', 'REFUTES']);
assert.throws(() => selectEvidenceWindowResults([], [], 1), /No classified window/);
console.log('Retrieved top-K window helper tests: PASS');
