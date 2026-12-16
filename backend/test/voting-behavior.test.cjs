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

// Short enough for the suite, long enough that an immediate delete is visible
// before the deadline and a reconnect can land inside the window.
const GRACE_MS = 1200;
const EARLY_MS = 500;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function trackEvents(socket, eventName) {
  const events = [];
  socket.on(eventName, (payload) => events.push(payload));
  return events;
}

async function getJson(url) {
  const response = await fetch(url);
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(`GET ${url} failed with ${response.status}: ${JSON.stringify(data)}`);
  }
  return data;
}

async function startGraceServer() {
  return startTestServer({
    env: { DISCONNECT_GRACE_PERIOD_MS: String(GRACE_MS) },
  });
}

async function createTaskAndStartVoting(author, session) {
  const authorTask = waitForEvent(author, 'task_added');
  author.emit('create_task', {
    sessionId: session.id,
    title: 'Estimate reconnect',
    description: 'Disconnect grace',
  });
  const task = await authorTask;

  const authorVoting = waitForEvent(author, 'voting_started');
  author.emit('start_voting', { sessionId: session.id, taskId: task.id });
  await authorVoting;
  return task;
}

async function submitVote(socket, taskId, value) {
  const received = waitForEvent(socket, 'vote_received');
  socket.emit('submit_vote', { taskId, value });
  const payload = await received;
  assert.equal(payload.taskId, taskId);
  assert.ok(payload.votesCount >= 1);
  return payload;
}

test('page refresh within the grace period keeps the participant and their vote', async (t) => {
  const server = await startGraceServer();
  const sockets = [];
  t.after(async () => {
    await Promise.all(sockets.map((socket) => closeSocket(socket)));
    await server.stop();
  });

  const clientId = `refresher-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const session = await createSession(server.baseUrl, {
    name: 'Refresh grace',
    authorId: clientId,
  });

  const first = await connectSocket(server.baseUrl);
  sockets.push(first);
  const confirmed = waitForEvent(first, 'join_confirmed');
  joinSession(first, {
    sessionId: session.id,
    participantName: 'Refresher',
    participantId: clientId,
    authorId: clientId,
  });
  const joined = await confirmed;
  const task = await createTaskAndStartVoting(first, session);
  await submitVote(first, task.id, '8');

  await closeSocket(first);
  const refreshed = await connectSocket(server.baseUrl);
  sockets.push(refreshed);
  const rejoinedPromise = waitForEvent(refreshed, 'join_confirmed');
  joinSession(refreshed, {
    sessionId: session.id,
    participantName: 'Refresher',
    participantId: clientId,
    authorId: clientId,
  });
  const rejoined = await rejoinedPromise;
  assert.equal(rejoined.participantId, joined.participantId);

  // Let an in-flight immediate disconnect finish, then wait out the grace period.
  await sleep(200);
  await assertParticipantAndVote(server.baseUrl, session.id, task.id, joined.participantId, '8');
  await sleep(GRACE_MS + 400);
  await assertParticipantAndVote(server.baseUrl, session.id, task.id, joined.participantId, '8');
});

test('closing one of two sockets with the same clientId keeps the participant and does not emit participant_left', async (t) => {
  const server = await startGraceServer();
  const sockets = [];
  t.after(async () => {
    await Promise.all(sockets.map((socket) => closeSocket(socket)));
    await server.stop();
  });

  const clientId = `tabs-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const session = await createSession(server.baseUrl, {
    name: 'Two tabs',
    authorId: clientId,
  });

  const first = await connectSocket(server.baseUrl);
  const second = await connectSocket(server.baseUrl);
  sockets.push(first, second);

  const firstConfirmed = waitForEvent(first, 'join_confirmed');
  joinSession(first, {
    sessionId: session.id,
    participantName: 'Two Tabs',
    participantId: clientId,
    authorId: clientId,
  });
  const joined = await firstConfirmed;
  const task = await createTaskAndStartVoting(first, session);
  await submitVote(first, task.id, '5');

  const secondConfirmed = waitForEvent(second, 'join_confirmed');
  joinSession(second, {
    sessionId: session.id,
    participantName: 'Two Tabs',
    participantId: clientId,
    authorId: clientId,
  });
  const secondJoin = await secondConfirmed;
  assert.equal(secondJoin.participantId, joined.participantId);

  const leftEvents = trackEvents(second, 'participant_left');
  await closeSocket(first);
  await sleep(GRACE_MS + 400);

  assert.equal(second.connected, true);
  assert.deepEqual(leftEvents, []);
  await assertParticipantAndVote(server.baseUrl, session.id, task.id, joined.participantId, '5');
});

test('a disconnect without reconnect removes the participant and vote after the grace period', async (t) => {
  const server = await startGraceServer();
  const sockets = [];
  t.after(async () => {
    await Promise.all(sockets.map((socket) => closeSocket(socket)));
    await server.stop();
  });

  const authorId = `author-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const guestId = `guest-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const session = await createSession(server.baseUrl, {
    name: 'Leave for good',
    authorId,
  });

  const author = await connectSocket(server.baseUrl);
  const guest = await connectSocket(server.baseUrl);
  sockets.push(author, guest);

  const authorConfirmed = waitForEvent(author, 'join_confirmed');
  joinSession(author, {
    sessionId: session.id,
    participantName: 'Author',
    participantId: authorId,
    authorId,
  });
  await authorConfirmed;

  const guestConfirmed = waitForEvent(guest, 'join_confirmed');
  joinSession(guest, {
    sessionId: session.id,
    participantName: 'Guest',
    participantId: guestId,
  });
  const guestJoin = await guestConfirmed;

  const guestVoting = waitForEvent(guest, 'voting_started');
  const task = await createTaskAndStartVoting(author, session);
  await guestVoting;
  await submitVote(guest, task.id, '13');

  const leftEvents = trackEvents(author, 'participant_left');
  const disconnectedAt = Date.now();
  await closeSocket(guest);

  await sleep(EARLY_MS);
  assert.equal(
    leftEvents.length,
    0,
    'participant_left was emitted before the disconnect grace period elapsed',
  );
  await assertParticipantAndVote(server.baseUrl, session.id, task.id, guestJoin.participantId, '13');

  const deadline = Date.now() + GRACE_MS + 3000;
  while (leftEvents.length === 0 && Date.now() < deadline) {
    await sleep(50);
  }

  assert.equal(leftEvents.length, 1);
  assert.equal(leftEvents[0].participantId, guestJoin.participantId);
  assert.ok(
    Date.now() - disconnectedAt >= GRACE_MS - 250,
    `participant_left arrived too soon (${Date.now() - disconnectedAt}ms)`,
  );

  const after = await getJson(`${server.baseUrl}/api/sessions/${session.id}`);
  const votes = await getJson(`${server.baseUrl}/api/votes/task/${task.id}`);
  assert.equal(
    after.participants.some((participant) => participant.id === guestJoin.participantId),
    false,
  );
  assert.equal(after.participants.some((participant) => participant.name === 'Author'), true);
  assert.equal(
    votes.some((vote) => vote.participantId === guestJoin.participantId),
    false,
  );
});

async function assertParticipantAndVote(baseUrl, sessionId, taskId, participantId, value) {
  const session = await getJson(`${baseUrl}/api/sessions/${sessionId}`);
  const votes = await getJson(`${baseUrl}/api/votes/task/${taskId}`);
  assert.equal(
    session.participants.some((participant) => participant.id === participantId),
    true,
    `participant ${participantId} missing from session`,
  );
  assert.equal(
    votes.some((vote) => vote.participantId === participantId && vote.value === value),
    true,
    `vote ${value} for ${participantId} missing`,
  );
}
