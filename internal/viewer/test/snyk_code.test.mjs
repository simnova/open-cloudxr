import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compare, findings } from '../../../scripts/snyk-code.mjs';

const sarif = {
  runs: [
    {
      results: [
        {
          ruleId: 'javascript/XSS',
          level: 'error',
          message: { text: 'unsafe' },
          locations: [
            { physicalLocation: { artifactLocation: { uri: 'a%20b.mjs' }, region: { startLine: 2 } } },
          ],
        },
      ],
    },
  ],
};
const found = findings(sarif, () => ['first', '  res.end(x);']);
const exception = { rule: 'javascript/XSS', path: 'a b.mjs', code: 'res.end(x);', reason: 'reviewed' };

test('reads the flagged line out of the Snyk report', () => {
  assert.deepEqual(found, [
    {
      rule: 'javascript/XSS',
      path: 'a b.mjs',
      line: 2,
      code: 'res.end(x);',
      level: 'high',
      message: 'unsafe',
    },
  ]);
});

test('an exception covers only its own rule, file and line of code', () => {
  assert.deepEqual(compare(found, [exception]), { open: [], stale: [] });
  for (const change of [{ rule: 'javascript/PT' }, { path: 'c.mjs' }, { code: 'res.end(y);' }]) {
    const other = { ...exception, ...change };
    assert.deepEqual(compare(found, [other]), { open: found, stale: [other] });
  }
});

test('an exception without a reason is refused', () => {
  assert.throws(() => compare(found, [{ ...exception, reason: ' ' }]), /needs rule, path, code and reason/);
});
