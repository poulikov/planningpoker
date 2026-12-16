const assert = require('node:assert/strict');
const { test } = require('node:test');
const {
  startTestServer,
  createSession,
  connectSocket,
  joinSession,
  waitForEvent,
  closeSocket,
} = require('./helpers/server.cjs');

test('two participants join, the author creates a task, and starts voting', async (t) => {
  const server = await startTestServer();
  const sockets = [];
  t.after(async () => {
    await Promise.all(sockets.map((socket) => closeSocket(socket)));
    await server.stop();
  });

  const authorId = `author-${Date.now()}`;
  const guestId = `guest-${Date.now()}`;
  const session = await createSession(server.baseUrl, {
    name: 'Voting baseline',
    authorId,
  });
  assert.equal(session.authorId, authorId);
  assert.equal(session.votingTimeout, 120);

  const author = await connectSocket(server.baseUrl);
  const guest = await connectSocket(server.baseUrl);
  sockets.push(author, guest);

  const authorConfirmed = waitForEvent(author, 'join_confirmed');
  const authorParticipants = waitForEvent(author, 'participants_updated');
  joinSession(author, {
    sessionId: session.id,
    participantName: 'Author',
    participantId: authorId,
    authorId,
  });

  const authorJoin = await authorConfirmed;
  assert.equal(typeof authorJoin.participantId, 'string');
  assert.ok(authorJoin.participantId.length > 0);

  const afterAuthorJoin = await authorParticipants;
  assert.equal(afterAuthorJoin.length, 1);
  assert.equal(afterAuthorJoin[0].name, 'Author');
  assert.equal(afterAuthorJoin[0].sessionId, session.id);

  const guestConfirmed = waitForEvent(guest, 'join_confirmed');
  const guestParticipants = waitForEvent(guest, 'participants_updated');
  const authorSeesGuest = waitForEvent(author, 'participants_updated');
  joinSession(guest, {
    sessionId: session.id,
    participantName: 'Guest',
    participantId: guestId,
  });

  const guestJoin = await guestConfirmed;
  assert.equal(typeof guestJoin.participantId, 'string');
  assert.notEqual(guestJoin.participantId, authorJoin.participantId);

  const guestList = await guestParticipants;
  const authorList = await authorSeesGuest;
  for (const list of [guestList, authorList]) {
    assert.deepEqual(
      list.map((participant) => participant.name),
      ['Author', 'Guest'],
    );
    assert.deepEqual(
      list.map((participant) => participant.sessionId),
      [session.id, session.id],
    );
  }

  const authorTask = waitForEvent(author, 'task_added');
  const guestTask = waitForEvent(guest, 'task_added');
  author.emit('create_task', {
    sessionId: session.id,
    title: 'Estimate the API',
    description: 'Baseline task',
  });

  const task = await authorTask;
  const guestSawTask = await guestTask;
  assert.equal(task.title, 'Estimate the API');
  assert.equal(task.description, 'Baseline task');
  assert.equal(task.sessionId, session.id);
  assert.equal(task.status, 'pending');
  assert.equal(guestSawTask.id, task.id);

  const authorVoting = waitForEvent(author, 'voting_started');
  const guestVoting = waitForEvent(guest, 'voting_started');
  author.emit('start_voting', { sessionId: session.id, taskId: task.id });

  const started = await authorVoting;
  const guestStarted = await guestVoting;
  assert.equal(started.taskId, task.id);
  assert.equal(started.timeout, session.votingTimeout);
  assert.equal(started.participantsCount, 2);
  assert.equal(guestStarted.taskId, task.id);
  assert.equal(guestStarted.participantsCount, 2);
});
