const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { registerHooks } = require('node:module');
const { describe, test, before, after } = require('node:test');
const { pathToFileURL, fileURLToPath } = require('node:url');
const ts = require('typescript');

const srcRoot = path.join(__dirname, '..', 'src');
const socketPath = path.join(srcRoot, 'lib', 'socket.ts');
const useSocketUrl = pathToFileURL(path.join(srcRoot, 'hooks', 'useSocket.ts')).href;
const storeUrl = pathToFileURL(path.join(srcRoot, 'store', 'sessionStore.ts')).href;

const SOCKET_EVENTS = [
  'connect',
  'disconnect',
  'error',
  'join_confirmed',
  'participant_joined',
  'participants_updated',
  'participant_left',
  'task_added',
  'voting_started',
  'vote_received',
  'votes_revealed',
  'voting_reset',
  'timer_updated',
  'task_completed',
  'session_completed',
];

const listeners = new Map();
const sentinels = new Set();

function handlersFor(event) {
  return listeners.get(event) ?? [];
}

function hookListenerCount(event) {
  return handlersFor(event).filter((handler) => !sentinels.has(handler)).length;
}

const socket = {
  on(event, handler) {
    const list = handlersFor(event);
    list.push(handler);
    listeners.set(event, list);
    return this;
  },
  off(event, handler) {
    if (handler === undefined) {
      listeners.set(event, []);
      return this;
    }
    const list = handlersFor(event);
    const index = list.indexOf(handler);
    if (index >= 0) {
      list.splice(index, 1);
    }
    return this;
  },
  emit(event, payload) {
    for (const handler of [...handlersFor(event)]) {
      handler(payload);
    }
    return this;
  },
  disconnect() {},
};

globalThis.__planningPokerTestSocket = socket;

function installDom() {
  function createTextNode(text) {
    return {
      nodeType: 3,
      nodeName: '#text',
      nodeValue: String(text),
      textContent: String(text),
      data: String(text),
      ownerDocument: document,
      parentNode: null,
      childNodes: [],
      style: {},
      addEventListener() {},
      removeEventListener() {},
    };
  }

  function createDomNode(tagName) {
    const node = {
      nodeType: 1,
      nodeName: String(tagName).toUpperCase(),
      tagName: String(tagName).toUpperCase(),
      ownerDocument: document,
      parentNode: null,
      childNodes: [],
      style: {},
      attributes: Object.create(null),
      namespaceURI: 'http://www.w3.org/1999/xhtml',
      onclick: undefined,
      addEventListener() {},
      removeEventListener() {},
      setAttribute(name, value) {
        this.attributes[name] = String(value);
      },
      getAttribute(name) {
        return Object.prototype.hasOwnProperty.call(this.attributes, name) ? this.attributes[name] : null;
      },
      removeAttribute(name) {
        delete this.attributes[name];
      },
      hasAttribute(name) {
        return Object.prototype.hasOwnProperty.call(this.attributes, name);
      },
      appendChild(child) {
        if (child.parentNode && child.parentNode !== this) {
          child.parentNode.removeChild(child);
        }
        child.parentNode = this;
        this.childNodes.push(child);
        return child;
      },
      removeChild(child) {
        const index = this.childNodes.indexOf(child);
        if (index >= 0) {
          this.childNodes.splice(index, 1);
          child.parentNode = null;
        }
        return child;
      },
      insertBefore(child, before) {
        if (child.parentNode && child.parentNode !== this) {
          child.parentNode.removeChild(child);
        }
        child.parentNode = this;
        const index = before == null ? this.childNodes.length : this.childNodes.indexOf(before);
        this.childNodes.splice(index < 0 ? this.childNodes.length : index, 0, child);
        return child;
      },
      focus() {},
      blur() {},
    };

    Object.defineProperty(node, 'textContent', {
      configurable: true,
      get() {
        return this.childNodes.map((child) => child.textContent ?? child.nodeValue ?? '').join('');
      },
      set(value) {
        this.childNodes.splice(0, this.childNodes.length);
        if (value) {
          this.appendChild(createTextNode(value));
        }
      },
    });
    Object.defineProperty(node, 'firstChild', {
      configurable: true,
      get() {
        return this.childNodes[0] ?? null;
      },
    });
    Object.defineProperty(node, 'lastChild', {
      configurable: true,
      get() {
        return this.childNodes[this.childNodes.length - 1] ?? null;
      },
    });
    return node;
  }

  const document = {
    nodeType: 9,
    nodeName: '#document',
    documentElement: null,
    body: null,
    head: null,
    createElement: createDomNode,
    createElementNS(_namespace, tagName) {
      return createDomNode(tagName);
    },
    createTextNode,
    addEventListener() {},
    removeEventListener() {},
  };

  document.activeElement = null;
  document.documentElement = document.createElement('html');
  document.head = document.createElement('head');
  document.body = document.createElement('body');
  document.documentElement.appendChild(document.head);
  document.documentElement.appendChild(document.body);

  const storage = new Map();
  class HTMLElement {}
  class HTMLIFrameElement {}
  const windowStub = {
    document,
    navigator: { userAgent: 'node', language: 'en-US' },
    HTMLElement,
    HTMLIFrameElement,
    Element: class Element {},
    Node: class Node {},
    addEventListener() {},
    removeEventListener() {},
    setTimeout,
    clearTimeout,
    getComputedStyle() {
      return { getPropertyValue() { return ''; } };
    },
  };
  globalThis.localStorage = {
    getItem(key) {
      return storage.has(key) ? storage.get(key) : null;
    },
    setItem(key, value) {
      storage.set(String(key), String(value));
    },
    removeItem(key) {
      storage.delete(key);
    },
    clear() {
      storage.clear();
    },
  };
  globalThis.window = windowStub;
  globalThis.document = document;
  globalThis.navigator = windowStub.navigator;
  globalThis.HTMLElement = HTMLElement;
  globalThis.HTMLIFrameElement = HTMLIFrameElement;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  return document;
}

installDom();

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (!specifier.startsWith('.') || path.extname(specifier)) {
      return nextResolve(specifier, context);
    }
    if (!context.parentURL || !context.parentURL.startsWith('file:')) {
      return nextResolve(specifier, context);
    }

    const parentPath = fileURLToPath(context.parentURL);
    if (!parentPath.startsWith(srcRoot)) {
      return nextResolve(specifier, context);
    }

    const base = path.resolve(path.dirname(parentPath), specifier);
    const candidates = [
      `${base}.ts`,
      `${base}.tsx`,
      path.join(base, 'index.ts'),
      path.join(base, 'index.tsx'),
    ];
    const match = candidates.find((candidate) => fs.existsSync(candidate));
    if (!match) {
      return nextResolve(specifier, context);
    }
    return {
      url: pathToFileURL(match).href,
      shortCircuit: true,
      format: 'module',
    };
  },
  load(url, context, nextLoad) {
    if (!url.startsWith('file:') || (!url.endsWith('.ts') && !url.endsWith('.tsx'))) {
      return nextLoad(url, context);
    }

    const filePath = fileURLToPath(url);
    if (!filePath.startsWith(srcRoot)) {
      return nextLoad(url, context);
    }

    if (filePath === socketPath) {
      return {
        format: 'module',
        shortCircuit: true,
        source: [
          'export function getSocket() { return globalThis.__planningPokerTestSocket; }',
          'export function disconnectSocket() { globalThis.__planningPokerTestSocket.disconnect(); }',
          '',
        ].join('\n'),
      };
    }

    const source = fs.readFileSync(filePath, 'utf8');
    const transpiled = ts.transpileModule(source, {
      compilerOptions: {
        module: ts.ModuleKind.ESNext,
        target: ts.ScriptTarget.ES2020,
        jsx: ts.JsxEmit.ReactJSX,
      },
      fileName: filePath,
    });
    return {
      format: 'module',
      shortCircuit: true,
      source: transpiled.outputText,
    };
  },
});

describe('useSocket subscription', { concurrency: false }, () => {
  let React;
  let act;
  let createRoot;
  let useSocket;
  let useSessionStore;
  let root;
  let Harness;

  async function renderCount(count) {
    await act(async () => {
      root.render(React.createElement(Harness, { count }));
    });
  }

  function addSentinels() {
    for (const event of SOCKET_EVENTS) {
      const sentinel = () => {};
      sentinels.add(sentinel);
      socket.on(event, sentinel);
    }
  }

  function removeSentinels() {
    for (const event of SOCKET_EVENTS) {
      for (const handler of [...handlersFor(event)]) {
        if (sentinels.has(handler)) {
          socket.off(event, handler);
          sentinels.delete(handler);
        }
      }
    }
  }

  before(async () => {
    React = await import('react');
    act = React.act;
    ({ createRoot } = await import('react-dom/client'));
    ({ useSocket } = await import(useSocketUrl));
    ({ useSessionStore } = await import(storeUrl));

    function Consumer() {
      useSocket();
      return null;
    }

    Harness = function Harness({ count }) {
      const children = [];
      for (let index = 0; index < count; index += 1) {
        children.push(React.createElement(Consumer, { key: `consumer-${index}` }));
      }
      return React.createElement(React.StrictMode, null, ...children);
    };

    root = createRoot(document.createElement('div'));
  });

  after(async () => {
    if (root) {
      await act(async () => {
        root.unmount();
      });
    }
    removeSentinels();
  });

  test('four consumers attach each listener once, and only the last unmount detaches them', async () => {
    addSentinels();
    try {
      await renderCount(4);
      for (const event of SOCKET_EVENTS) {
        assert.equal(
          hookListenerCount(event),
          1,
          `${event}: mounting 4 useSocket() consumers should attach the listener once, found ${hookListenerCount(event)}`,
        );
      }

      await renderCount(1);
      for (const event of SOCKET_EVENTS) {
        assert.equal(
          hookListenerCount(event),
          1,
          `${event}: unmounting 3 of 4 consumers should keep the shared listener, found ${hookListenerCount(event)}`,
        );
      }

      await renderCount(0);
      for (const event of SOCKET_EVENTS) {
        assert.equal(
          hookListenerCount(event),
          0,
          `${event}: unmounting the last consumer should detach the hook listener, found ${hookListenerCount(event)}`,
        );
        assert.equal(
          handlersFor(event).length,
          1,
          `${event}: detaching should remove only the hook listener and keep other subscribers`,
        );
      }

      await renderCount(4);
      for (const event of SOCKET_EVENTS) {
        assert.equal(
          hookListenerCount(event),
          1,
          `${event}: remounting consumers should attach the listener once, found ${hookListenerCount(event)}`,
        );
      }
    } finally {
      await renderCount(0);
      removeSentinels();
    }
  });

  test('repeated vote_received events record each participantId once', async () => {
    await renderCount(1);
    try {
      useSessionStore.setState({
        votingState: {
          taskId: 'task-1',
          participantsVoted: [],
          isRevealed: false,
          remainingTime: 90,
          votesCount: 0,
          participantsCount: 3,
        },
      });

      await act(async () => {
        socket.emit('vote_received', {
          taskId: 'task-1',
          participantId: 'participant-a',
          votesCount: 1,
          participantsCount: 3,
        });
        socket.emit('vote_received', {
          taskId: 'task-1',
          participantId: 'participant-a',
          votesCount: 1,
          participantsCount: 3,
        });
        socket.emit('vote_received', {
          taskId: 'task-1',
          participantId: 'participant-b',
          votesCount: 2,
          participantsCount: 3,
        });
      });

      const votingState = useSessionStore.getState().votingState;
      assert.deepEqual(votingState.participantsVoted, ['participant-a', 'participant-b']);
      assert.equal(votingState.votesCount, 2);
      assert.equal(votingState.participantsCount, 3);
    } finally {
      await renderCount(0);
      useSessionStore.setState({ votingState: null });
    }
  });
});
