import { Socket } from 'socket.io';
import { Server } from 'socket.io';
import { Prisma, PrismaClient } from '@prisma/client';
import { logger } from '../utils/logger';
import { omitAuthorId } from '../utils/publicPayload';

// Inactivity timeout: 2 minutes
const INACTIVITY_TIMEOUT = 2 * 60 * 1000;

// How long a participant with no sockets stays in the session.
// Page refresh reconnects inside this window; a closed tab is removed after it.
const DEFAULT_DISCONNECT_GRACE_PERIOD_MS = 15000;

function readDisconnectGracePeriodMs(): number {
  const raw = process.env.DISCONNECT_GRACE_PERIOD_MS;
  if (raw === undefined || raw.trim() === '') {
    return DEFAULT_DISCONNECT_GRACE_PERIOD_MS;
  }

  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    return DEFAULT_DISCONNECT_GRACE_PERIOD_MS;
  }

  return parsed;
}

const DISCONNECT_GRACE_PERIOD_MS = readDisconnectGracePeriodMs();

function authorizesBoundSession(
  socket: Socket,
  targetSessionId: string | undefined,
  action: string,
): boolean {
  const boundSessionId = socket.data.sessionId;
  if (
    socket.data.isAuthor === true
    && typeof boundSessionId === 'string'
    && boundSessionId.length > 0
    && targetSessionId === boundSessionId
  ) {
    return true;
  }

  logger.warn(`[WS] ${action} rejected: ${socket.data.participantName ?? 'unknown'} is not the author of this session`);
  socket.emit('error', { message: `Only the session author can ${action}` });
  return false;
}

async function authorizesTask(
  socket: Socket,
  prisma: PrismaClient,
  taskId: string,
  action: string,
): Promise<boolean> {
  const boundSessionId = socket.data.sessionId;
  if (socket.data.isAuthor !== true || typeof boundSessionId !== 'string' || boundSessionId.length === 0) {
    logger.warn(`[WS] ${action} rejected: ${socket.data.participantName ?? 'unknown'} is not the session author`);
    socket.emit('error', { message: `Only the session author can ${action}` });
    return false;
  }

  const task = await prisma.task.findUnique({
    where: { id: taskId },
    select: { sessionId: true },
  });
  if (!task || task.sessionId !== boundSessionId) {
    logger.warn(`[WS] ${action} rejected: task ${taskId} is outside session ${boundSessionId}`);
    socket.emit('error', { message: `Only the session author can ${action}` });
    return false;
  }

  return true;
}

// Track last activity for each participant
const lastActivityMap = new Map<string, Date>();

// participantId -> socket ids still connected for that participant
const participantSockets = new Map<string, Set<string>>();

// participantId -> grace-period timer waiting to remove a fully disconnected participant
const pendingDisconnectTimers = new Map<string, NodeJS.Timeout>();

// taskId -> voting countdown. Module-level so the socket that casts the last
// vote can stop a timer started on another socket.
const timerMap = new Map<string, NodeJS.Timeout>();

// taskIds already revealed in this process. Paired with Task.revealedAt so
// votes_revealed is emitted only once.
const revealedTasks = new Set<string>();

function stopTaskTimer(taskId: string): void {
  const timer = timerMap.get(taskId);
  if (!timer) {
    return;
  }
  clearInterval(timer);
  timerMap.delete(taskId);
}

function startTaskTimer(
  sessionId: string,
  taskId: string,
  timeout: number,
  io: Server,
  prisma: PrismaClient,
): void {
  stopTaskTimer(taskId);

  let remainingTime = timeout;
  const timer = setInterval(() => {
    if (revealedTasks.has(taskId)) {
      stopTaskTimer(taskId);
      return;
    }

    remainingTime--;
    io.to(sessionId).emit('timer_updated', { taskId, remainingTime });

    if (remainingTime <= 0) {
      stopTaskTimer(taskId);
      void revealVotes(sessionId, taskId, prisma, io);
    }
  }, 1000);

  timerMap.set(taskId, timer);
}

function clearTaskRuntimeState(taskId: string): void {
  stopTaskTimer(taskId);
  revealedTasks.delete(taskId);
}

function registerParticipantSocket(participantId: string, socketId: string): void {
  let sockets = participantSockets.get(participantId);
  if (!sockets) {
    sockets = new Set<string>();
    participantSockets.set(participantId, sockets);
  }
  sockets.add(socketId);
}

// Returns true when this participant still has at least one other live socket.
function unregisterParticipantSocket(participantId: string, socketId: string): boolean {
  const sockets = participantSockets.get(participantId);
  if (!sockets) {
    return false;
  }

  sockets.delete(socketId);
  if (sockets.size > 0) {
    return true;
  }

  participantSockets.delete(participantId);
  return false;
}

function hasActiveSockets(participantId: string): boolean {
  const sockets = participantSockets.get(participantId);
  return sockets !== undefined && sockets.size > 0;
}

// Open sockets, and disconnects still inside the grace period, count as present.
// lastSeenAt is refreshed only by the browser ping, which a background tab can
// pause for longer than INACTIVITY_TIMEOUT while Engine.IO ping/pong keeps the
// Socket.IO connection open.
function presentParticipantIds(): string[] {
  return [...new Set([
    ...participantSockets.keys(),
    ...pendingDisconnectTimers.keys(),
  ])];
}

export function activeParticipantWhere(): Prisma.ParticipantWhereInput {
  const cutoffTime = new Date(Date.now() - INACTIVITY_TIMEOUT);
  const presentIds = presentParticipantIds();
  if (presentIds.length === 0) {
    return { lastSeenAt: { gte: cutoffTime } };
  }

  return {
    OR: [
      { lastSeenAt: { gte: cutoffTime } },
      { id: { in: presentIds } },
    ],
  };
}

function cancelPendingDisconnect(participantId: string): void {
  const timer = pendingDisconnectTimers.get(participantId);
  if (!timer) {
    return;
  }
  clearTimeout(timer);
  pendingDisconnectTimers.delete(participantId);
}

function clearParticipantConnectionState(participantId: string): void {
  cancelPendingDisconnect(participantId);
  participantSockets.delete(participantId);
}

export function setupSocketHandlers(socket: Socket, io: Server, prisma: PrismaClient) {
  // Heartbeat handler
  socket.on('ping', async () => {
    const participantId = socket.data.participantId;
    const sessionId = socket.data.sessionId;
    
    if (participantId) {
      lastActivityMap.set(participantId, new Date());
      
      // Update lastSeenAt in database
      try {
        await prisma.participant.update({
          where: { id: participantId },
          data: { lastSeenAt: new Date() },
        });
      } catch (error) {
        // Participant might have been deleted, ignore
      }
    }
    
    socket.emit('pong');
  });

  socket.on('join_session', async ({ sessionId, participantName, participantId, authorId }: { sessionId: string; participantName: string; participantId?: string; authorId?: string }) => {
    const name = typeof participantName === 'string' ? participantName.trim() : '';
    if (!name) {
      socket.emit('error', { message: 'Participant name is required' });
      return;
    }
    if (name.length > 50) {
      socket.emit('error', { message: 'Participant name must be at most 50 characters' });
      return;
    }

    try {
      const session = await prisma.session.findUnique({ where: { id: sessionId } });
      if (!session) {
        socket.emit('error', { message: 'Session not found' });
        return;
      }

      const boundSessionId = session.id;

      // Clean up inactive participants before joining
      await cleanupInactiveParticipants(boundSessionId, io, prisma);

      let participant = null;

      // If participantId provided, try to find existing participant by clientId
      if (participantId) {
        participant = await prisma.participant.findFirst({
          where: {
            sessionId: boundSessionId,
            clientId: participantId,
          },
        });
      }

      if (!participant) {
        // Create new participant
        participant = await prisma.participant.create({
          data: {
            sessionId: boundSessionId,
            name,
            clientId: participantId || undefined,
          },
        });
      } else {
        // Update existing participant's lastSeenAt and name (in case they changed it)
        participant = await prisma.participant.update({
          where: { id: participant.id },
          data: { 
            lastSeenAt: new Date(),
            name,
          },
        });
      }

      // Track activity
      lastActivityMap.set(participant.id, new Date());

      // The secret authorId is the only proof of authorship. participantId is a public client id.
      const isAuthor = Boolean(authorId && authorId === session.authorId);

      socket.join(boundSessionId);
      socket.data.sessionId = boundSessionId;
      socket.data.participantId = participant.id;
      socket.data.participantName = name;
      socket.data.isAuthor = isAuthor;

      registerParticipantSocket(participant.id, socket.id);
      cancelPendingDisconnect(participant.id);

      io.to(boundSessionId).emit('participant_joined', omitAuthorId(participant));

      const participants = await getActiveParticipants(boundSessionId, prisma);
      io.to(boundSessionId).emit('participants_updated', participants);

      socket.emit('join_confirmed', {
        participantId: participant.id,
        isAuthor: socket.data.isAuthor === true,
      });

      // Resume the session's current task, not an older row that is still marked voting.
      const activeVotingTask = session.currentTaskId
        ? await prisma.task.findUnique({ where: { id: session.currentTaskId } })
        : null;

      if (activeVotingTask && activeVotingTask.status === 'voting') {
        logger.info(`[WS] Active voting found for task ${activeVotingTask.id}, notifying reconnected participant`);
        
        // Get current votes for this task
        const votes = await prisma.vote.findMany({
          where: { taskId: activeVotingTask.id },
        });

        // This branch only runs while status is 'voting', so a completed task
        // never reaches here. Hide values until revealedAt is set.
        // myVote is this socket's own card so the UI can restore it.
        const votesHidden = activeVotingTask.revealedAt === null;
        const ownVote = votes.find((vote) => vote.participantId === participant.id);

        socket.emit('voting_started', {
          taskId: activeVotingTask.id,
          timeout: session.votingTimeout || 120,
          participantsCount: participants.length,
          isRejoin: true,
          currentVotes: votes.map((vote) => (
            votesHidden
              ? { participantId: vote.participantId }
              : { participantId: vote.participantId, value: vote.value }
          )),
          ...(ownVote ? { myVote: ownVote.value } : {}),
        });

        // A participant who joins after reveal must see the same results as
        // everyone who was in the room when revealVotes ran.
        if (activeVotingTask.revealedAt !== null) {
          const revealedVotes = await loadRevealedVotes(prisma, activeVotingTask.id);
          socket.emit('votes_revealed', omitAuthorId({
            taskId: activeVotingTask.id,
            votes: revealedVotes,
          }));
        }

        logger.info(`[WS] Sent voting state to reconnected participant: ${votes.length} votes`);
      }

      logger.info(`Participant ${name} joined session ${sessionId}`);
    } catch (error) {
      logger.error('Error joining session:', error);
      socket.emit('error', { message: 'Failed to join session' });
    }
  });

  socket.on('create_task', async ({ sessionId, title, description }: { sessionId: string; title: string; description?: string }) => {
    try {
      if (!authorizesBoundSession(socket, sessionId, 'create tasks')) {
        return;
      }

      const task = await prisma.task.create({
        data: { sessionId, title, description },
      });
      io.to(sessionId).emit('task_added', omitAuthorId(task));
      logger.info(`Task ${title} created in session ${sessionId}`);
    } catch (error) {
      logger.error('Error creating task:', error);
      socket.emit('error', { message: 'Failed to create task' });
    }
  });

  socket.on('start_voting', async ({ sessionId, taskId }: { sessionId: string; taskId: string }) => {
    try {
      logger.info(`[WS] ★★★ start_voting received from participant: ${socket.data.participantName} for task: ${taskId} in session: ${sessionId}`);
      
      if (!authorizesBoundSession(socket, sessionId, 'start voting')) {
        return;
      }
      if (!await authorizesTask(socket, prisma, taskId, 'start voting')) {
        return;
      }

      // Clean up inactive participants before starting voting
      await cleanupInactiveParticipants(sessionId, io, prisma);
      
      // Get session to use configured voting timeout
      const session = await prisma.session.findUnique({ where: { id: sessionId } });
      if (!session) {
        socket.emit('error', { message: 'Session not found' });
        return;
      }
      
      const timeout = session.votingTimeout || 120;
      const previousTaskId = session.currentTaskId;

      if (previousTaskId && previousTaskId !== taskId) {
        stopTaskTimer(previousTaskId);
        // An unrevealed vote returns to the backlog. A revealed task keeps
        // revealedAt and is simply no longer the session's current task.
        await prisma.task.updateMany({
          where: {
            id: previousTaskId,
            status: 'voting',
            revealedAt: null,
          },
          data: { status: 'pending' },
        });
      }

      stopTaskTimer(taskId);
      revealedTasks.delete(taskId);

      await prisma.session.update({
        where: { id: sessionId },
        data: { currentTaskId: taskId },
      });

      await prisma.task.update({
        where: { id: taskId },
        data: { status: 'voting', revealedAt: null },
      });

      await prisma.vote.deleteMany({ where: { taskId } });

      logger.info(`[WS] Emitting voting_started to session ${sessionId}`);
      
      const activeParticipants = await getActiveParticipants(sessionId, prisma);
      io.to(sessionId).emit('voting_started', { taskId, timeout, participantsCount: activeParticipants.length });

      startTaskTimer(sessionId, taskId, timeout, io, prisma);

      logger.info(`Voting started for task ${taskId} in session ${sessionId}`);
    } catch (error) {
      logger.error('Error starting voting:', error);
      socket.emit('error', { message: 'Failed to start voting' });
    }
  });

  socket.on('submit_vote', async ({ taskId, value }: { taskId: string; value: string }) => {
    try {
      const participantId = socket.data.participantId;
      const sessionId = socket.data.sessionId;

      if (!participantId || !sessionId) {
        socket.emit('error', { message: 'Voting is not open for this task' });
        return;
      }

      const task = await prisma.task.findUnique({ where: { id: taskId } });
      if (
        !task
        || task.sessionId !== sessionId
        || task.status !== 'voting'
        || task.revealedAt !== null
      ) {
        socket.emit('error', { message: 'Voting is not open for this task' });
        return;
      }

      lastActivityMap.set(participantId, new Date());

      // One statement keyed by the unique pair, so two in-flight votes from
      // the same participant become one row instead of a unique-constraint error.
      await prisma.vote.upsert({
        where: {
          taskId_participantId: {
            taskId,
            participantId,
          },
        },
        create: {
          taskId,
          participantId,
          value,
        },
        update: {
          value,
          votedAt: new Date(),
        },
      });

      const votes = await prisma.vote.findMany({ where: { taskId } });
      const participants = await getActiveParticipants(sessionId, prisma);

      logger.info(`[WS] Vote submitted for task ${taskId}: votes=${votes.length}, participants=${participants.length}`);

      io.to(sessionId).emit('vote_received', {
        taskId,
        participantId,
        votesCount: votes.length,
        participantsCount: participants.length,
      });

      if (votes.length === participants.length) {
        logger.info(`[WS] All votes received, revealing votes for task ${taskId}`);
        await revealVotes(sessionId, taskId, prisma, io);
      }

      logger.info(`Vote submitted for task ${taskId}`);
    } catch (error) {
      logger.error('Error submitting vote:', error);
      socket.emit('error', { message: 'Failed to submit vote' });
    }
  });

  socket.on('reveal_votes', async ({ sessionId, taskId }: { sessionId: string; taskId: string }) => {
    try {
      if (!authorizesBoundSession(socket, sessionId, 'reveal votes')) {
        return;
      }
      if (!await authorizesTask(socket, prisma, taskId, 'reveal votes')) {
        return;
      }

      logger.info(`[WS] Manual reveal votes requested for task ${taskId}`);
      await revealVotes(sessionId, taskId, prisma, io);
    } catch (error) {
      logger.error('Error revealing votes:', error);
      socket.emit('error', { message: 'Failed to reveal votes' });
    }
  });

  socket.on('reset_voting', async ({ sessionId, taskId }: { sessionId: string; taskId: string }) => {
    try {
      if (!authorizesBoundSession(socket, sessionId, 'reset voting')) {
        return;
      }
      if (!await authorizesTask(socket, prisma, taskId, 'reset voting')) {
        return;
      }

      clearTaskRuntimeState(taskId);

      await prisma.vote.deleteMany({ where: { taskId } });
      await prisma.task.update({
        where: { id: taskId },
        data: { revealedAt: null },
      });

      // Get session to use configured voting timeout
      const session = await prisma.session.findUnique({ where: { id: sessionId } });
      const timeout = session?.votingTimeout || 120;

      startTaskTimer(sessionId, taskId, timeout, io, prisma);

      io.to(sessionId).emit('voting_reset', { taskId, timeout });
      logger.info(`Voting reset for task ${taskId}, timer restarted with ${timeout}s`);
    } catch (error) {
      logger.error('Error resetting voting:', error);
      socket.emit('error', { message: 'Failed to reset voting' });
    }
  });

  socket.on('complete_task', async ({ taskId, storyPoints }: { taskId: string; storyPoints: string }) => {
    try {
      if (!await authorizesTask(socket, prisma, taskId, 'complete tasks')) {
        return;
      }

      const sessionId = socket.data.sessionId;

      clearTaskRuntimeState(taskId);

      await prisma.task.update({
        where: { id: taskId },
        data: {
          status: 'completed',
          storyPoints,
        },
      });

      io.to(sessionId).emit('task_completed', { taskId, storyPoints });
      logger.info(`Task ${taskId} completed with ${storyPoints} points`);
    } catch (error) {
      logger.error('Error completing task:', error);
      socket.emit('error', { message: 'Failed to complete task' });
    }
  });

  socket.on('complete_session', async ({ sessionId }: { sessionId: string }) => {
    try {
      if (!authorizesBoundSession(socket, sessionId, 'complete the session')) {
        return;
      }

      // Get session to check status
      const session = await prisma.session.findUnique({ where: { id: sessionId } });
      if (!session) {
        socket.emit('error', { message: 'Session not found' });
        return;
      }

      if (session.status === 'completed') {
        socket.emit('error', { message: 'Session is already completed' });
        return;
      }

      const sessionTasks = await prisma.task.findMany({
        where: { sessionId },
        select: { id: true },
      });
      for (const task of sessionTasks) {
        clearTaskRuntimeState(task.id);
      }

      // Update session status
      const updatedSession = await prisma.session.update({
        where: { id: sessionId },
        data: {
          status: 'completed',
          completedAt: new Date(),
        },
        include: {
          tasks: {
            orderBy: { createdAt: 'asc' },
          },
        },
      });

      // Notify all participants that session is completed
      io.to(sessionId).emit('session_completed', omitAuthorId({
        sessionId,
        status: 'completed',
        completedAt: updatedSession.completedAt,
        tasks: updatedSession.tasks,
      }));

      logger.info(`Session ${sessionId} completed by ${socket.data.participantName}`);
    } catch (error) {
      logger.error('Error completing session:', error);
      socket.emit('error', { message: 'Failed to complete session' });
    }
  });

  socket.on('disconnect', () => {
    const sessionId = socket.data.sessionId;
    const participantId = socket.data.participantId;

    if (!sessionId || !participantId) {
      return;
    }

    if (unregisterParticipantSocket(participantId, socket.id)) {
      return;
    }

    scheduleParticipantRemoval(sessionId, participantId, io, prisma);
  });
}

function scheduleParticipantRemoval(
  sessionId: string,
  participantId: string,
  io: Server,
  prisma: PrismaClient,
): void {
  cancelPendingDisconnect(participantId);

  const timer = setTimeout(() => {
    if (pendingDisconnectTimers.get(participantId) !== timer) {
      return;
    }
    pendingDisconnectTimers.delete(participantId);
    if (hasActiveSockets(participantId)) {
      return;
    }

    void removeParticipantIfStillDisconnected(
      sessionId,
      participantId,
      io,
      prisma,
    );
  }, DISCONNECT_GRACE_PERIOD_MS);

  pendingDisconnectTimers.set(participantId, timer);
}

async function removeParticipantIfStillDisconnected(
  sessionId: string,
  participantId: string,
  io: Server,
  prisma: PrismaClient,
): Promise<void> {
  if (hasActiveSockets(participantId)) {
    return;
  }

  try {
    // Delete participant's votes first (to not block voting)
    await prisma.vote.deleteMany({
      where: { participantId },
    });

    try {
      await prisma.participant.delete({
        where: { id: participantId },
      });
      logger.info(`Participant ${participantId} and their votes removed from session ${sessionId}`);
    } catch (error) {
      // Row may already have been removed by inactivity cleanup
      logger.warn(`Error removing participant ${participantId}:`, error);
    }

    // Check if there's active voting and update counts
    const session = await prisma.session.findUnique({
      where: { id: sessionId },
    });

    const currentTask = session?.currentTaskId
      ? await prisma.task.findUnique({ where: { id: session.currentTaskId } })
      : null;

    if (currentTask && currentTask.status === 'voting') {
      const votes = await prisma.vote.findMany({ where: { taskId: currentTask.id } });
      const activeParticipants = await getActiveParticipants(sessionId, prisma);

      // Notify about updated vote count
      io.to(sessionId).emit('vote_received', {
        taskId: currentTask.id,
        participantId,
        votesCount: votes.length,
        participantsCount: activeParticipants.length,
      });

      // Check if all remaining participants voted
      if (votes.length === activeParticipants.length && activeParticipants.length > 0) {
        logger.info(`[WS] All remaining participants voted after disconnect, revealing votes`);
        await revealVotes(sessionId, currentTask.id, prisma, io);
      }
    }
  } catch (error) {
    logger.warn(`Error removing participant ${participantId}:`, error);
  }

  if (hasActiveSockets(participantId)) {
    return;
  }

  lastActivityMap.delete(participantId);
  participantSockets.delete(participantId);
  cancelPendingDisconnect(participantId);

  // Notify others that participant left
  io.to(sessionId).emit('participant_left', { participantId });

  // Update participants list for everyone
  const activeParticipants = await getActiveParticipants(sessionId, prisma);
  io.to(sessionId).emit('participants_updated', activeParticipants);
}

// Helper function to get active participants (not timed out)
async function getActiveParticipants(sessionId: string, prisma: PrismaClient) {
  const participants = await prisma.participant.findMany({
    where: {
      sessionId,
      ...activeParticipantWhere(),
    },
    orderBy: { joinedAt: 'asc' },
  });

  return omitAuthorId(participants);
}

// Clean up inactive participants
async function cleanupInactiveParticipants(sessionId: string, io: Server, prisma: PrismaClient) {
  try {
    const cutoffTime = new Date(Date.now() - INACTIVITY_TIMEOUT);
    const presentIds = presentParticipantIds();

    // Find inactive participants. A live socket is not inactive, even when
    // the browser has stopped sending application pings.
    const inactiveParticipants = await prisma.participant.findMany({
      where: {
        sessionId,
        lastSeenAt: {
          lt: cutoffTime
        },
        ...(presentIds.length > 0 ? { id: { notIn: presentIds } } : {}),
      }
    });
    
    if (inactiveParticipants.length > 0) {
      logger.info(`[Cleanup] Removing ${inactiveParticipants.length} inactive participants from session ${sessionId}`);
      
      // Delete inactive participants
      for (const participant of inactiveParticipants) {
        await prisma.participant.delete({
          where: { id: participant.id }
        });
        
        // Notify others
        io.to(sessionId).emit('participant_left', { participantId: participant.id });
        
        // Clean up from activity map and any sockets / grace timers for this row
        lastActivityMap.delete(participant.id);
        clearParticipantConnectionState(participant.id);
      }
      
      // Send updated participants list
      const activeParticipants = await getActiveParticipants(sessionId, prisma);
      io.to(sessionId).emit('participants_updated', activeParticipants);
    }
  } catch (error) {
    logger.error('[Cleanup] Error cleaning up inactive participants:', error);
  }
}

async function revealVotes(sessionId: string, taskId: string, prismaClient: PrismaClient, io: Server) {
  logger.info(`[WS] Revealng votes for task ${taskId}`);

  stopTaskTimer(taskId);

  // Claim the reveal in the database first so concurrent triggers emit once.
  const claimed = await prismaClient.task.updateMany({
    where: { id: taskId, revealedAt: null },
    data: { revealedAt: new Date() },
  });

  revealedTasks.add(taskId);

  if (claimed.count === 0) {
    return;
  }

  const votes = await loadRevealedVotes(prismaClient, taskId);

  logger.info(`[WS] Emitting votes_revealed: ${votes.length} votes`);

  io.to(sessionId).emit('votes_revealed', omitAuthorId({ taskId, votes }));
}

async function loadRevealedVotes(prismaClient: PrismaClient, taskId: string) {
  return prismaClient.vote.findMany({
    where: { taskId },
    include: {
      participant: true,
    },
  });
}

// Export for use in periodic cleanup job
export { cleanupInactiveParticipants, getActiveParticipants, lastActivityMap, INACTIVITY_TIMEOUT };
