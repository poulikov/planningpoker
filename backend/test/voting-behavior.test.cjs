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

function containsAuthorIdKey(value) {
  if (Array.isArray(value)) {
    return value.some((item) => containsAuthorIdKey(item));
  }
  if (value && typeof value === 'object') {
    return Object.entries(value).some(([key, child]) => key === 'authorId' || containsAuthorIdKey(child));
  }
  return false;
}

function waitForSocketError(socket, timeoutMs = 2000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.off('error', onError);
      reject(new Error(`Timed out waiting for socket error after ${timeoutMs}ms`));
    }, timeoutMs);

    function onError(payload) {
      clearTimeout(timer);
      socket.off('error', onError);
      resolve(payload);
    }

    socket.on('error', onError);
  });
}

async function expectSocketError(socket, eventName, payload) {
  const errorPromise = waitForSocketError(socket);
  socket.emit(eventName, payload);
  const error = await errorPromise;
  assert.equal(typeof error?.message, 'string');
  assert.ok(error.message.length > 0);
  return error;
}

async function apiRequest(baseUrl, method, path, { body, authorId } = {}) {
  const headers = { 'content-type': 'application/json' };
  if (authorId !== undefined) {
    headers['X-Author-Id'] = authorId;
  }
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await response.json().catch(() => ({}));
  return { status: response.status, data };
}

test('GET /api/sessions/:id hides authorId and a spoofed participantId is not the author', async (t) => {
  const server = await startTestServer();
  const sockets = [];
  t.after(async () => {
    await Promise.all(sockets.map((socket) => closeSocket(socket)));
    await server.stop();
  });

  const authorId = `secret-author-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const session = await createSession(server.baseUrl, {
    name: 'Hidden author',
    authorId,
  });
  assert.equal(session.authorId, authorId);

  const fetched = await getJson(`${server.baseUrl}/api/sessions/${session.id}`);
  assert.equal(containsAuthorIdKey(fetched), false);
  assert.equal(JSON.stringify(fetched).includes(authorId), false);

  const spoof = await connectSocket(server.baseUrl);
  sockets.push(spoof);
  const confirmed = waitForEvent(spoof, 'join_confirmed');
  const participantsUpdated = waitForEvent(spoof, 'participants_updated');
  joinSession(spoof, {
    sessionId: session.id,
    participantName: 'Spoofer',
    participantId: authorId,
    authorId: 'not-the-secret',
  });

  const join = await confirmed;
  assert.equal(join.isAuthor, false);
  const participants = await participantsUpdated;
  assert.equal(containsAuthorIdKey(participants), false);

  const added = trackEvents(spoof, 'task_added');
  await expectSocketError(spoof, 'create_task', {
    sessionId: session.id,
    title: 'Illicit task',
  });
  await sleep(200);
  assert.equal(added.length, 0);

  const tasks = await getJson(`${server.baseUrl}/api/tasks/${session.id}`);
  assert.equal(tasks.length, 0);
  const after = await getJson(`${server.baseUrl}/api/sessions/${session.id}`);
  assert.equal(containsAuthorIdKey(after), false);
  assert.equal(
    after.participants.some((participant) => participant.clientId === authorId),
    true,
  );
});

test('author of session A cannot mutate session B over the socket', async (t) => {
  const server = await startTestServer();
  const sockets = [];
  t.after(async () => {
    await Promise.all(sockets.map((socket) => closeSocket(socket)));
    await server.stop();
  });

  const authorAId = `author-a-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const authorBId = `author-b-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const guestBId = `guest-b-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const sessionA = await createSession(server.baseUrl, {
    name: 'Session A',
    authorId: authorAId,
    votingTimeout: 60,
  });
  const sessionB = await createSession(server.baseUrl, {
    name: 'Session B',
    authorId: authorBId,
    votingTimeout: 60,
  });

  const authorA = await connectSocket(server.baseUrl);
  const authorB = await connectSocket(server.baseUrl);
  const guestB = await connectSocket(server.baseUrl);
  sockets.push(authorA, authorB, guestB);

  const authorBConfirmed = waitForEvent(authorB, 'join_confirmed');
  joinSession(authorB, {
    sessionId: sessionB.id,
    participantName: 'Author B',
    participantId: `client-${authorBId}`,
    authorId: authorBId,
  });
  const authorBJoin = await authorBConfirmed;
  assert.equal(authorBJoin.isAuthor, true);

  const guestBConfirmed = waitForEvent(guestB, 'join_confirmed');
  joinSession(guestB, {
    sessionId: sessionB.id,
    participantName: 'Guest B',
    participantId: guestBId,
  });
  await guestBConfirmed;

  const task = await createTask(authorB, sessionB, 'Protected task');
  const guestVoting = waitForEvent(guestB, 'voting_started');
  await startVoting(authorB, sessionB, task.id);
  await guestVoting;
  await submitVote(authorB, task.id, '5');

  const authorAConfirmed = waitForEvent(authorA, 'join_confirmed');
  joinSession(authorA, {
    sessionId: sessionA.id,
    participantName: 'Author A',
    participantId: `client-${authorAId}`,
    authorId: authorAId,
  });
  const authorAJoin = await authorAConfirmed;
  assert.equal(authorAJoin.isAuthor, true);

  const forbidden = {
    task_added: trackEvents(guestB, 'task_added'),
    voting_started: trackEvents(guestB, 'voting_started'),
    votes_revealed: trackEvents(guestB, 'votes_revealed'),
    voting_reset: trackEvents(guestB, 'voting_reset'),
    task_completed: trackEvents(guestB, 'task_completed'),
    session_completed: trackEvents(guestB, 'session_completed'),
  };

  async function assertSessionBUntouched(label) {
    const state = await getJson(`${server.baseUrl}/api/sessions/${sessionB.id}`);
    const stored = state.tasks.find((item) => item.id === task.id);
    const storedVote = await readStoredVoteValue(task.id, authorBJoin.participantId);
    assert.equal(containsAuthorIdKey(state), false, label);
    assert.equal(state.status, 'active', label);
    assert.equal(state.currentTaskId, task.id, label);
    assert.equal(state.tasks.length, 1, label);
    assert.equal(stored.status, 'voting', label);
    assert.equal(stored.revealedAt ?? null, null, label);
    assert.equal(stored.storyPoints ?? null, null, label);
    assert.equal(storedVote, '5', label);
  }

  await assertSessionBUntouched('before cross-session attempts');

  await expectSocketError(authorA, 'create_task', {
    sessionId: sessionB.id,
    title: 'Cross-session task',
  });
  await assertSessionBUntouched('create_task');

  await expectSocketError(authorA, 'start_voting', {
    sessionId: sessionB.id,
    taskId: task.id,
  });
  await expectSocketError(authorA, 'start_voting', {
    sessionId: sessionA.id,
    taskId: task.id,
  });
  await assertSessionBUntouched('start_voting');

  await expectSocketError(authorA, 'reveal_votes', {
    sessionId: sessionB.id,
    taskId: task.id,
  });
  await expectSocketError(authorA, 'reveal_votes', {
    sessionId: sessionA.id,
    taskId: task.id,
  });
  await assertSessionBUntouched('reveal_votes');

  await expectSocketError(authorA, 'reset_voting', {
    sessionId: sessionB.id,
    taskId: task.id,
  });
  await expectSocketError(authorA, 'reset_voting', {
    sessionId: sessionA.id,
    taskId: task.id,
  });
  await assertSessionBUntouched('reset_voting');

  await expectSocketError(authorA, 'complete_task', {
    taskId: task.id,
    storyPoints: '99',
  });
  await assertSessionBUntouched('complete_task');

  await expectSocketError(authorA, 'complete_session', {
    sessionId: sessionB.id,
  });
  await assertSessionBUntouched('complete_session');

  assert.deepEqual(forbidden.task_added, []);
  assert.deepEqual(forbidden.voting_started, []);
  assert.deepEqual(forbidden.votes_revealed, []);
  assert.deepEqual(forbidden.voting_reset, []);
  assert.deepEqual(forbidden.task_completed, []);
  assert.deepEqual(forbidden.session_completed, []);

  const sessionAState = await getJson(`${server.baseUrl}/api/sessions/${sessionA.id}`);
  assert.equal(sessionAState.status, 'active');
  assert.equal(sessionAState.tasks.length, 0);
  assert.equal(containsAuthorIdKey(sessionAState), false);
});

test('REST task and session mutations require the session X-Author-Id', async (t) => {
  const server = await startTestServer();
  t.after(() => server.stop());

  const authorId = `author-rest-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const otherAuthorId = `other-rest-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const missingId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const session = await createSession(server.baseUrl, {
    name: 'REST protected',
    authorId,
  });
  await createSession(server.baseUrl, {
    name: 'Other session',
    authorId: otherAuthorId,
  });

  const missingHeader = await apiRequest(server.baseUrl, 'POST', '/api/tasks', {
    body: { sessionId: session.id, title: 'No header' },
  });
  assert.equal(missingHeader.status, 403);

  const wrongHeader = await apiRequest(server.baseUrl, 'POST', '/api/tasks', {
    authorId: otherAuthorId,
    body: { sessionId: session.id, title: 'Wrong header' },
  });
  assert.equal(wrongHeader.status, 403);

  const missingSession = await apiRequest(server.baseUrl, 'POST', '/api/tasks', {
    authorId,
    body: { sessionId: missingId, title: 'Missing session' },
  });
  assert.equal(missingSession.status, 404);

  let tasks = await getJson(`${server.baseUrl}/api/tasks/${session.id}`);
  assert.equal(tasks.length, 0);

  const created = await apiRequest(server.baseUrl, 'POST', '/api/tasks', {
    authorId,
    body: { sessionId: session.id, title: 'Authorized task', description: 'ok' },
  });
  assert.equal(created.status, 200);
  assert.equal(created.data.sessionId, session.id);
  assert.equal(created.data.title, 'Authorized task');

  const patchMissing = await apiRequest(server.baseUrl, 'PATCH', `/api/tasks/${created.data.id}`, {
    body: { status: 'completed', storyPoints: '99' },
  });
  assert.equal(patchMissing.status, 403);

  const patchWrong = await apiRequest(server.baseUrl, 'PATCH', `/api/tasks/${created.data.id}`, {
    authorId: otherAuthorId,
    body: { status: 'completed', storyPoints: '99' },
  });
  assert.equal(patchWrong.status, 403);

  tasks = await getJson(`${server.baseUrl}/api/tasks/${session.id}`);
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].status, 'pending');
  assert.equal(tasks[0].storyPoints ?? null, null);

  const patched = await apiRequest(server.baseUrl, 'PATCH', `/api/tasks/${created.data.id}`, {
    authorId,
    body: { status: 'completed', storyPoints: '8' },
  });
  assert.equal(patched.status, 200);
  assert.equal(patched.data.status, 'completed');
  assert.equal(patched.data.storyPoints, '8');

  const missingTask = await apiRequest(server.baseUrl, 'PATCH', `/api/tasks/${missingId}`, {
    authorId,
    body: { status: 'completed', storyPoints: '1' },
  });
  assert.equal(missingTask.status, 404);

  const completeMissing = await apiRequest(server.baseUrl, 'PATCH', `/api/sessions/${session.id}/complete`);
  assert.equal(completeMissing.status, 403);

  const completeWrong = await apiRequest(server.baseUrl, 'PATCH', `/api/sessions/${session.id}/complete`, {
    authorId: otherAuthorId,
  });
  assert.equal(completeWrong.status, 403);

  let state = await getJson(`${server.baseUrl}/api/sessions/${session.id}`);
  assert.equal(state.status, 'active');
  assert.equal(containsAuthorIdKey(state), false);

  const completeMissingSession = await apiRequest(
    server.baseUrl,
    'PATCH',
    `/api/sessions/${missingId}/complete`,
    { authorId },
  );
  assert.equal(completeMissingSession.status, 404);

  const completed = await apiRequest(server.baseUrl, 'PATCH', `/api/sessions/${session.id}/complete`, {
    authorId,
  });
  assert.equal(completed.status, 200);
  assert.equal(completed.data.status, 'completed');
  assert.equal(containsAuthorIdKey(completed.data), false);

  state = await getJson(`${server.baseUrl}/api/sessions/${session.id}`);
  assert.equal(state.status, 'completed');
  assert.equal(containsAuthorIdKey(state), false);
  assert.equal(JSON.stringify(state).includes(authorId), false);
});

test('author task creation is rate limited', async (t) => {
  const server = await startTestServer({
    env: { AUTHOR_ACTION_RATE_LIMIT: '2' },
  });
  t.after(() => server.stop());

  const authorId = `rate-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const session = await createSession(server.baseUrl, {
    name: 'Rate limited tasks',
    authorId,
  });

  const first = await apiRequest(server.baseUrl, 'POST', '/api/tasks', {
    authorId,
    body: { sessionId: session.id, title: 'First' },
  });
  const second = await apiRequest(server.baseUrl, 'POST', '/api/tasks', {
    authorId,
    body: { sessionId: session.id, title: 'Second' },
  });
  const third = await apiRequest(server.baseUrl, 'POST', '/api/tasks', {
    authorId,
    body: { sessionId: session.id, title: 'Third' },
  });

  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  assert.equal(third.status, 429);
  assert.equal(third.data.error, 'Too many requests');

  const tasks = await getJson(`${server.baseUrl}/api/tasks/${session.id}`);
  assert.equal(tasks.length, 2);
  assert.deepEqual(tasks.map((task) => task.title), ['First', 'Second']);
});

test('the session creator receives isAuthor and can create, start voting, and complete', async (t) => {
  const server = await startTestServer();
  const sockets = [];
  t.after(async () => {
    await Promise.all(sockets.map((socket) => closeSocket(socket)));
    await server.stop();
  });

  const authorId = `author-legit-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const clientId = `client-legit-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const session = await createSession(server.baseUrl, {
    name: 'Legitimate author',
    authorId,
    votingTimeout: 45,
  });
  assert.equal(session.authorId, authorId);

  const author = await connectSocket(server.baseUrl);
  sockets.push(author);
  const confirmed = waitForEvent(author, 'join_confirmed');
  joinSession(author, {
    sessionId: session.id,
    participantName: 'Author',
    participantId: clientId,
    authorId,
  });
  const join = await confirmed;
  assert.equal(join.isAuthor, true);
  assert.notEqual(clientId, authorId);

  const task = await createTask(author, session, 'Author task');
  const started = await startVoting(author, session, task.id);
  assert.equal(started.taskId, task.id);
  assert.equal(started.timeout, 45);

  const completed = waitForEvent(author, 'session_completed');
  author.emit('complete_session', { sessionId: session.id });
  const payload = await completed;
  assert.equal(payload.sessionId, session.id);
  assert.equal(payload.status, 'completed');
  assert.equal(containsAuthorIdKey(payload), false);
  assert.equal(JSON.stringify(payload).includes(authorId), false);

  const fetched = await getJson(`${server.baseUrl}/api/sessions/${session.id}`);
  assert.equal(fetched.status, 'completed');
  assert.equal(containsAuthorIdKey(fetched), false);
  assert.equal(JSON.stringify(fetched).includes(authorId), false);
  const storedTask = fetched.tasks.find((item) => item.id === task.id);
  assert.equal(storedTask.title, 'Author task');
  assert.equal(storedTask.status, 'voting');
});

async function assertJoinRejected(t, participantName, expectedMessage) {
  const server = await startTestServer();
  const sockets = [];
  t.after(async () => {
    await Promise.all(sockets.map((socket) => closeSocket(socket)));
    await server.stop();
  });

  const authorId = `author-name-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const session = await createSession(server.baseUrl, {
    name: 'Reject blank participant name',
    authorId,
  });

  const socket = await connectSocket(server.baseUrl);
  sockets.push(socket);

  let confirmed = false;
  socket.on('join_confirmed', () => {
    confirmed = true;
  });

  const errorPromise = waitForSocketError(socket);
  joinSession(socket, {
    sessionId: session.id,
    participantName,
    participantId: `client-name-${Date.now()}-${Math.random().toString(16).slice(2)}`,
  });

  const error = await errorPromise;
  assert.equal(error?.message, expectedMessage);
  await sleep(150);
  assert.equal(confirmed, false, 'join_confirmed must not be emitted for an invalid name');

  const stored = await getJson(`${server.baseUrl}/api/sessions/${session.id}`);
  assert.equal(stored.participants.length, 0);
}

test('join_session with an empty name emits error and creates no participant', async (t) => {
  await assertJoinRejected(t, '', 'Participant name is required');
});

test('join_session with a whitespace-only name emits error and creates no participant', async (t) => {
  await assertJoinRejected(t, '   ', 'Participant name is required');
});

test('join_session with a 51-character name emits error and creates no participant', async (t) => {
  await assertJoinRejected(
    t,
    'A'.repeat(51),
    'Participant name must be at most 50 characters',
  );
});

test('join_session with a padded name stores and returns the trimmed name', async (t) => {
  const server = await startTestServer();
  const sockets = [];
  t.after(async () => {
    await Promise.all(sockets.map((socket) => closeSocket(socket)));
    await server.stop();
  });

  const authorId = `author-trim-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const session = await createSession(server.baseUrl, {
    name: 'Trim participant name',
    authorId,
  });

  const socket = await connectSocket(server.baseUrl);
  sockets.push(socket);

  const joined = waitForEvent(socket, 'participant_joined');
  const updated = waitForEvent(socket, 'participants_updated');
  const confirmed = waitForEvent(socket, 'join_confirmed');
  joinSession(socket, {
    sessionId: session.id,
    participantName: '  Alice  ',
    participantId: `client-trim-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    authorId,
  });

  const participant = await joined;
  const participants = await updated;
  const confirmation = await confirmed;
  assert.equal(participant.name, 'Alice');
  assert.equal(participants.length, 1);
  assert.equal(participants[0].name, 'Alice');
  assert.equal(confirmation.participantId, participant.id);

  const stored = await getJson(`${server.baseUrl}/api/sessions/${session.id}`);
  assert.equal(stored.participants.length, 1);
  assert.equal(stored.participants[0].name, 'Alice');
  assert.equal(stored.participants[0].id, participant.id);
});
