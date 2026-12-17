const assert = require('node:assert/strict');
const fs = require('node:fs');
const { test } = require('node:test');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

async function loadVoteAverage() {
  const moduleUrl = pathToFileURL(
    path.join(__dirname, '..', 'src', 'lib', 'voteAverage.ts'),
  ).href;

  try {
    return await import(moduleUrl);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    assert.fail(`vote average helpers are not available: ${message}`);
  }
}

test("['½', '½', '5'] averages to 2.0", async () => {
  const { calculateAverageVote } = await loadVoteAverage();

  assert.equal(typeof calculateAverageVote, 'function');
  assert.equal(calculateAverageVote(['½', '½', '5']), '2.0');
});

test("['½'] averages to 0.5", async () => {
  const { calculateAverageVote } = await loadVoteAverage();

  assert.equal(calculateAverageVote(['½']), '0.5');
});

test('mixed votes exclude non-numeric values and count ½ as 0.5', async () => {
  const { calculateAverageVote, parseNumericVote } = await loadVoteAverage();

  assert.equal(parseNumericVote('½'), 0.5);
  assert.equal(parseNumericVote('?'), null);
  assert.equal(parseNumericVote('☕'), null);
  assert.equal(parseNumericVote('M'), null);
  assert.equal(parseNumericVote('XS'), null);
  assert.equal(parseNumericVote('S'), null);
  assert.equal(parseNumericVote('L'), null);
  assert.equal(parseNumericVote('XL'), null);
  assert.equal(parseNumericVote('XXL'), null);
  assert.equal(calculateAverageVote(['½', '?', '☕', 'M', '3']), '1.8');
});

test('only non-numeric votes have no numeric average', async () => {
  const { calculateAverageVote } = await loadVoteAverage();

  assert.equal(calculateAverageVote(['?', '☕', 'L']), null);
});

test('empty votes have no numeric average', async () => {
  const { calculateAverageVote } = await loadVoteAverage();

  assert.equal(calculateAverageVote([]), null);
});

test('zero stays in the average and ordinary numbers keep one decimal', async () => {
  const { calculateAverageVote } = await loadVoteAverage();

  assert.equal(calculateAverageVote(['0', '½']), '0.3');
  assert.equal(calculateAverageVote(['0', '0']), '0.0');
  assert.equal(calculateAverageVote(['1', '2', '3']), '2.0');
  assert.equal(calculateAverageVote(['5', '5']), '5.0');
});

test('SessionSummary averages story points through calculateAverageVote', () => {
  const source = fs.readFileSync(
    path.join(__dirname, '..', 'src', 'components', 'SessionSummary.tsx'),
    'utf8',
  );

  assert.match(source, /calculateAverageVote/);
  assert.doesNotMatch(source, /parseFloat/);
});
