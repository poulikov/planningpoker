import { useEffect, useCallback } from 'react';
import type { Socket } from 'socket.io-client';
import { getSocket, disconnectSocket } from '../lib/socket';
import { useSessionStore } from '../store/sessionStore';
import { getAuthorId } from '../lib/userId';
import type { Participant, Task, Vote, VotingStartedEvent, VotingState } from '../types';

// App, TaskForm, EndSessionButton, and VotingArea all call useSocket() on the
// session screen. Attach each Socket.IO listener once for the first caller and
// remove that same function only when the last caller unmounts.
let subscriberCount = 0;
let attachedSocket: Socket | null = null;

interface ListenerSocket {
  on(event: string, listener: (...args: unknown[]) => void): void;
  off(event: string, listener: (...args: unknown[]) => void): void;
}

function withVotedParticipant(participantsVoted: string[], participantId: string): string[] {
  if (participantsVoted.includes(participantId)) {
    return participantsVoted;
  }
  return [...participantsVoted, participantId];
}

function handleConnect() {
  console.log('[useSocket] Connected');
  useSessionStore.getState().setConnected(true);
}

function handleDisconnect() {
  console.log('[useSocket] Disconnected');
  useSessionStore.getState().setConnected(false);
}

function handleError(error: { message: string }) {
  console.error('[useSocket] Error:', error);
  useSessionStore.getState().setError(error.message);
}

function handleJoinConfirmed({ participantId, isAuthor }: { participantId: string; isAuthor?: boolean }) {
  console.log('[useSocket] Join confirmed, my participantId:', participantId, 'isAuthor:', isAuthor);
  const store = useSessionStore.getState();
  store.setCurrentParticipantId(participantId);
  store.setIsAuthor(isAuthor === true);
}

function handleParticipantJoined(participant: Participant) {
  console.log('[useSocket] Participant joined:', participant.name);
  useSessionStore.getState().addParticipant(participant);
}

function handleParticipantsUpdated(updatedParticipants: Participant[]) {
  console.log('[useSocket] Participants updated:', updatedParticipants.length);
  useSessionStore.getState().setParticipants(updatedParticipants);
}

function handleParticipantLeft({ participantId }: { participantId: string }) {
  console.log('[useSocket] Participant left:', participantId);
  useSessionStore.getState().removeParticipant(participantId);
}

function handleTaskAdded(task: Task) {
  console.log('[useSocket] Task added:', task.title, task.id);
  useSessionStore.getState().addTask(task);
}

function handleVotingStarted({ taskId, timeout, isRejoin, currentVotes, myVote }: VotingStartedEvent) {
  console.log('[useSocket] voting_started event received:', { taskId, timeout, isRejoin, currentVotesCount: currentVotes?.length, hasMyVote: typeof myVote === 'string' });

  const store = useSessionStore.getState();
  const currentParticipants = store.participants;
  console.log('[useSocket] Current participants count:', currentParticipants.length);

  store.setCurrentTask(taskId);

  // Who has voted comes from currentVotes. The card value does not.
  const votedParticipantIds = isRejoin && currentVotes
    ? currentVotes.map((vote) => vote.participantId)
    : [];

  // votes_revealed may already have marked this same task revealed.
  // A later voting_started for it must not hide the results again.
  // A different task, and voting_reset, still start from a closed deck.
  const previousVoting = useSessionStore.getState().votingState;
  const keepRevealed = previousVoting?.taskId === taskId && previousVoting.isRevealed;

  store.setVotingState({
    taskId,
    participantsVoted: votedParticipantIds,
    isRevealed: keepRevealed,
    remainingTime: keepRevealed ? 0 : timeout,
    votesCount: votedParticipantIds.length,
    participantsCount: currentParticipants.length,
  });

  // Restore this participant's card from myVote. If the field is absent,
  // use a value on our own currentVotes entry when the server included one.
  if (typeof myVote === 'string') {
    store.setMyVote(myVote);
  } else if (myVote === null || !isRejoin) {
    store.setMyVote(null);
  } else {
    const myParticipantId = useSessionStore.getState().currentParticipantId;
    const ownVote = myParticipantId
      ? currentVotes?.find((vote) => vote.participantId === myParticipantId)
      : undefined;
    if (typeof ownVote?.value === 'string') {
      store.setMyVote(ownVote.value);
    }
  }

  store.updateTask(taskId, { status: 'voting' });

  console.log('[useSocket] voting_started processing complete');
}

function handleVoteReceived({
  taskId,
  participantId,
  votesCount,
  participantsCount,
}: {
  taskId: string;
  participantId: string;
  votesCount?: number;
  participantsCount?: number;
}) {
  console.log('[useSocket] Vote received:', { taskId, participantId, votesCount, participantsCount });
  useSessionStore.getState().setVotingState((prev: VotingState | null): VotingState | null => {
    if (!prev || prev.taskId !== taskId) return prev;
    return {
      ...prev,
      participantsVoted: withVotedParticipant(prev.participantsVoted, participantId),
      votesCount: votesCount || 0,
      participantsCount: participantsCount || 0,
    };
  });
}

function handleVotesRevealed(data: { taskId: string; votes?: Vote[] }) {
  console.log('[useSocket] votes_revealed event received:', data);
  const { taskId, votes } = data;
  const store = useSessionStore.getState();

  store.setVotingState((prev: VotingState | null): VotingState | null => {
    if (prev && prev.taskId !== taskId) return prev;
    console.log('[useSocket] Updating votingState - isRevealed: true');
    const revealedVotes: Vote[] = Array.isArray(votes) ? votes : [];
    if (!prev) {
      return {
        taskId,
        participantsVoted: revealedVotes.map((vote) => vote.participantId),
        isRevealed: true,
        remainingTime: 0,
        votesCount: revealedVotes.length,
        participantsCount: revealedVotes.length,
      };
    }
    return {
      ...prev,
      isRevealed: true,
      remainingTime: 0,
    };
  });

  store.setVotes(votes || []);
  console.log('[useSocket] votes_revealed processing complete');
}

function handleVotingReset({ taskId, timeout }: { taskId: string; timeout?: number }) {
  console.log('[useSocket] Voting reset for task:', taskId, 'timeout:', timeout);
  const store = useSessionStore.getState();
  store.setVotingState((prev: VotingState | null): VotingState | null => {
    if (!prev || prev.taskId !== taskId) return prev;
    return {
      ...prev,
      participantsVoted: [],
      isRevealed: false,
      remainingTime: timeout || 120,
      votesCount: 0,
    };
  });
  store.setVotes([]);
  store.setMyVote(null);
}

function handleTimerUpdated({ taskId, remainingTime }: { taskId: string; remainingTime: number }) {
  useSessionStore.getState().setVotingState((prev: VotingState | null): VotingState | null => {
    if (!prev || prev.taskId !== taskId) return prev;
    // Ignore timer updates if votes are already revealed (race condition protection)
    if (prev.isRevealed) return prev;
    return { ...prev, remainingTime };
  });
}

function handleTaskCompleted({ taskId, storyPoints }: { taskId: string; storyPoints?: string }) {
  console.log('[useSocket] Task completed:', taskId, storyPoints);
  const store = useSessionStore.getState();
  store.updateTask(taskId, { status: 'completed', storyPoints });
  store.setVotingState(null);
}

function handleSessionCompleted({
  sessionId,
  status,
  completedAt,
  tasks,
}: {
  sessionId: string;
  status: string;
  completedAt?: string;
  tasks?: Array<{ id: string; status: string; storyPoints?: string }>;
}) {
  console.log('[useSocket] Session completed:', sessionId, status, completedAt);
  const store = useSessionStore.getState();
  // Update tasks with fresh data from server
  if (tasks) {
    tasks.forEach((task) => {
      store.updateTask(task.id, { status: task.status as 'pending' | 'voting' | 'completed', storyPoints: task.storyPoints });
    });
  }
  store.endSession();
}

const socketHandlers = {
  connect: handleConnect,
  disconnect: handleDisconnect,
  error: handleError,
  join_confirmed: handleJoinConfirmed,
  participant_joined: handleParticipantJoined,
  participants_updated: handleParticipantsUpdated,
  participant_left: handleParticipantLeft,
  task_added: handleTaskAdded,
  voting_started: handleVotingStarted,
  vote_received: handleVoteReceived,
  votes_revealed: handleVotesRevealed,
  voting_reset: handleVotingReset,
  timer_updated: handleTimerUpdated,
  task_completed: handleTaskCompleted,
  session_completed: handleSessionCompleted,
} as const;

function bindSocketHandlers(socket: Socket, method: 'on' | 'off') {
  const target = socket as unknown as ListenerSocket;
  for (const [event, handler] of Object.entries(socketHandlers)) {
    target[method](event, handler as (...args: unknown[]) => void);
  }
}

function retainSocketListeners(socket: Socket): () => void {
  subscriberCount += 1;
  if (subscriberCount === 1) {
    attachedSocket = socket;
    bindSocketHandlers(socket, 'on');
  }

  let released = false;
  return () => {
    if (released) {
      return;
    }
    released = true;
    subscriberCount -= 1;
    if (subscriberCount === 0 && attachedSocket) {
      bindSocketHandlers(attachedSocket, 'off');
      attachedSocket = null;
    }
  };
}

export const useSocket = () => {
  const sessionId = useSessionStore((state) => state.session?.id);
  const setMyVote = useSessionStore((state) => state.setMyVote);

  useEffect(() => retainSocketListeners(getSocket()), []);

  const joinSession = useCallback((sessionIdToJoin: string, participantName: string, participantId?: string) => {
    useSessionStore.getState().setIsAuthor(false);
    const socket = getSocket();
    const authorId = getAuthorId(sessionIdToJoin);
    socket.emit('join_session', { sessionId: sessionIdToJoin, participantName, participantId, authorId });
  }, []);

  const createTask = useCallback((sessionIdForTask: string, title: string, description?: string) => {
    const socket = getSocket();
    socket.emit('create_task', { sessionId: sessionIdForTask, title, description });
  }, []);

  const startVoting = useCallback((taskId: string) => {
    const socket = getSocket();
    socket.emit('start_voting', { sessionId, taskId });
  }, [sessionId]);

  const submitVote = useCallback((taskId: string, value: string) => {
    const socket = getSocket();
    socket.emit('submit_vote', { taskId, value });
    setMyVote(value);
  }, [setMyVote]);

  const revealVotes = useCallback((taskId: string) => {
    const socket = getSocket();
    socket.emit('reveal_votes', { sessionId, taskId });
  }, [sessionId]);

  const resetVoting = useCallback((taskId: string) => {
    const socket = getSocket();
    socket.emit('reset_voting', { sessionId, taskId });
  }, [sessionId]);

  const completeTask = useCallback((taskId: string, storyPoints: string) => {
    const socket = getSocket();
    socket.emit('complete_task', { taskId, storyPoints });
  }, []);

  const completeSession = useCallback(() => {
    const socket = getSocket();
    socket.emit('complete_session', { sessionId });
  }, [sessionId]);

  const disconnect = useCallback(() => {
    disconnectSocket();
  }, []);

  return {
    joinSession,
    createTask,
    startVoting,
    submitVote,
    revealVotes,
    resetVoting,
    completeTask,
    completeSession,
    disconnect,
  };
};
