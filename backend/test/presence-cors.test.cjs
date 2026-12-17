const assert = require('node:assert/strict');
const { test } = require('node:test');
const { PrismaClient } = require('@prisma/client');
const {
  startTestServer,
  createSession,
  connectSocket,
  joinSession,
  waitForEvent,
  closeSocket,
} = require('./helpers/server.cjs');

const GRACE_MS = 1200;
const EARLY_MS = 400;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function trackEvents(socket, eventName) {
  const events = [];
  socket.on(eventName, (payload) => events.push(payload));
  return events;
}

async function withPrisma(fn) {
  const prisma = new PrismaClient();
  try {
    return await fn(prisma);
  } finally {
    await prisma.$disconnect();
  }
}

async function ageLastSeen(participantId) {
  await withPrisma((prisma) => prisma.participant.update({
    where: { id: participantId },
    data: { lastSeenAt: new Date(Date.now() - 3 * 60 * 1000) },
  }));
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

async function createTask(author, session, title) {
  const created = waitForEvent(author, 'task_added');
  author.emit('create_task', {
    sessionId: session.id,
    title,
    description: title,
  });
  const task = await created;
  assert.equal(task.title, title);
  return task;
}

async function startVoting(author, others, session, taskId) {
  const waiting = others.map((socket) => waitForEvent(socket, 'voting_started'));
  const started = waitForEvent(author, 'voting_started');
  author.emit('start_voting', { sessionId: session.id, taskId });
  const payload = await started;
  await Promise.all(waiting);
  assert.equal(payload.taskId, taskId);
  return payload;
}

async function getJson(url) {
  const response = await fetch(url);
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(`GET ${url} failed with ${response.status}: ${JSON.stringify(data)}`);
  }
  return data;
}

function corsHeaders(response) {
  const headers = {};
  for (const [key, value] of response.headers.entries()) {
    if (key.startsWith('access-control') || key === 'vary') {
      headers[key] = value;
    }
  }
  return headers;
}

test('refresh inside the grace period does not reveal when the other participant has not voted', async (t) => {
  const server = await startTestServer({
    env: { DISCONNECT_GRACE_PERIOD_MS: String(GRACE_MS) },
  });
  const sockets = [];
  t.after(async () => {
    await Promise.all(sockets.map((socket) => closeSocket(socket)));
    await server.stop();
  });

  const authorId = `author-refresh-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const guestId = `guest-refresh-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const session = await createSession(server.baseUrl, {
    name: 'Refresh does not reveal',
    authorId,
    votingTimeout: 90,
  });

  const author = await connectSocket(server.baseUrl);
  const guest = await connectSocket(server.baseUrl);
  sockets.push(author, guest);
  const authorJoin = await joinNamed(author, session, 'Author', authorId, authorId);
  const guestJoin = await joinNamed(guest, session, 'Guest', guestId);
  const task = await createTask(author, session, 'Refresh task');
  await startVoting(author, [guest], session, task.id);

  const revealed = trackEvents(author, 'votes_revealed');
  const received = waitForEvent(author, 'vote_received');
  author.emit('submit_vote', { taskId: task.id, value: '5' });
  const vote = await received;
  assert.equal(vote.participantsCount, 2);
  assert.equal(vote.votesCount, 1);

  await closeSocket(guest);
  const refreshed = await connectSocket(server.baseUrl);
  sockets.push(refreshed);
  const rejoined = await joinNamed(refreshed, session, 'Guest', guestId);
  assert.equal(rejoined.participantId, guestJoin.participantId);

  await sleep(GRACE_MS + 500);
  assert.equal(revealed.length, 0, 'votes were revealed because a participant refreshed');
  assert.equal(refreshed.connected, true);

  const stored = await withPrisma((prisma) => prisma.task.findUnique({ where: { id: task.id } }));
  const votes = await withPrisma((prisma) => prisma.vote.findMany({ where: { taskId: task.id } }));
  const guestRow = await withPrisma((prisma) => prisma.participant.findUnique({
    where: { id: guestJoin.participantId },
  }));
  assert.equal(stored.revealedAt, null);
  assert.equal(guestRow.id, guestJoin.participantId);
  assert.equal(votes.length, 1);
  assert.equal(votes[0].participantId, authorJoin.participantId);
  assert.equal(votes[0].value, '5');
});

test('an unvoted participant who stays disconnected is removed after the grace period and remaining votes reveal once', async (t) => {
  const server = await startTestServer({
    env: { DISCONNECT_GRACE_PERIOD_MS: String(GRACE_MS) },
  });
  const sockets = [];
  t.after(async () => {
    await Promise.all(sockets.map((socket) => closeSocket(socket)));
    await server.stop();
  });

  const authorId = `author-leave-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const guestId = `guest-leave-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const session = await createSession(server.baseUrl, {
    name: 'Leave reveals after grace',
    authorId,
    votingTimeout: 90,
  });

  const author = await connectSocket(server.baseUrl);
  const guest = await connectSocket(server.baseUrl);
  sockets.push(author, guest);
  const authorJoin = await joinNamed(author, session, 'Author', authorId, authorId);
  const guestJoin = await joinNamed(guest, session, 'Guest', guestId);
  const task = await createTask(author, session, 'Leave task');
  await startVoting(author, [guest], session, task.id);

  const revealed = trackEvents(author, 'votes_revealed');
  const left = trackEvents(author, 'participant_left');
  const received = waitForEvent(author, 'vote_received');
  author.emit('submit_vote', { taskId: task.id, value: '8' });
  await received;

  const disconnectedAt = Date.now();
  await closeSocket(guest);
  await sleep(EARLY_MS);
  assert.equal(revealed.length, 0, 'votes were revealed during the disconnect grace period');
  assert.equal(left.length, 0, 'participant_left was emitted during the disconnect grace period');

  const deadline = Date.now() + GRACE_MS + 3000;
  while ((revealed.length === 0 || left.length === 0) && Date.now() < deadline) {
    await sleep(40);
  }
  await sleep(200);

  assert.equal(revealed.length, 1);
  assert.equal(left.length, 1);
  assert.equal(left[0].participantId, guestJoin.participantId);
  assert.ok(
    Date.now() - disconnectedAt >= GRACE_MS - 250,
    `reveal happened before the grace period (${Date.now() - disconnectedAt}ms)`,
  );
  assert.equal(revealed[0].votes.length, 1);
  assert.equal(revealed[0].votes[0].participantId, authorJoin.participantId);
  assert.equal(revealed[0].votes[0].value, '8');

  const stored = await withPrisma((prisma) => prisma.task.findUnique({ where: { id: task.id } }));
  const votes = await withPrisma((prisma) => prisma.vote.findMany({ where: { taskId: task.id } }));
  const guestRow = await withPrisma((prisma) => prisma.participant.findUnique({
    where: { id: guestJoin.participantId },
  }));
  assert.ok(stored.revealedAt instanceof Date);
  assert.equal(guestRow, null);
  assert.equal(votes.length, 1);
  assert.equal(votes[0].value, '8');
});

test('a connected participant with a stale lastSeen is still required to vote and is not removed', async (t) => {
  const server = await startTestServer();
  const sockets = [];
  t.after(async () => {
    await Promise.all(sockets.map((socket) => closeSocket(socket)));
    await server.stop();
  });

  const authorId = `author-stale-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const guestId = `guest-stale-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const observerId = `observer-stale-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const session = await createSession(server.baseUrl, {
    name: 'Stale heartbeat stays',
    authorId,
    votingTimeout: 120,
  });

  const author = await connectSocket(server.baseUrl);
  const guest = await connectSocket(server.baseUrl);
  sockets.push(author, guest);
  const authorJoin = await joinNamed(author, session, 'Author', authorId, authorId);
  const guestJoin = await joinNamed(guest, session, 'Guest', guestId);
  const task = await createTask(author, session, 'Stale heartbeat task');
  await startVoting(author, [guest], session, task.id);

  const seenBefore = await withPrisma((prisma) => prisma.participant.findUnique({
    where: { id: guestJoin.participantId },
  }));
  await sleep(1000);
  const seenAfterQuiet = await withPrisma((prisma) => prisma.participant.findUnique({
    where: { id: guestJoin.participantId },
  }));
  assert.equal(guest.connected, true);
  assert.equal(
    seenAfterQuiet.lastSeenAt.getTime(),
    seenBefore.lastSeenAt.getTime(),
    'lastSeenAt changed without an application ping',
  );

  await ageLastSeen(guestJoin.participantId);

  const revealed = trackEvents(author, 'votes_revealed');
  const guestRevealed = trackEvents(guest, 'votes_revealed');
  const left = trackEvents(author, 'participant_left');
  const received = waitForEvent(author, 'vote_received');
  author.emit('submit_vote', { taskId: task.id, value: '3' });
  const vote = await received;
  await sleep(300);

  assert.equal(vote.participantsCount, 2, 'connected guest was dropped from the vote quorum');
  assert.equal(vote.votesCount, 1);
  assert.equal(revealed.length, 0, 'votes were revealed while a connected participant had not voted');
  assert.equal(guestRevealed.length, 0);
  assert.equal(guest.connected, true);

  const observer = await connectSocket(server.baseUrl);
  sockets.push(observer);
  const updated = waitForEvent(author, 'participants_updated');
  await joinNamed(observer, session, 'Observer', observerId);
  const participants = await updated;
  await sleep(300);

  assert.equal(left.length, 0, 'participant_left was emitted for a connected socket');
  assert.equal(guest.connected, true);
  assert.equal(
    participants.some((participant) => participant.id === guestJoin.participantId),
    true,
  );

  const sessionState = await getJson(`${server.baseUrl}/api/sessions/${session.id}`);
  const guestRow = await withPrisma((prisma) => prisma.participant.findUnique({
    where: { id: guestJoin.participantId },
  }));
  const storedTask = await withPrisma((prisma) => prisma.task.findUnique({ where: { id: task.id } }));
  assert.notEqual(guestRow, null);
  assert.equal(storedTask.revealedAt, null);
  assert.equal(
    sessionState.participants.some((participant) => participant.id === guestJoin.participantId),
    true,
    'GET /api/sessions hid a connected participant',
  );
  assert.equal(revealed.length, 0);
});

test('a stale lastSeen during the disconnect grace period does not reveal before reconnect', async (t) => {
  const server = await startTestServer({
    env: { DISCONNECT_GRACE_PERIOD_MS: String(GRACE_MS) },
  });
  const sockets = [];
  t.after(async () => {
    await Promise.all(sockets.map((socket) => closeSocket(socket)));
    await server.stop();
  });

  const authorId = `author-gap-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const guestId = `guest-gap-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const session = await createSession(server.baseUrl, {
    name: 'Grace covers stale lastSeen',
    authorId,
    votingTimeout: 90,
  });

  const author = await connectSocket(server.baseUrl);
  const guest = await connectSocket(server.baseUrl);
  sockets.push(author, guest);
  const authorJoin = await joinNamed(author, session, 'Author', authorId, authorId);
  const guestJoin = await joinNamed(guest, session, 'Guest', guestId);
  const task = await createTask(author, session, 'Grace stale task');
  await startVoting(author, [guest], session, task.id);
  await ageLastSeen(guestJoin.participantId);

  const revealed = trackEvents(author, 'votes_revealed');
  await closeSocket(guest);

  const received = waitForEvent(author, 'vote_received');
  author.emit('submit_vote', { taskId: task.id, value: '5' });
  const vote = await received;
  assert.equal(vote.participantsCount, 2);
  assert.equal(vote.votesCount, 1);
  assert.equal(revealed.length, 0, 'votes were revealed during the grace period');

  const refreshed = await connectSocket(server.baseUrl);
  sockets.push(refreshed);
  const rejoined = await joinNamed(refreshed, session, 'Guest', guestId);
  assert.equal(rejoined.participantId, guestJoin.participantId);

  await sleep(GRACE_MS + 400);
  const guestRow = await withPrisma((prisma) => prisma.participant.findUnique({
    where: { id: guestJoin.participantId },
  }));
  const storedTask = await withPrisma((prisma) => prisma.task.findUnique({ where: { id: task.id } }));
  const votes = await withPrisma((prisma) => prisma.vote.findMany({ where: { taskId: task.id } }));
  assert.equal(revealed.length, 0);
  assert.notEqual(guestRow, null);
  assert.equal(storedTask.revealedAt, null);
  assert.equal(votes.length, 1);
  assert.equal(votes[0].participantId, authorJoin.participantId);
  assert.equal(votes[0].value, '5');
});

test('a participant row with no socket and a stale lastSeen is still removed', async (t) => {
  const server = await startTestServer();
  const sockets = [];
  t.after(async () => {
    await Promise.all(sockets.map((socket) => closeSocket(socket)));
    await server.stop();
  });

  const authorId = `author-orphan-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const session = await createSession(server.baseUrl, {
    name: 'Remove socketless stale row',
    authorId,
  });
  const orphan = await withPrisma((prisma) => prisma.participant.create({
    data: {
      sessionId: session.id,
      name: 'Ghost',
      clientId: `ghost-${Date.now()}`,
      lastSeenAt: new Date(Date.now() - 3 * 60 * 1000),
    },
  }));

  const author = await connectSocket(server.baseUrl);
  sockets.push(author);
  const updated = waitForEvent(author, 'participants_updated');
  await joinNamed(author, session, 'Author', authorId, authorId);
  const participants = await updated;

  assert.equal(participants.some((participant) => participant.id === orphan.id), false);
  assert.equal(participants.some((participant) => participant.name === 'Author'), true);
  const orphanRow = await withPrisma((prisma) => prisma.participant.findUnique({ where: { id: orphan.id } }));
  assert.equal(orphanRow, null);
});

test('production CORS does not send a wildcard with credentials', async (t) => {
  const prod = await startTestServer({ env: { NODE_ENV: 'production' } });
  const dev = await startTestServer();
  const sockets = [];
  t.after(async () => {
    await Promise.all(sockets.map((socket) => closeSocket(socket)));
    await prod.stop();
    await dev.stop();
  });

  const evil = 'https://not-the-app.example';
  const health = await fetch(`${prod.baseUrl}/health`, { headers: { Origin: evil } });
  const preflight = await fetch(`${prod.baseUrl}/api/sessions`, {
    method: 'OPTIONS',
    headers: {
      Origin: evil,
      'Access-Control-Request-Method': 'POST',
      'Access-Control-Request-Headers': 'content-type',
    },
  });
  const polling = await fetch(`${prod.baseUrl}/socket.io/?EIO=4&transport=polling`, {
    headers: { Origin: evil },
  });

  for (const [name, response] of [['health', health], ['preflight', preflight], ['polling', polling]]) {
    const headers = corsHeaders(response);
    assert.notEqual(response.status, 0, name);
    assert.equal(response.ok || response.status === 204, true, `${name} status ${response.status}`);
    assert.equal(headers['access-control-allow-origin'], undefined, `${name} allowed every origin`);
    assert.equal(
      headers['access-control-allow-credentials'],
      undefined,
      `${name} allowed credentials`,
    );
  }

  const devHealth = await fetch(`${dev.baseUrl}/health`, {
    headers: { Origin: 'http://localhost:5173' },
  });
  const devHeaders = corsHeaders(devHealth);
  assert.equal(devHeaders['access-control-allow-origin'], 'http://localhost:5173');
  assert.equal(devHeaders['access-control-allow-credentials'], 'true');

  const socket = await connectSocket(prod.baseUrl);
  sockets.push(socket);
  assert.equal(socket.connected, true);

  const authorId = `author-cors-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const session = await createSession(prod.baseUrl, {
    name: 'Production same origin',
    authorId,
  });
  const joined = await joinNamed(socket, session, 'Author', authorId, authorId);
  assert.equal(joined.isAuthor, true);
});
