import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseMeasurement } from './src/measurement.js';

if (process.argv[2] === 'test') {
  for (const [input, expected] of [['12 mm', 12], [' -3.25 MM ', -3.25], ['+0.125mm', 0.125], ['0 mm', 0]]) {
    assert.equal(parseMeasurement(input), expected);
  }
  for (const input of [null, 12, '', 'mm', '12', '12 cm', '12 mm extra', '1e3 mm', '98765 mm', '0.1234 mm']) {
    assert.ok(Number.isNaN(parseMeasurement(input)), 'malformed readings must report a missing value');
  }
} else if (process.argv[2] === 'lint') {
  const source = readFileSync(new URL('./src/measurement.js', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /^\s*return\s+NaN;\s*$/m, 'use Number.NaN for a missing measurement');
} else {
  throw Error('Expected test or lint');
}
