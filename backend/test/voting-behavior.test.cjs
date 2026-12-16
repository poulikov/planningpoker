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

async function createTask(author, session, title) {
  const created = waitForEvent(author, 'task_added');
  author.emit('create_task', {
    sessionId: session.id,
    title,
    description: title,
  });
  const task = await created;
  assert.equal(task.title, title);
  assert.equal(task.status, 'pending');
  return task;
}

async function startVoting(author, session, taskId) {
  const started = waitForEvent(author, 'voting_started');
  author.emit('start_voting', { sessionId: session.id, taskId });
  const payload = await started;
  assert.equal(payload.taskId, taskId);
  return payload;
}

async function waitUntil(predicate, timeoutMs, message) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate() && Date.now() < deadline) {
    await sleep(30);
  }
  assert.equal(predicate(), true, message);
}

test('last vote from a participant who did not start the timer reveals once, persists revealedAt, and stops the timer', async (t) => {
  const server = await startTestServer();
  const sockets = [];
  t.after(async () => {
    await Promise.all(sockets.map((socket) => closeSocket(socket)));
    await server.stop();
  });

  const authorId = `author-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const guestId = `guest-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const session = await createSession(server.baseUrl, {
    name: 'Final vote stops timer',
    authorId,
    votingTimeout: 30,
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
  await guestConfirmed;

  const task = await createTask(author, session, 'Last vote reveals');
  const guestVoting = waitForEvent(guest, 'voting_started');
  await startVoting(author, session, task.id);
  await guestVoting;

  const authorRevealed = trackEvents(author, 'votes_revealed');
  const guestRevealed = trackEvents(guest, 'votes_revealed');
  const authorTicks = trackEvents(author, 'timer_updated');
  const guestTicks = trackEvents(guest, 'timer_updated');

  await submitVote(author, task.id, '5');
  await submitVote(guest, task.id, '8');

  await waitUntil(
    () => authorRevealed.length > 0 && guestRevealed.length > 0,
    3000,
    'votes_revealed was not emitted after the final vote',
  );
  assert.equal(authorRevealed.length, 1);
  assert.equal(guestRevealed.length, 1);
  assert.equal(authorRevealed[0].taskId, task.id);
  assert.equal(guestRevealed[0].taskId, task.id);

  const authorTicksAtReveal = authorTicks.length;
  const guestTicksAtReveal = guestTicks.length;
  await sleep(2500);
  assert.equal(
    authorTicks.length,
    authorTicksAtReveal,
    'timer_updated kept arriving for the author after votes_revealed',
  );
  assert.equal(
    guestTicks.length,
    guestTicksAtReveal,
    'timer_updated kept arriving for the guest after votes_revealed',
  );
  assert.equal(authorRevealed.length, 1, 'votes_revealed was emitted more than once');
  assert.equal(guestRevealed.length, 1, 'votes_revealed was emitted more than once');

  const tasks = await getJson(`${server.baseUrl}/api/tasks/${session.id}`);
  const stored = tasks.find((item) => item.id === task.id);
  assert.equal(typeof stored.revealedAt, 'string');
  assert.ok(!Number.isNaN(Date.parse(stored.revealedAt)), 'revealedAt is not a timestamp');
});

test('starting a second task stops the first timer and returns the unrevealed task to pending', async (t) => {
  const server = await startTestServer();
  const sockets = [];
  t.after(async () => {
    await Promise.all(sockets.map((socket) => closeSocket(socket)));
    await server.stop();
  });

  const authorId = `author-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const session = await createSession(server.baseUrl, {
    name: 'Switch task stops previous timer',
    authorId,
    votingTimeout: 30,
  });

  const author = await connectSocket(server.baseUrl);
  sockets.push(author);
  const authorConfirmed = waitForEvent(author, 'join_confirmed');
  joinSession(author, {
    sessionId: session.id,
    participantName: 'Author',
    participantId: authorId,
    authorId,
  });
  await authorConfirmed;

  const first = await createTask(author, session, 'First task');
  const second = await createTask(author, session, 'Second task');
  const ticks = trackEvents(author, 'timer_updated');
  await startVoting(author, session, first.id);

  await waitUntil(
    () => ticks.some((tick) => tick.taskId === first.id),
    5000,
    'the first task never emitted timer_updated',
  );

  await startVoting(author, session, second.id);
  const firstTicksAfterSwitch = ticks.filter((tick) => tick.taskId === first.id).length;
  await sleep(2500);

  assert.equal(
    ticks.filter((tick) => tick.taskId === first.id).length,
    firstTicksAfterSwitch,
    'the first task kept emitting timer_updated after voting moved on',
  );
  assert.ok(
    ticks.some((tick) => tick.taskId === second.id),
    'the second task did not emit timer_updated',
  );

  const sessionState = await getJson(`${server.baseUrl}/api/sessions/${session.id}`);
  const storedFirst = sessionState.tasks.find((task) => task.id === first.id);
  const storedSecond = sessionState.tasks.find((task) => task.id === second.id);
  assert.equal(sessionState.currentTaskId, second.id);
  assert.equal(storedFirst.status, 'pending');
  assert.equal(storedFirst.revealedAt ?? null, null);
  assert.equal(storedSecond.status, 'voting');
});

test('rejoin receives voting_started for session.currentTaskId rather than an older voting task', async (t) => {
  const server = await startTestServer();
  const sockets = [];
  t.after(async () => {
    await Promise.all(sockets.map((socket) => closeSocket(socket)));
    await server.stop();
  });

  const authorId = `author-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const guestId = `guest-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const session = await createSession(server.baseUrl, {
    name: 'Rejoin follows currentTaskId',
    authorId,
    votingTimeout: 30,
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
  await guestConfirmed;

  const older = await createTask(author, session, 'Older task');
  const guestVoting = waitForEvent(guest, 'voting_started');
  await startVoting(author, session, older.id);
  await guestVoting;

  const revealed = trackEvents(author, 'votes_revealed');
  await submitVote(author, older.id, '3');
  await submitVote(guest, older.id, '5');
  await waitUntil(
    () => revealed.length > 0,
    3000,
    'votes were not revealed on the older task',
  );

  const current = await createTask(author, session, 'Current task');
  const guestCurrent = waitForEvent(guest, 'voting_started');
  await startVoting(author, session, current.id);
  await guestCurrent;

  await closeSocket(guest);
  const rejoined = await connectSocket(server.baseUrl);
  sockets.push(rejoined);
  const rejoinVoting = waitForEvent(rejoined, 'voting_started');
  const rejoinConfirmed = waitForEvent(rejoined, 'join_confirmed');
  joinSession(rejoined, {
    sessionId: session.id,
    participantName: 'Guest',
    participantId: guestId,
  });

  const voting = await rejoinVoting;
  await rejoinConfirmed;

  const sessionState = await getJson(`${server.baseUrl}/api/sessions/${session.id}`);
  const storedOlder = sessionState.tasks.find((task) => task.id === older.id);
  assert.equal(sessionState.currentTaskId, current.id);
  assert.equal(voting.taskId, sessionState.currentTaskId);
  assert.notEqual(voting.taskId, older.id);
  assert.equal(storedOlder.status, 'voting', 'a revealed task stays voting until it is completed');
  assert.equal(typeof storedOlder.revealedAt, 'string');
});

function assertHiddenVoteRefs(votes, participantIds) {
  assert.ok(Array.isArray(votes), 'vote list is not an array');
  assert.deepEqual(
    votes.map((vote) => vote.participantId).sort(),
    [...participantIds].sort(),
  );
  for (const vote of votes) {
    assert.deepEqual(
      Object.keys(vote).sort(),
      ['participantId'],
      `hidden vote leaked fields: ${JSON.stringify(vote)}`,
    );
  }
}

async function joinNamed(socket, session, name, clientId, authorId) {
  const confirmed = waitForEvent(socket, 'join_confirmed');
  joinSession(socket, {
    sessionId: session.id,
    participantName: name,
    participantId: clientId,
    ...(authorId ? { authorId } : {}),
  });
  return confirmed;
}

test('before reveal GET /api/votes/task/:taskId returns only participantIds', async (t) => {
  const server = await startTestServer();
  const sockets = [];
  t.after(async () => {
    await Promise.all(sockets.map((socket) => closeSocket(socket)));
    await server.stop();
  });

  const authorId = `author-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const guestId = `guest-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const session = await createSession(server.baseUrl, {
    name: 'Hidden REST votes',
    authorId,
    votingTimeout: 60,
  });

  const author = await connectSocket(server.baseUrl);
  const guest = await connectSocket(server.baseUrl);
  sockets.push(author, guest);

  const authorJoin = await joinNamed(author, session, 'Author', authorId, authorId);
  const guestJoin = await joinNamed(guest, session, 'Guest', guestId);
  const task = await createTask(author, session, 'Hidden REST task');
  const guestVoting = waitForEvent(guest, 'voting_started');
  await startVoting(author, session, task.id);
  await guestVoting;
  await submitVote(author, task.id, '13');

  const votes = await getJson(`${server.baseUrl}/api/votes/task/${task.id}`);
  assertHiddenVoteRefs(votes, [authorJoin.participantId]);
  assert.equal(JSON.stringify(votes).includes(JSON.stringify('13')), false);
  assert.equal(
    votes.some((vote) => vote.participantId === guestJoin.participantId),
    false,
  );

  const missing = await fetch(`${server.baseUrl}/api/votes/task/${crypto.randomUUID()}`);
  assert.equal(missing.status, 404);
});

test('before reveal voting_started.currentVotes sent to another participant omits vote values', async (t) => {
  const server = await startTestServer();
  const sockets = [];
  t.after(async () => {
    await Promise.all(sockets.map((socket) => closeSocket(socket)));
    await server.stop();
  });

  const authorId = `author-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const guestId = `guest-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const observerId = `observer-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const session = await createSession(server.baseUrl, {
    name: 'Hidden socket votes',
    authorId,
    votingTimeout: 60,
  });

  const author = await connectSocket(server.baseUrl);
  const guest = await connectSocket(server.baseUrl);
  sockets.push(author, guest);

  const authorJoin = await joinNamed(author, session, 'Author', authorId, authorId);
  await joinNamed(guest, session, 'Guest', guestId);
  const task = await createTask(author, session, 'Hidden socket task');
  const guestVoting = waitForEvent(guest, 'voting_started');
  await startVoting(author, session, task.id);
  await guestVoting;
  await submitVote(author, task.id, '13');

  const observer = await connectSocket(server.baseUrl);
  sockets.push(observer);
  const observerVoting = waitForEvent(observer, 'voting_started');
  await joinNamed(observer, session, 'Observer', observerId);
  const voting = await observerVoting;

  assert.equal(voting.taskId, task.id);
  assert.equal(voting.isRejoin, true);
  assert.equal(voting.myVote ?? null, null);
  assertHiddenVoteRefs(voting.currentVotes, [authorJoin.participantId]);
  assert.equal(JSON.stringify(voting.currentVotes).includes(JSON.stringify('13')), false);
  assert.equal(JSON.stringify(voting).includes('"value"'), false);
});

test('rejoining participant receives myVote while other vote values stay hidden', async (t) => {
  const server = await startTestServer();
  const sockets = [];
  t.after(async () => {
    await Promise.all(sockets.map((socket) => closeSocket(socket)));
    await server.stop();
  });

  const authorId = `author-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const guestId = `guest-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const observerId = `observer-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const session = await createSession(server.baseUrl, {
    name: 'Rejoin restores myVote',
    authorId,
    votingTimeout: 60,
  });

  const author = await connectSocket(server.baseUrl);
  const guest = await connectSocket(server.baseUrl);
  const observer = await connectSocket(server.baseUrl);
  sockets.push(author, guest, observer);

  const authorJoin = await joinNamed(author, session, 'Author', authorId, authorId);
  const guestJoin = await joinNamed(guest, session, 'Guest', guestId);
  await joinNamed(observer, session, 'Observer', observerId);

  const task = await createTask(author, session, 'Restore own card');
  const guestVoting = waitForEvent(guest, 'voting_started');
  const observerVoting = waitForEvent(observer, 'voting_started');
  await startVoting(author, session, task.id);
  await guestVoting;
  await observerVoting;

  await submitVote(author, task.id, '3');
  await submitVote(guest, task.id, '8');

  await closeSocket(guest);
  const rejoined = await connectSocket(server.baseUrl);
  sockets.push(rejoined);
  const rejoinVoting = waitForEvent(rejoined, 'voting_started');
  const rejoinConfirmed = waitForEvent(rejoined, 'join_confirmed');
  joinSession(rejoined, {
    sessionId: session.id,
    participantName: 'Guest',
    participantId: guestId,
  });

  const voting = await rejoinVoting;
  const confirmed = await rejoinConfirmed;
  assert.equal(confirmed.participantId, guestJoin.participantId);
  assert.equal(voting.taskId, task.id);
  assert.equal(voting.myVote, '8');
  assertHiddenVoteRefs(voting.currentVotes, [
    authorJoin.participantId,
    guestJoin.participantId,
  ]);
  assert.equal(JSON.stringify(voting.currentVotes).includes(JSON.stringify('3')), false);
  assert.equal(JSON.stringify(voting.currentVotes).includes(JSON.stringify('8')), false);
  assert.equal(JSON.stringify(voting.currentVotes).includes('"value"'), false);
});

test('after reveal GET /api/votes/task/:taskId returns vote values', async (t) => {
  const server = await startTestServer();
  const sockets = [];
  t.after(async () => {
    await Promise.all(sockets.map((socket) => closeSocket(socket)));
    await server.stop();
  });

  const authorId = `author-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const guestId = `guest-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const session = await createSession(server.baseUrl, {
    name: 'Revealed REST votes',
    authorId,
    votingTimeout: 60,
  });

  const author = await connectSocket(server.baseUrl);
  const guest = await connectSocket(server.baseUrl);
  sockets.push(author, guest);

  const authorJoin = await joinNamed(author, session, 'Author', authorId, authorId);
  const guestJoin = await joinNamed(guest, session, 'Guest', guestId);
  const task = await createTask(author, session, 'Revealed REST task');
  const guestVoting = waitForEvent(guest, 'voting_started');
  await startVoting(author, session, task.id);
  await guestVoting;

  const revealed = trackEvents(author, 'votes_revealed');
  await submitVote(author, task.id, '5');
  await submitVote(guest, task.id, '8');
  await waitUntil(
    () => revealed.length > 0,
    3000,
    'votes_revealed was not emitted',
  );

  const votes = await getJson(`${server.baseUrl}/api/votes/task/${task.id}`);
  const values = new Map(votes.map((vote) => [vote.participantId, vote.value]));
  assert.equal(values.get(authorJoin.participantId), '5');
  assert.equal(values.get(guestJoin.participantId), '8');
});

test('after reveal another submit_vote is rejected and does not change the stored vote or reveal again', async (t) => {
  const server = await startTestServer();
  const sockets = [];
  t.after(async () => {
    await Promise.all(sockets.map((socket) => closeSocket(socket)));
    await server.stop();
  });

  const authorId = `author-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const guestId = `guest-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const session = await createSession(server.baseUrl, {
    name: 'Reject vote after reveal',
    authorId,
    votingTimeout: 60,
  });

  const author = await connectSocket(server.baseUrl);
  const guest = await connectSocket(server.baseUrl);
  sockets.push(author, guest);

  const authorJoin = await joinNamed(author, session, 'Author', authorId, authorId);
  const guestJoin = await joinNamed(guest, session, 'Guest', guestId);
  const task = await createTask(author, session, 'Closed vote');
  const guestVoting = waitForEvent(guest, 'voting_started');
  await startVoting(author, session, task.id);
  await guestVoting;

  const authorRevealed = trackEvents(author, 'votes_revealed');
  const guestRevealed = trackEvents(guest, 'votes_revealed');
  await submitVote(author, task.id, '5');
  await submitVote(guest, task.id, '8');
  await waitUntil(
    () => authorRevealed.length > 0 && guestRevealed.length > 0,
    3000,
    'votes were not revealed',
  );
  assert.equal(authorRevealed.length, 1);
  assert.equal(guestRevealed.length, 1);

  const authorErrors = trackEvents(author, 'error');
  author.emit('submit_vote', { taskId: task.id, value: '21' });

  const deadline = Date.now() + 3000;
  let stored = await readStoredVoteValue(task.id, authorJoin.participantId);
  while (Date.now() < deadline && authorErrors.length === 0 && stored === '5') {
    await sleep(50);
    stored = await readStoredVoteValue(task.id, authorJoin.participantId);
  }

  assert.equal(stored, '5', 'submit_vote after reveal changed the stored vote');
  assert.equal(authorErrors.length, 1, 'submit_vote after reveal did not emit an error');
  assert.equal(typeof authorErrors[0].message, 'string');
  assert.ok(authorErrors[0].message.length > 0);
  assert.equal(authorRevealed.length, 1, 'a second votes_revealed was emitted to the voter');
  assert.equal(guestRevealed.length, 1, 'a second votes_revealed was emitted to the room');
  assert.equal(await readStoredVoteValue(task.id, guestJoin.participantId), '8');
  const rows = await readStoredVotes(task.id);
  assert.equal(rows.length, 2);
});

test('rejoining a revealed task receives votes_revealed after voting_started', async (t) => {
  const server = await startTestServer();
  const sockets = [];
  t.after(async () => {
    await Promise.all(sockets.map((socket) => closeSocket(socket)));
    await server.stop();
  });

  const authorId = `author-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const guestId = `guest-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const session = await createSession(server.baseUrl, {
    name: 'Rejoin sees revealed votes',
    authorId,
    votingTimeout: 60,
  });

  const author = await connectSocket(server.baseUrl);
  const guest = await connectSocket(server.baseUrl);
  sockets.push(author, guest);

  const authorJoin = await joinNamed(author, session, 'Author', authorId, authorId);
  const guestJoin = await joinNamed(guest, session, 'Guest', guestId);
  const task = await createTask(author, session, 'Rejoin revealed');
  const guestVoting = waitForEvent(guest, 'voting_started');
  await startVoting(author, session, task.id);
  await guestVoting;

  const revealed = trackEvents(author, 'votes_revealed');
  await submitVote(author, task.id, '5');
  await submitVote(guest, task.id, '8');
  await waitUntil(
    () => revealed.length > 0,
    3000,
    'votes were not revealed before rejoin',
  );

  await closeSocket(guest);
  const rejoined = await connectSocket(server.baseUrl);
  sockets.push(rejoined);

  const sequence = [];
  rejoined.on('voting_started', (payload) => sequence.push(['voting_started', payload]));
  rejoined.on('votes_revealed', (payload) => sequence.push(['votes_revealed', payload]));
  const rejoinConfirmed = waitForEvent(rejoined, 'join_confirmed');
  joinSession(rejoined, {
    sessionId: session.id,
    participantName: 'Guest',
    participantId: guestId,
  });

  const confirmed = await rejoinConfirmed;
  assert.equal(confirmed.participantId, guestJoin.participantId);
  const revealDeadline = Date.now() + 3000;
  while (Date.now() < revealDeadline && !sequence.some(([name]) => name === 'votes_revealed')) {
    await sleep(30);
  }
  assert.equal(
    sequence.some(([name]) => name === 'votes_revealed'),
    true,
    `rejoin did not receive votes_revealed; saw ${sequence.map(([name]) => name).join(',') || 'nothing'}`,
  );

  const names = sequence.map(([name]) => name);
  const startedAt = names.indexOf('voting_started');
  const revealedAt = names.lastIndexOf('votes_revealed');
  assert.ok(startedAt !== -1, 'rejoin did not receive voting_started');
  assert.ok(revealedAt > startedAt, 'votes_revealed arrived before voting_started');

  const payload = sequence[revealedAt][1];
  assert.equal(payload.taskId, task.id);
  assert.equal(payload.votes.length, 2);
  const byParticipant = new Map(payload.votes.map((vote) => [vote.participantId, vote]));
  for (const [participantId, value] of [
    [authorJoin.participantId, '5'],
    [guestJoin.participantId, '8'],
  ]) {
    const vote = byParticipant.get(participantId);
    assert.ok(vote, `revealed payload missing vote for ${participantId}`);
    assert.equal(vote.value, value);
    assert.equal(vote.participant.id, participantId);
    assert.equal(typeof vote.participant.name, 'string');
    assert.ok(vote.participant.name.length > 0);
  }
});

test('two simultaneous submit_vote calls from the same participant save one vote', async (t) => {
  const server = await startTestServer();
  const sockets = [];
  t.after(async () => {
    await Promise.all(sockets.map((socket) => closeSocket(socket)));
    await server.stop();
  });

  const authorId = `author-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const guestId = `guest-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const session = await createSession(server.baseUrl, {
    name: 'Concurrent submit_vote',
    authorId,
    votingTimeout: 60,
  });

  const author = await connectSocket(server.baseUrl);
  const authorAgain = await connectSocket(server.baseUrl);
  const guest = await connectSocket(server.baseUrl);
  sockets.push(author, authorAgain, guest);

  const authorJoin = await joinNamed(author, session, 'Author', authorId, authorId);
  const authorSecond = await joinNamed(authorAgain, session, 'Author', authorId, authorId);
  assert.equal(authorSecond.participantId, authorJoin.participantId);
  await joinNamed(guest, session, 'Guest', guestId);

  const task = await createTask(author, session, 'Concurrent vote');
  const guestVoting = waitForEvent(guest, 'voting_started');
  await startVoting(author, session, task.id);
  await guestVoting;

  const errors = [];
  const received = [];
  author.on('error', (payload) => errors.push(payload));
  authorAgain.on('error', (payload) => errors.push(payload));
  author.on('vote_received', (payload) => received.push(payload));
  authorAgain.on('vote_received', (payload) => received.push(payload));

  // Hold an exclusive lock so both handlers read "no row" and then insert
  // together. Without the lock the two round-trips usually miss each other
  // and the second call updates the row the first one already created.
  await withVoteTableLock(async () => {
    author.emit('submit_vote', { taskId: task.id, value: '5' });
    authorAgain.emit('submit_vote', { taskId: task.id, value: '8' });
    await sleep(500);
  });

  await waitUntil(
    () => received.length + errors.length >= 2,
    4000,
    `both submit_vote calls did not finish; votes=${received.length} errors=${JSON.stringify(errors)}`,
  );
  await sleep(200);

  const failed = errors.filter((payload) => payload && payload.message === 'Failed to submit vote');
  assert.deepEqual(
    failed,
    [],
    `simultaneous submit_vote failed: ${JSON.stringify(errors)}`,
  );
  const rows = await readStoredVotes(task.id);
  assert.equal(rows.length, 1, `expected one vote row, found ${rows.length}`);
  assert.equal(rows[0].participantId, authorJoin.participantId);
  assert.ok(
    rows[0].value === '5' || rows[0].value === '8',
    `unexpected vote value ${rows[0].value}`,
  );
});

async function withVoteTableLock(whileLocked) {
  const { PrismaClient } = require('@prisma/client');
  const prisma = new PrismaClient();
  try {
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`LOCK TABLE "Vote" IN EXCLUSIVE MODE`;
      await whileLocked();
    }, { timeout: 20000, maxWait: 10000 });
  } finally {
    await prisma.$disconnect();
  }
}

async function readStoredVotes(taskId) {
  const { PrismaClient } = require('@prisma/client');
  const prisma = new PrismaClient();
  try {
    return await prisma.vote.findMany({
      where: { taskId },
      orderBy: { votedAt: 'asc' },
    });
  } finally {
    await prisma.$disconnect();
  }
}

async function readStoredVoteValue(taskId, participantId) {
  const { PrismaClient } = require('@prisma/client');
  const prisma = new PrismaClient();
  try {
    const vote = await prisma.vote.findUnique({
      where: {
        taskId_participantId: { taskId, participantId },
      },
    });
    return vote ? vote.value : null;
  } finally {
    await prisma.$disconnect();
  }
}

async function assertParticipantAndVote(baseUrl, sessionId, taskId, participantId, value) {
  const session = await getJson(`${baseUrl}/api/sessions/${sessionId}`);
  const votes = await getJson(`${baseUrl}/api/votes/task/${taskId}`);
  assert.equal(
    session.participants.some((participant) => participant.id === participantId),
    true,
    `participant ${participantId} missing from session`,
  );
  const vote = votes.find((item) => item.participantId === participantId);
  assert.ok(vote, `vote for ${participantId} missing`);
  const visibleValue = Object.prototype.hasOwnProperty.call(vote, 'value')
    ? vote.value
    : await readStoredVoteValue(taskId, participantId);
  assert.equal(visibleValue, value, `vote ${value} for ${participantId} missing`);
}
