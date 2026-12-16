const { spawn } = require('node:child_process');
const { once } = require('node:events');
const net = require('node:net');
const path = require('node:path');
const { io } = require('socket.io-client');

const backendRoot = path.join(__dirname, '..', '..');
const DEFAULT_TIMEOUT_MS = 5000;

function getFreePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      probe.close((error) => (error ? reject(error) : resolve(port)));
    });
  });
}

async function waitForHealth(baseUrl, child, stderr) {
  let ready = false;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (child.exitCode !== null) {
      throw new Error(`Backend exited before /health with code ${child.exitCode}: ${stderr()}`);
    }
    try {
      ready = (await fetch(`${baseUrl}/health`)).ok;
    } catch {
      ready = false;
    }
    if (ready) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Backend did not become ready: ${stderr()}`);
}

async function stopChild(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit');
  child.kill('SIGTERM');
  const forceKill = setTimeout(() => {
    if (child.exitCode === null) child.kill('SIGKILL');
  }, 3000);
  forceKill.unref?.();
  try {
    await exited;
  } finally {
    clearTimeout(forceKill);
  }
}

/**
 * Start the built backend (`dist/index.js`) on an ephemeral port.
 * Requires DATABASE_URL and a prior `npm run build`.
 * `options.env` overrides environment variables for this server only
 * (for example DISCONNECT_GRACE_PERIOD_MS in behavioral tests).
 */
async function startTestServer(options = {}) {
  if (!process.env.DATABASE_URL) {
    throw new Error('Set DATABASE_URL to a disposable test database');
  }

  const port = await getFreePort();
  let output = '';
  const capture = (chunk) => {
    output = (output + chunk.toString()).slice(-8000);
  };
  const child = spawn(process.execPath, ['dist/index.js'], {
    cwd: backendRoot,
    env: {
      ...process.env,
      PORT: String(port),
      NODE_ENV: 'development',
      ...(options.env || {}),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', capture);
  child.stderr.on('data', capture);

  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    await waitForHealth(baseUrl, child, () => output.trim());
  } catch (error) {
    await stopChild(child);
    throw error;
  }

  return {
    port,
    baseUrl,
    stop: () => stopChild(child),
  };
}

async function createSession(baseUrl, body) {
  const response = await fetch(`${baseUrl}/api/sessions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(`POST /api/sessions failed with ${response.status}: ${JSON.stringify(data)}`);
  }
  return data;
}

function connectSocket(baseUrl, timeoutMs = DEFAULT_TIMEOUT_MS) {
  const socket = io(baseUrl, {
    forceNew: true,
    reconnection: false,
    timeout: timeoutMs,
    transports: ['websocket'],
  });

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      socket.close();
      reject(new Error(`Timed out connecting to ${baseUrl}`));
    }, timeoutMs);

    const onConnect = () => {
      cleanup();
      resolve(socket);
    };
    const onError = (error) => {
      cleanup();
      socket.close();
      reject(error instanceof Error ? error : new Error(String(error)));
    };

    function cleanup() {
      clearTimeout(timer);
      socket.off('connect', onConnect);
      socket.off('connect_error', onError);
    }

    socket.on('connect', onConnect);
    socket.on('connect_error', onError);
  });
}

function joinSession(socket, payload) {
  socket.emit('join_session', payload);
}

function waitForEvent(socket, eventName, timeoutMs = DEFAULT_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`Timed out waiting for "${eventName}" after ${timeoutMs}ms`));
    }, timeoutMs);

    const onEvent = (payload) => {
      cleanup();
      resolve(payload);
    };
    const onError = (payload) => {
      cleanup();
      const message = payload && typeof payload === 'object' && payload.message
        ? payload.message
        : 'socket error';
      reject(new Error(`Socket error while waiting for "${eventName}": ${message}`));
    };

    function cleanup() {
      clearTimeout(timer);
      socket.off(eventName, onEvent);
      socket.off('error', onError);
    }

    socket.on(eventName, onEvent);
    socket.on('error', onError);
  });
}

function closeSocket(socket) {
  if (!socket || socket.disconnected) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, 1000);
    socket.once('disconnect', () => {
      clearTimeout(timer);
      resolve();
    });
    socket.close();
  });
}

module.exports = {
  startTestServer,
  createSession,
  connectSocket,
  joinSession,
  waitForEvent,
  closeSocket,
};
