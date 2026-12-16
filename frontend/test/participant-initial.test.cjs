const assert = require('node:assert/strict');
const { test } = require('node:test');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

test('getParticipantInitial returns ? for blank names and A for a padded name', async () => {
  const moduleUrl = pathToFileURL(
    path.join(__dirname, '..', 'src', 'lib', 'participantInitial.ts'),
  ).href;

  let getParticipantInitial;
  try {
    ({ getParticipantInitial } = await import(moduleUrl));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    assert.fail(`getParticipantInitial is not available: ${message}`);
  }

  assert.equal(typeof getParticipantInitial, 'function');
  assert.doesNotThrow(() => getParticipantInitial(''));
  assert.doesNotThrow(() => getParticipantInitial('   '));
  assert.equal(getParticipantInitial(''), '?');
  assert.equal(getParticipantInitial('   '), '?');
  assert.equal(getParticipantInitial('  alice'), 'A');
});
