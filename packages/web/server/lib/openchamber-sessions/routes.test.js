import express from 'express';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const createWorktreeMock = vi.fn(async () => ({
  head: 'abc123',
  name: 'side-task',
  branch: 'openchamber/side-task',
  path: '/repo/worktrees/side-task',
}));
const getWorktreeBootstrapStatusMock = vi.fn(async () => ({
  status: 'ready',
  phase: 'setup-ready',
  error: null,
  updatedAt: Date.now(),
}));
const sessionCreateMock = vi.fn(async () => ({ data: { id: 'ses_123' } }));
const sessionForkMock = vi.fn(async () => ({ data: { id: 'ses_fork', title: 'Forked session' } }));
const sessionMessagesMock = vi.fn(async () => ({ data: [] }));
const sessionMessageMock = vi.fn();
const sessionGetMock = vi.fn();
const sessionStatusMock = vi.fn();
const sessionUpdateMock = vi.fn(async ({ sessionID }) => ({ data: { id: sessionID, time: { archived: 1 } } }));

let existingSessionMessages = [];
let dispatchedUserMessageSeq = 0;
const claimTestRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'openchamber-session-claims-'));
let claimTestSequence = 0;

// The service confirms a prompt landed by watching for a new user message, so
// the default mock behaves like OpenCode recording each dispatched prompt.
const setSessionMessages = (messages) => {
  existingSessionMessages = messages;
};

const recordedSessionMessages = async () => {
  dispatchedUserMessageSeq += 1;
  return {
    data: [
      ...existingSessionMessages,
      {
        info: {
          id: `msg_dispatched_${dispatchedUserMessageSeq}`,
          role: 'user',
          time: { created: 1000 + dispatchedUserMessageSeq },
        },
      },
    ],
  };
};

// Selection inputs are fetched whenever a request names a model, agent, or
// variant, so every prompt-dispatching fetch mock must answer them.
const selectionInputResponse = (url) => {
  const text = String(url);
  if (text.includes('/config/providers')) {
    return {
      ok: true,
      json: async () => ({
        providers: [
          { id: 'openai', models: [{ id: 'gpt-5.5', variants: { high: {} } }] },
          { id: 'anthropic', models: [{ id: 'claude-sonnet-5', variants: { high: {} } }] },
        ],
      }),
    };
  }
  if (text.includes('/agent')) {
    return { ok: true, json: async () => [{ name: 'build', mode: 'primary' }, { name: 'plan', mode: 'primary' }] };
  }
  if (text.includes('/config')) return { ok: true, json: async () => ({}) };
  return null;
};
const sessionCommandMock = vi.fn(async () => ({ data: {} }));
const commandListMock = vi.fn(async () => ({ data: [] }));
globalThis.__openchamberCreateWorktreeMock = createWorktreeMock;
globalThis.__openchamberGetWorktreeBootstrapStatusMock = getWorktreeBootstrapStatusMock;

let registerOpenChamberSessionRoutes;
let createSessionCreateClaimStore;

vi.mock('@opencode-ai/sdk/v2', () => ({
  createOpencodeClient: () => ({
    session: {
      create: sessionCreateMock,
      fork: sessionForkMock,
      messages: sessionMessagesMock,
      message: sessionMessageMock,
      get: sessionGetMock,
      status: sessionStatusMock,
      command: sessionCommandMock,
      update: sessionUpdateMock,
    },
    command: {
      list: commandListMock,
    },
  }),
}));

vi.mock('../git/index.js', () => ({
  createWorktree: (...args) => globalThis.__openchamberCreateWorktreeMock(...args),
  getWorktreeBootstrapStatus: (...args) => globalThis.__openchamberGetWorktreeBootstrapStatusMock(...args),
  resolvePrimaryWorktreeRoot: async (directory) => ({ root: directory === '/repo/worktrees/side-task' ? '/repo/app' : directory }),
}));

const createApp = (overrides = {}, options = {}) => {
  const app = express();
  if (options.globalJson !== false) {
    app.use(express.json());
  }
  const calls = [];
  registerOpenChamberSessionRoutes(app, {
    readSettingsFromDiskMigrated: async () => ({ projects: [{ id: 'proj_1', path: '/repo/app' }] }),
    sanitizeProjects: (projects) => projects,
    validateDirectoryPath: async (directory) => ({ ok: true, directory }),
    buildOpenCodeUrl: (route) => `http://opencode.test${route}`,
    getOpenCodeAuthHeaders: () => ({ Authorization: 'Bearer test' }),
    waitForOpenCodeReady: vi.fn(async () => undefined),
    sessionCreateClaimDirectory: options.claimDirectory || path.join(claimTestRoot, String(++claimTestSequence)),
    ...overrides,
  });
  return { app, calls };
};

describe('openchamber session routes', () => {
  beforeAll(async () => {
    ({ registerOpenChamberSessionRoutes, createSessionCreateClaimStore } = await import('./routes.js'));
  });

  beforeEach(() => {
    createWorktreeMock.mockClear();
    getWorktreeBootstrapStatusMock.mockClear();
    getWorktreeBootstrapStatusMock.mockImplementation(async () => ({
      status: 'ready',
      phase: 'setup-ready',
      error: null,
      updatedAt: Date.now(),
    }));
    sessionCreateMock.mockClear();
    sessionForkMock.mockClear();
    existingSessionMessages = [];
    dispatchedUserMessageSeq = 0;
    sessionMessagesMock.mockReset();
    sessionMessagesMock.mockImplementation(recordedSessionMessages);
    sessionCommandMock.mockReset();
    sessionMessageMock.mockReset();
    sessionGetMock.mockReset();
    sessionStatusMock.mockReset();
    sessionCommandMock.mockResolvedValue({ data: {} });
    commandListMock.mockReset();
    commandListMock.mockResolvedValue({ data: [] });
    sessionUpdateMock.mockReset();
    sessionUpdateMock.mockImplementation(async ({ sessionID }) => ({ data: { id: sessionID, time: { archived: 1 } } }));
  });

  describe('archiving a batch of sessions', () => {
    it('archives every id against the resolved directory and returns the archived sessions', async () => {
      const { app } = createApp();
      const response = await request(app)
        .post('/api/openchamber/sessions/archive')
        .send({ directory: '/repo/app', ids: ['ses_a', 'ses_b'], archivedAt: 1700 })
        .expect(200);

      expect(response.body.directory).toBe('/repo/app');
      expect(response.body.archived.map((session) => session.id)).toEqual(['ses_a', 'ses_b']);
      expect(response.body.failedIds).toEqual([]);
      expect(sessionUpdateMock).toHaveBeenCalledTimes(2);
      expect(sessionUpdateMock).toHaveBeenCalledWith({
        sessionID: 'ses_a',
        directory: '/repo/app',
        time: { archived: 1700 },
      });
    });

    it('keeps archiving after a failed session and reports it as failed', async () => {
      sessionUpdateMock.mockImplementation(async ({ sessionID }) => {
        if (sessionID === 'ses_b') throw new Error('session.update failed');
        return { data: { id: sessionID } };
      });

      const { app } = createApp();
      const response = await request(app)
        .post('/api/openchamber/sessions/archive')
        .send({ directory: '/repo/app', ids: ['ses_a', 'ses_b', 'ses_c'] })
        .expect(200);

      expect(response.body.archived.map((session) => session.id)).toEqual(['ses_a', 'ses_c']);
      expect(response.body.failedIds).toEqual(['ses_b']);
    });

    it('reports a session the server did not confirm as failed instead of archived', async () => {
      sessionUpdateMock.mockImplementation(async ({ sessionID }) => (
        sessionID === 'ses_b' ? { data: null } : { data: { id: sessionID } }
      ));

      const { app } = createApp();
      const response = await request(app)
        .post('/api/openchamber/sessions/archive')
        .send({ directory: '/repo/app', ids: ['ses_a', 'ses_b'] })
        .expect(200);

      expect(response.body.archived.map((session) => session.id)).toEqual(['ses_a']);
      expect(response.body.failedIds).toEqual(['ses_b']);
    });

    it('rejects an empty batch, an oversized batch, and non-string ids', async () => {
      const { app } = createApp();

      await request(app).post('/api/openchamber/sessions/archive').send({ directory: '/repo/app', ids: [] }).expect(400);
      await request(app)
        .post('/api/openchamber/sessions/archive')
        .send({ directory: '/repo/app', ids: Array.from({ length: 501 }, (_, index) => `ses_${index}`) })
        .expect(400);
      await request(app)
        .post('/api/openchamber/sessions/archive')
        .send({ directory: '/repo/app', ids: ['ses_a', ''] })
        .expect(400);
      await request(app)
        .post('/api/openchamber/sessions/archive')
        .send({ directory: '/repo/app', ids: ['ses_a'], archivedAt: -1 })
        .expect(400);

      expect(sessionUpdateMock).not.toHaveBeenCalled();
    });

    it('rejects a directory the runtime does not accept', async () => {
      const { app } = createApp({
        validateDirectoryPath: async () => ({ ok: false, error: 'Invalid directory' }),
      });

      await request(app)
        .post('/api/openchamber/sessions/archive')
        .send({ directory: '/elsewhere', ids: ['ses_a'] })
        .expect(400);

      expect(sessionUpdateMock).not.toHaveBeenCalled();
    });
  });

  afterAll(() => {
    fs.rmSync(claimTestRoot, { recursive: true, force: true });
  });

  it('creates a session for a directory', async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async () => ({ ok: true, json: async () => ({ id: 'ses_123' }) }));
    try {
      const { app } = createApp();
      const response = await request(app)
        .post('/api/openchamber/sessions')
        .send({ directory: '/repo/app', title: 'Side task' })
        .expect(200);

      expect(response.body.sessionId).toBeTruthy();
      expect(response.body.sessionId).toBe('ses_123');
      expect(response.body.directory).toBe('/repo/app');
      expect(response.body.promptDispatched).toBe(false);
      expect(globalThis.fetch).toHaveBeenCalledWith(
        'http://opencode.test/session?directory=%2Frepo%2Fapp',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ directory: '/repo/app', title: 'Side task' }),
        }),
      );
      expect(sessionCreateMock).not.toHaveBeenCalled();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  describe('correlated keyed handoffs', () => {
    const sender = 'ses_f84147f29ffeY092ue1EeJJO73';
    const receiver = 'ses_f75b7e56bffeNodbIXjDCqtI3s';
    const header = 'x-openchamber-handoff-from-session-id';
    const nativeMessage = ({ messageID, sessionID }) => ({ data: {
      info: { id: messageID, sessionID, role: 'user', agent: 'build', model: { providerID: 'openai', modelID: 'gpt-5.5', variant: 'high' } },
      parts: [{ id: 'prt_command', type: 'text', messageID, sessionID, text: 'Expanded notion-loop command task' }],
    } });
    const payload = { directory: '/repo/∞', title: 'ID-481 ∞', prompt: '/notion-loop task', model: 'openai/gpt-5.5', agent: 'build', variant: 'high', idempotencyKey: 'handoff-test' };
    const setup = (overrides = {}) => {
      const sessions = [];
      const claims = path.join(claimTestRoot, `handoff-${++claimTestSequence}`);
      const store = createSessionCreateClaimStore({ directory: claims });
      const originalFetch = globalThis.fetch;
      globalThis.fetch = vi.fn(async (url, options = {}) => {
        if (String(url).includes('/experimental/session')) return { ok: true, json: async () => sessions };
        if (String(url).includes('/session?') && options.method === 'POST') {
          const body = JSON.parse(options.body);
          sessions.push({ id: receiver, directory: body.directory, title: body.title, metadata: body.metadata, time: {} });
          return { ok: true, json: async () => sessions[0] };
        }
        const selection = selectionInputResponse(url);
        if (selection) return selection;
        throw new Error(`Unexpected fetch ${url}`);
      });
      commandListMock.mockResolvedValue({ data: [{ name: 'notion-loop', template: '$ARGUMENTS' }] });
      sessionCommandMock.mockImplementation(() => new Promise(() => {}));
      sessionMessageMock.mockImplementation(async (args) => sessionCommandMock.mock.calls.some(([call]) => call.messageID === args.messageID)
        ? nativeMessage(args) : ({ error: { name: 'NotFound' } }));
      sessionMessagesMock.mockResolvedValue({ data: [] });
      sessionStatusMock.mockResolvedValue({ data: { [receiver]: { type: 'idle' } } });
      sessionGetMock.mockImplementation(async () => ({ data: sessions[0] }));
      sessionUpdateMock.mockImplementation(async ({ time }) => {
        sessions[0].time = time;
        return { data: sessions[0] };
      });
      const app = createApp({ sessionCreateClaimStore: store, ...overrides }).app;
      const post = (body = payload, from = sender) => {
        const req = request(app).post('/api/openchamber/sessions');
        if (from !== null) req.set(header, from);
        return req.send(body);
      };
      const recover = (body) => request(app).post('/api/openchamber/sessions/recover').set(header, sender).send(body);
      const recoveryBody = async () => {
        const state = await store.read(payload.idempotencyKey);
        return { original: payload, recovery: {
          sessionId: receiver, requestFingerprint: state.fingerprint,
          transcriptCheckpoint: createHash('sha256').update('[]').digest('hex'),
          admission: { admitted: true, fromSessionID: sender, receiverSessionID: receiver, receiptRefs: ['test:parent-admission'] },
        } };
      };
      return { app, post, recover, recoveryBody, sessions, store, restore: () => { globalThis.fetch = originalFetch; } };
    };

    it('returns exact acceptance before a pending turn ends and keeps one concurrent receiver/command', async () => {
      const fixture = setup();
      try {
        const responses = await Promise.all([fixture.post(), fixture.post()]);
        expect(responses.map((response) => response.status)).toEqual([200, 200]);
        const state = await fixture.store.read(payload.idempotencyKey);
        expect(responses[0].body).toMatchObject({ sessionId: receiver, directory: '/repo/∞', requestedDirectory: '/repo/∞', title: 'ID-481 ∞', handoffFromSessionId: sender, model: { providerID: 'openai', modelID: 'gpt-5.5' }, agent: 'build', variant: 'high', messageID: state.messageID, promptDispatched: true, dispatchedAsCommand: true });
        expect(fixture.sessions).toHaveLength(1);
        expect(sessionCommandMock).toHaveBeenCalledTimes(1);
        expect(sessionCommandMock.mock.calls[0][0]).toMatchObject({ messageID: state.messageID, sessionID: receiver, directory: '/repo/∞', command: 'notion-loop', arguments: 'task', agent: 'build', model: 'openai/gpt-5.5', variant: 'high' });
        expect(state.fromSessionID).toBe(sender);
        expect(fixture.sessions[0].metadata.openchamber.sessionCreate.fromSessionID).toBe(sender);
        expect(JSON.stringify(state)).not.toContain(payload.prompt);
        expect(JSON.stringify(state)).not.toContain(payload.title);
        expect(state.fingerprint).toBe(createHash('sha256').update(JSON.stringify({ directory: payload.directory, title: payload.title, prompt: payload.prompt, model: payload.model, agent: payload.agent, variant: payload.variant, goal: false, goalTokenBudget: null })).digest('hex'));
        await fixture.post().expect(200);
        expect(sessionCommandMock).toHaveBeenCalledTimes(1);
      } finally { fixture.restore(); }
    });

    it.each(['sdk-error', 'rejection', 'read-error', 'hung-read', 'reminder', 'wrong-session', 'wrong-selection'])(
      'does not count %s as acceptance or replay on retry', async (scenario) => {
        const fixture = setup();
        try {
          if (scenario === 'sdk-error') sessionCommandMock.mockResolvedValue({ error: { name: 'Rejected' } });
          if (scenario === 'rejection') sessionCommandMock.mockRejectedValue(new Error('Rejected'));
          if (scenario === 'read-error') sessionMessageMock.mockResolvedValue({ error: { name: 'ReadFailed' } });
          if (scenario === 'hung-read') sessionMessageMock.mockImplementation(() => new Promise(() => {}));
          if (['reminder', 'wrong-session', 'wrong-selection'].includes(scenario)) {
            sessionMessageMock.mockImplementation(async (args) => {
              const result = nativeMessage(args);
              if (scenario === 'reminder') result.data.info.id = 'msg_reminder';
              if (scenario === 'wrong-session') result.data.info.sessionID = 'ses_other';
              if (scenario === 'wrong-selection') result.data.info.agent = 'plan';
              return result;
            });
          }
          const result = await fixture.post().expect(409);
          expect(result.body).toMatchObject({ partial: true, partialAction: 'dispatch-unknown', sessionId: receiver, directory: payload.directory });
          // Subsequent exact evidence can reconcile even after the HTTP caller
          // or command transport failed; only the original message is accepted.
          sessionMessageMock.mockImplementation(async (args) => nativeMessage(args));
          await fixture.post().expect(200);
          expect(sessionCommandMock).toHaveBeenCalledTimes(1);
        } finally { fixture.restore(); }
      }, 12000,
    );

    it.each(['missing-variant', 'wrong-variant', 'metadata-only', 'empty-text', 'wrong-part-message', 'wrong-part-session', 'synthetic-text', 'ignored-text', 'tool-part'])(
      'rejects native message evidence with %s', async (scenario) => {
        const fixture = setup();
        try {
          sessionMessageMock.mockImplementation(async (args) => {
            const result = nativeMessage(args);
            if (scenario === 'missing-variant') { delete result.data.info.model.variant; result.data.info.variant = 'high'; }
            if (scenario === 'wrong-variant') result.data.info.model.variant = 'low';
            if (scenario === 'metadata-only') result.data.parts = [];
            if (scenario === 'empty-text') result.data.parts[0].text = '  ';
            if (scenario === 'wrong-part-message') result.data.parts[0].messageID = 'msg_other';
            if (scenario === 'wrong-part-session') result.data.parts[0].sessionID = 'ses_other';
            if (scenario === 'synthetic-text') result.data.parts[0].synthetic = true;
            if (scenario === 'ignored-text') result.data.parts[0].ignored = true;
            if (scenario === 'tool-part') result.data.parts[0].type = 'tool';
            return result;
          });
          await fixture.post().expect(409);
          sessionMessageMock.mockImplementation(async (args) => nativeMessage(args));
          await fixture.post().expect(200);
          expect(sessionCommandMock).toHaveBeenCalledTimes(1);
        } finally { fixture.restore(); }
      }, 12000,
    );

    it('does not report metadata-only success before a subsequent command failure', async () => {
      const fixture = setup();
      try {
        sessionMessageMock.mockImplementation(async (args) => {
          const result = nativeMessage(args);
          result.data.parts = [];
          return result;
        });
        sessionCommandMock.mockImplementation(() => new Promise((resolve) => setTimeout(() => resolve({ error: { name: 'PartsWriteFailed' } }), 50)));
        await fixture.post().expect(409);
        expect(sessionMessageMock).toHaveBeenCalled();
        expect((await fixture.store.read(payload.idempotencyKey)).phase).toBe('dispatching');
      } finally { fixture.restore(); }
    });

    it('rejects a fresh notion-loop key without a sender before claim or create effects', async () => {
      const fixture = setup();
      try {
        const claim = vi.spyOn(fixture.store, 'claim');
        const lock = vi.spyOn(fixture.store, 'acquireLock');
        const body = { ...payload, idempotencyKey: 'notion-loop:v1:test-key' };
        await fixture.post(body, null).expect(400);
        expect(claim).not.toHaveBeenCalled();
        expect(lock).not.toHaveBeenCalled();
        expect(fixture.sessions).toHaveLength(0);
        expect(globalThis.fetch).not.toHaveBeenCalled();
        expect(sessionCommandMock).not.toHaveBeenCalled();
        expect(await fixture.store.read(body.idempotencyKey)).toBeNull();
        await fixture.post(body).expect(200);
      } finally { fixture.restore(); }
    });

    it.each([false, true])('preserves lowercase Windows response paths with legacy recovery=%s', async (legacy) => {
      const mixed = 'B:\\dev\\DRE\\Worktrees\\Feature';
      const wire = 'b:\\dev\\dre\\worktrees\\feature';
      const fixture = setup({ validateDirectoryPath: async () => ({ ok: true, directory: mixed }) });
      const body = { ...payload, directory: wire };
      try {
        const initial = await fixture.post(body, legacy ? null : sender).expect(200);
        expect(initial.body).toMatchObject({ directory: wire, requestedDirectory: wire, handoffFromSessionId: legacy ? null : sender });
        const retry = await fixture.post(body, legacy ? null : sender).expect(200);
        expect(retry.body).toMatchObject({ directory: wire, requestedDirectory: wire, handoffFromSessionId: legacy ? null : sender });
        expect(initial.body).not.toHaveProperty('fromSessionID');
        expect((await fixture.store.read(payload.idempotencyKey)).directory).toBe(mixed);
        expect(sessionCommandMock.mock.calls[0][0].directory).toBe(mixed);
        if (legacy) {
          fixture.sessions[0].time.archived = 1;
          const recovery = await fixture.recoveryBody();
          recovery.original = body;
          recovery.recovery.lineageMigration = { fromSessionID: sender, originalSenderEvidenceRef: 'test:original-sender' };
          const result = await fixture.recover(recovery).expect(200);
          expect(result.body).toMatchObject({ directory: wire, requestedDirectory: wire, handoffFromSessionId: sender, lineageSource: 'explicit-migration' });
          expect((await fixture.recover(recovery).expect(200)).body).toMatchObject({ directory: wire, handoffFromSessionId: sender });
          const state = await fixture.store.read(payload.idempotencyKey);
          expect(state.fromSessionID).toBeUndefined();
          expect(state.recovery.fromSessionID).toBe(sender);
        }
      } finally { fixture.restore(); }
    });

    it('bounds an unresolved unarchive without aborting, retaining the lock, or replaying', async () => {
      const fixture = setup();
      try {
        await fixture.post().expect(200);
        fixture.sessions[0].time.archived = 1;
        sessionUpdateMock.mockImplementation(() => new Promise(() => {}));
        const body = await fixture.recoveryBody();
        const first = await fixture.recover(body).expect(409);
        expect(first.body.partialAction).toBe('recovery-unknown');
        expect((await fixture.store.read(payload.idempotencyKey)).recovery.messageID).toMatch(/^msg_/);
        const retry = await fixture.recover(body).expect(409);
        expect(retry.body.partialAction).toBe('recovery-unknown');
        expect(sessionUpdateMock).toHaveBeenCalledTimes(1);
        expect(sessionUpdateMock.mock.calls[0]).toHaveLength(1);
        expect(sessionCommandMock).toHaveBeenCalledTimes(1);
      } finally { fixture.restore(); }
    }, 12000);

    it.each(['missing', 'error', 'rejected', 'duplicate'])('fails closed on %s command discovery', async (scenario) => {
      const fixture = setup();
      try {
        if (scenario === 'missing') commandListMock.mockResolvedValue({ data: [] });
        if (scenario === 'error') commandListMock.mockResolvedValue({ error: {} });
        if (scenario === 'rejected') commandListMock.mockRejectedValue(new Error('offline'));
        if (scenario === 'duplicate') commandListMock.mockResolvedValue({ data: [{ name: 'notion-loop' }, { name: 'notion-loop' }] });
        const response = await fixture.post();
        expect(response.status).toBeGreaterThanOrEqual(400);
        expect(sessionCommandMock).not.toHaveBeenCalled();
        expect(globalThis.fetch.mock.calls.some(([url]) => String(url).includes('prompt_async'))).toBe(false);
      } finally { fixture.restore(); }
    });

    it('rejects changed, missing, malformed and duplicate sender headers, including cached results', async () => {
      const fixture = setup();
      try {
        await fixture.post().expect(200);
        await fixture.post(payload, null).expect(409);
        await fixture.post(payload, 'ses_other').expect(409);
        await fixture.post(payload, `${sender},${sender}`).expect(400);
        await fixture.post(payload, ['ses_one', 'ses_two']).expect(400);
        await fixture.post(payload, 'ses_' + 'x'.repeat(125)).expect(400);
        fixture.sessions.push({ ...fixture.sessions[0], id: 'ses_duplicate' });
        await fixture.post().expect(409);
        expect(sessionCommandMock).toHaveBeenCalledTimes(1);
      } finally { fixture.restore(); }
    });

    it('does not adopt missing historical lineage in normal create or accept archived cached success', async () => {
      const fixture = setup();
      try {
        await fixture.post(payload, null).expect(200);
        await fixture.post().expect(409);
        expect((await fixture.store.read(payload.idempotencyKey)).fromSessionID).toBeUndefined();
        fixture.sessions[0].time.archived = 1;
        await fixture.post(payload, null).expect(409);
        expect(sessionUpdateMock).not.toHaveBeenCalled();
        expect(sessionCommandMock).toHaveBeenCalledTimes(1);
      } finally { fixture.restore(); }
    });

    it('reserves dispatch before command invocation and does not resend after a final-write crash', async () => {
      const fixture = setup();
      const write = fixture.store.write;
      try {
        fixture.store.write = async (state) => {
          if (state.phase === 'dispatched') throw new Error('simulated crash after acceptance');
          return write(state);
        };
        sessionCommandMock.mockImplementation(async ({ messageID }) => {
          expect(await fixture.store.read(payload.idempotencyKey)).toMatchObject({ phase: 'dispatching', messageID });
          return new Promise(() => {});
        });
        await fixture.post().expect(500);
        await fixture.post().expect(200);
        expect(sessionCommandMock).toHaveBeenCalledTimes(1);
      } finally { fixture.restore(); }
    });

    it('consumes a durably reserved command even if the process fails before invocation', async () => {
      const fixture = setup();
      const write = fixture.store.write;
      try {
        fixture.store.write = async (state) => {
          const result = await write(state);
          if (state.phase === 'dispatching') throw new Error('crash after reservation before invocation');
          return result;
        };
        await fixture.post().expect(500);
        await fixture.post().expect(409);
        expect(sessionCommandMock).not.toHaveBeenCalled();
        expect((await fixture.store.read(payload.idempotencyKey)).messageID).toMatch(/^msg_/);
      } finally { fixture.restore(); }
    }, 12000);

    it('checks lineage while the first create is in flight', async () => {
      const fixture = setup();
      let release;
      let started;
      const waiting = new Promise((resolve) => { started = resolve; });
      commandListMock.mockImplementation(() => { started(); return new Promise((resolve) => { release = resolve; }); });
      try {
        const first = fixture.post().then((response) => response);
        await waiting;
        await fixture.post(payload, 'ses_other').expect(409);
        await fixture.post(payload, null).expect(409);
        release({ data: [{ name: 'notion-loop' }] });
        expect((await first).status).toBe(200);
        expect(sessionCommandMock).toHaveBeenCalledTimes(1);
      } finally { fixture.restore(); }
    });

    it('recovers the same archived receiver once and retries only the new message', async () => {
      const fixture = setup();
      try {
        await fixture.post().expect(200);
        const originalMessage = (await fixture.store.read(payload.idempotencyKey)).messageID;
        fixture.sessions[0].time.archived = 1;
        const body = await fixture.recoveryBody();
        const results = await Promise.all([fixture.recover(body), fixture.recover(body)]);
        expect(results.map((response) => response.status).sort()).toEqual([200, 409]);
        const state = await fixture.store.read(payload.idempotencyKey);
        expect(state.recovery.messageID).not.toBe(originalMessage);
        expect(state.recovery.admission).toEqual(body.recovery.admission);
        const retry = await fixture.recover(body).expect(200);
        expect(retry.body.messageID).toBe(state.recovery.messageID);
        expect(sessionCommandMock).toHaveBeenCalledTimes(2);
        expect(sessionUpdateMock).toHaveBeenCalledTimes(1);
        expect(fixture.sessions).toHaveLength(1);
        await fixture.post().expect(409);
      } finally { fixture.restore(); }
    });

    it.each(['busy', 'unknown', 'status-error', 'checkpoint', 'admission', 'fingerprint', 'receiver', 'directory'])(
      'does not mutate recovery on invalid %s', async (scenario) => {
        const fixture = setup();
        try {
          await fixture.post().expect(200);
          fixture.sessions[0].time.archived = 1;
          const body = await fixture.recoveryBody();
          if (scenario === 'busy') sessionStatusMock.mockResolvedValue({ data: { [receiver]: { type: 'busy' } } });
          if (scenario === 'unknown') sessionStatusMock.mockResolvedValue({ data: null });
          if (scenario === 'status-error') sessionStatusMock.mockResolvedValue({ error: {} });
          if (scenario === 'checkpoint') body.recovery.transcriptCheckpoint = 'a'.repeat(64);
          if (scenario === 'admission') delete body.recovery.admission;
          if (scenario === 'fingerprint') body.recovery.requestFingerprint = 'a'.repeat(64);
          if (scenario === 'receiver') body.recovery.sessionId = 'ses_other';
          if (scenario === 'directory') body.original = { ...payload, directory: '/wrong' };
          expect((await fixture.recover(body)).status).toBeGreaterThanOrEqual(400);
          expect(sessionUpdateMock).not.toHaveBeenCalled();
          expect(sessionCommandMock).toHaveBeenCalledTimes(1);
          expect((await fixture.store.read(payload.idempotencyKey)).recovery).toBeUndefined();
        } finally { fixture.restore(); }
      },
    );

    it.each(['reservation', 'unarchive', 'readback', 'dispatch'])('does not repeat a recovery after a %s boundary failure', async (boundary) => {
      const fixture = setup();
      try {
        await fixture.post().expect(200);
        fixture.sessions[0].time.archived = 1;
        const body = await fixture.recoveryBody();
        if (boundary === 'reservation') {
          const write = fixture.store.write;
          fixture.store.write = async (state) => { const result = await write(state); if (state.recovery) throw new Error('crash after reservation'); return result; };
        }
        if (boundary === 'unarchive') sessionUpdateMock.mockRejectedValue(new Error('ambiguous update'));
        if (boundary === 'readback') sessionGetMock.mockResolvedValue({ error: {} });
        if (boundary === 'dispatch') sessionCommandMock.mockRejectedValue(new Error('ambiguous dispatch'));
        expect((await fixture.recover(body)).status).toBeGreaterThanOrEqual(400);
        const commands = sessionCommandMock.mock.calls.length;
        const updates = sessionUpdateMock.mock.calls.length;
        await fixture.recover(body);
        expect(sessionCommandMock).toHaveBeenCalledTimes(commands);
        expect(sessionUpdateMock).toHaveBeenCalledTimes(updates);
      } finally { fixture.restore(); }
    }, 12000);

    it('records explicit legacy lineage migration without rewriting history', async () => {
      const fixture = setup();
      try {
        await fixture.post(payload, null).expect(200);
        fixture.sessions[0].time.archived = 1;
        const body = await fixture.recoveryBody();
        await fixture.recover(body).expect(409);
        body.recovery.lineageMigration = { fromSessionID: sender, originalSenderEvidenceRef: 'test:original-sender-evidence' };
        sessionStatusMock.mockResolvedValue({ data: {} }); // Native OpenCode omits idle sessions.
        await fixture.recover(body).expect(200);
        const state = await fixture.store.read(payload.idempotencyKey);
        expect(state.fromSessionID).toBeUndefined();
        expect(state.recovery.lineageMigration).toEqual(body.recovery.lineageMigration);
        expect(fixture.sessions[0].metadata.openchamber.sessionCreate.fromSessionID).toBeUndefined();
      } finally { fixture.restore(); }
    });
  });

  it('percent-encodes the directory header for non-ASCII checkout paths', async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async () => ({ ok: true, json: async () => ({ id: 'ses_123' }) }));
    try {
      const { app } = createApp();
      await request(app)
        .post('/api/openchamber/sessions')
        .send({ directory: '/home/user/Masaüstü/projeler', title: 'Side task' })
        .expect(200);

      expect(globalThis.fetch).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          headers: expect.objectContaining({
            'x-opencode-directory': encodeURIComponent('/home/user/Masaüstü/projeler'),
          }),
        }),
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('creates a keyed session once, stores no raw prompt in metadata, and reuses its dispatch result', async () => {
    const originalFetch = globalThis.fetch;
    const claims = path.join(claimTestRoot, 'claim-payload-privacy');
    const sessions = [];
    const fetchMock = vi.fn(async (url, options = {}) => {
      const text = String(url);
      if (text.includes('/experimental/session')) return { ok: true, json: async () => ({ data: sessions }) };
      if (text.includes('/prompt_async')) return { ok: true, text: async () => '' };
      if (text.includes('/session/ses_keyed') && options.method === 'GET') return { ok: true, json: async () => sessions[0] };
      if (text.includes('/session/ses_keyed') && options.method === 'PATCH') {
        sessions[0].metadata = JSON.parse(options.body).metadata;
        return { ok: true, json: async () => sessions[0] };
      }
      if (text.includes('/session?directory') && options.method === 'POST') {
        const body = JSON.parse(options.body);
        sessions.push({ id: 'ses_keyed', directory: '/repo/app', metadata: body.metadata });
        return { ok: true, json: async () => ({ id: 'ses_keyed' }) };
      }
      return selectionInputResponse(url);
    });
    globalThis.fetch = fetchMock;
    try {
      const { app } = createApp({}, { claimDirectory: claims });
      const payload = { directory: '/repo/app', title: 'private title', prompt: 'secret prompt', model: 'openai/gpt-5.5', agent: 'build', variant: 'high', idempotencyKey: 'request-1' };
      const first = await request(app).post('/api/openchamber/sessions').send(payload).expect(200);
      const retry = await request(app).post('/api/openchamber/sessions').send(payload).expect(200);

      expect(first.body).toMatchObject({ sessionId: 'ses_keyed', promptDispatched: true });
      expect(retry.body).toMatchObject({ sessionId: 'ses_keyed', reused: true, promptDispatched: true });
      expect(fetchMock.mock.calls.filter(([url, options]) => String(url).includes('/session?directory') && options.method === 'POST')).toHaveLength(1);
      expect(fetchMock.mock.calls.filter(([url]) => String(url).includes('/prompt_async'))).toHaveLength(1);
      expect(sessions[0].metadata.openchamber.sessionCreate).toMatchObject({ version: 2, idempotencyKey: 'request-1', phase: 'created', hasPrompt: true });
      expect(JSON.stringify(sessions[0].metadata)).not.toContain('secret prompt');
      const claim = fs.readFileSync(path.join(claims, fs.readdirSync(claims)[0]), 'utf8');
      expect(claim).not.toContain('secret prompt');
      expect(claim).not.toContain('private title');
      expect(claim).not.toContain('openai/gpt-5.5');
      expect(claim).not.toContain('"agent"');
      expect(claim).not.toContain('"variant"');
      expect(fetchMock.mock.calls.some(([url, options]) => String(url).includes('/session/ses_keyed') && options.method === 'PATCH')).toBe(false);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('creates and reuses a keyed session without a prompt', async () => {
    const originalFetch = globalThis.fetch;
    const sessions = [];
    const fetchMock = vi.fn(async (url, options = {}) => {
      const text = String(url);
      if (text.includes('/experimental/session')) return { ok: true, json: async () => ({ data: sessions }) };
      if (text.includes('/session/ses_keyed_empty') && options.method === 'GET') return { ok: true, json: async () => sessions[0] };
      if (text.includes('/session/ses_keyed_empty') && options.method === 'PATCH') {
        sessions[0].metadata = JSON.parse(options.body).metadata;
        return { ok: true, json: async () => sessions[0] };
      }
      if (text.includes('/session?directory') && options.method === 'POST') {
        const body = JSON.parse(options.body);
        sessions.push({ id: 'ses_keyed_empty', directory: '/repo/app', metadata: body.metadata });
        return { ok: true, json: async () => ({ id: 'ses_keyed_empty' }) };
      }
      return selectionInputResponse(url);
    });
    globalThis.fetch = fetchMock;
    try {
      const { app } = createApp();
      const payload = { directory: '/repo/app', title: 'Keyed', idempotencyKey: 'request-empty' };
      const first = await request(app).post('/api/openchamber/sessions').send(payload).expect(200);
      const retry = await request(app).post('/api/openchamber/sessions').send(payload).expect(200);

      expect(first.body).toMatchObject({ sessionId: 'ses_keyed_empty', promptDispatched: false });
      expect(retry.body).toMatchObject({ sessionId: 'ses_keyed_empty', reused: true, promptDispatched: false });
      expect(fetchMock.mock.calls.filter(([url, options]) => String(url).includes('/session?directory') && options.method === 'POST')).toHaveLength(1);
      expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/prompt_async'))).toBe(false);
      expect(sessions[0].metadata.openchamber.sessionCreate).toMatchObject({ phase: 'created', hasPrompt: false });
      expect(fetchMock.mock.calls.filter(([url]) => String(url).includes('/experimental/session')).map(([url]) => String(url)))
        .toEqual(expect.arrayContaining(['http://opencode.test/experimental/session?limit=10000&roots=true&archived=true']));
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('coalesces concurrent keyed requests and rejects a changed fingerprint', async () => {
    const originalFetch = globalThis.fetch;
    let releaseCreate;
    const created = new Promise((resolve) => { releaseCreate = resolve; });
    const sessions = [];
    const fetchMock = vi.fn(async (url, options = {}) => {
      const text = String(url);
      if (text.includes('/experimental/session')) return { ok: true, headers: new Headers(), json: async () => ({ data: sessions }) };
      if (text.includes('/session?directory') && options.method === 'POST') {
        await created;
        sessions.push({
          id: 'ses_concurrent',
          directory: '/repo/app',
          metadata: JSON.parse(options.body).metadata,
        });
        return { ok: true, json: async () => ({ id: 'ses_concurrent' }) };
      }
      if (text.includes('/session/ses_concurrent') && options.method === 'GET') return { ok: true, json: async () => sessions[0] };
      if (text.includes('/session/ses_concurrent') && options.method === 'PATCH') return { ok: true, json: async () => ({}) };
      if (text.includes('/prompt_async')) return { ok: true, text: async () => '' };
      return selectionInputResponse(url);
    });
    globalThis.fetch = fetchMock;
    try {
      const { app } = createApp();
      const body = { directory: '/repo/app', prompt: 'Run', model: 'openai/gpt-5.5', idempotencyKey: 'same-key' };
      const one = request(app).post('/api/openchamber/sessions').send(body).then((response) => response);
      const two = request(app).post('/api/openchamber/sessions').send(body).then((response) => response);
      await new Promise((resolve) => setTimeout(resolve, 0));
      const changed = await request(app).post('/api/openchamber/sessions').send({ ...body, prompt: 'Different' }).expect(409);
      expect(changed.body.error).toMatch(/idempotency/i);
      releaseCreate();
      await Promise.all([one, two]);
      expect(fetchMock.mock.calls.filter(([url, options]) => String(url).includes('/session?directory') && options.method === 'POST')).toHaveLength(1);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('shares a durable keyed claim across service instances and restarts', async () => {
    const originalFetch = globalThis.fetch;
    const claims = path.join(claimTestRoot, 'shared-service-claim');
    const sessions = [];
    const fetchMock = vi.fn(async (url, options = {}) => {
      const text = String(url);
      if (text.includes('/experimental/session')) return { ok: true, json: async () => ({ data: sessions }) };
      if (text.includes('/prompt_async')) return { ok: true, text: async () => '' };
      if (text.includes('/session?directory') && options.method === 'POST') {
        const body = JSON.parse(options.body);
        sessions.push({ id: 'ses_shared', directory: body.directory, metadata: body.metadata });
        return { ok: true, json: async () => ({ id: 'ses_shared' }) };
      }
      return selectionInputResponse(url);
    });
    globalThis.fetch = fetchMock;
    try {
      const payload = { directory: '/repo/app', prompt: 'Run', model: 'openai/gpt-5.5', idempotencyKey: 'shared-key' };
      const first = await request(createApp({}, { claimDirectory: claims }).app).post('/api/openchamber/sessions').send(payload).expect(200);
      const restarted = await request(createApp({}, { claimDirectory: claims }).app).post('/api/openchamber/sessions').send(payload).expect(200);

      expect(first.body).toMatchObject({ sessionId: 'ses_shared', promptDispatched: true });
      expect(restarted.body).toMatchObject({ sessionId: 'ses_shared', reused: true, promptDispatched: true });
      expect(fetchMock.mock.calls.filter(([url, options]) => String(url).includes('/session?directory') && options.method === 'POST')).toHaveLength(1);
      expect(fetchMock.mock.calls.filter(([url]) => String(url).includes('/prompt_async'))).toHaveLength(1);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('rejects a durable keyed claim from a different directory', async () => {
    const originalFetch = globalThis.fetch;
    const claims = path.join(claimTestRoot, 'different-directory-claim');
    const sessions = [];
    const fetchMock = vi.fn(async (url, options = {}) => {
      const text = String(url);
      if (text.includes('/experimental/session')) return { ok: true, json: async () => ({ data: sessions }) };
      if (text.includes('/session?directory') && options.method === 'POST') {
        const body = JSON.parse(options.body);
        sessions.push({ id: 'ses_directory', directory: body.directory, metadata: body.metadata });
        return { ok: true, json: async () => ({ id: 'ses_directory' }) };
      }
      return selectionInputResponse(url);
    });
    globalThis.fetch = fetchMock;
    try {
      await request(createApp({}, { claimDirectory: claims }).app)
        .post('/api/openchamber/sessions').send({ directory: '/repo/one', idempotencyKey: 'directory-key' }).expect(200);
      await request(createApp({}, { claimDirectory: claims }).app)
        .post('/api/openchamber/sessions').send({ directory: '/repo/two', idempotencyKey: 'directory-key' }).expect(409, { error: 'Idempotency key was already used for a different request' });
      expect(fetchMock.mock.calls.filter(([url, options]) => String(url).includes('/session?directory') && options.method === 'POST')).toHaveLength(1);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('dispatches a successful keyed create without waiting for global-list visibility', async () => {
    const originalFetch = globalThis.fetch;
    const claims = path.join(claimTestRoot, 'ambiguous-visibility-claim');
    const fetchMock = vi.fn(async (url, options = {}) => {
      if (String(url).includes('/experimental/session')) return { ok: true, json: async () => ({ data: [] }) };
      if (String(url).includes('/session?directory') && options.method === 'POST') return { ok: true, json: async () => ({ id: 'ses_hidden' }) };
      if (String(url).includes('/prompt_async')) return { ok: true, text: async () => '' };
      return selectionInputResponse(url);
    });
    globalThis.fetch = fetchMock;
    try {
      const payload = { directory: '/repo/app', prompt: 'Run', model: 'openai/gpt-5.5', idempotencyKey: 'hidden-key' };
      const first = await request(createApp({}, { claimDirectory: claims }).app).post('/api/openchamber/sessions').send(payload).expect(200);

      expect(first.body).toMatchObject({ sessionId: 'ses_hidden', promptDispatched: true });
      expect(fetchMock.mock.calls.filter(([url, options]) => String(url).includes('/session?directory') && options.method === 'POST')).toHaveLength(1);
      expect(fetchMock.mock.calls.filter(([url]) => String(url).includes('/prompt_async'))).toHaveLength(1);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('recovers a delayed visible ambiguous create for the same service without creating or dispatching twice', async () => {
    const originalFetch = globalThis.fetch;
    const claims = path.join(claimTestRoot, 'delayed-visible-recovery');
    const sessions = [];
    let metadata;
    const fetchMock = vi.fn(async (url, options = {}) => {
      const text = String(url);
      if (text.includes('/experimental/session')) return { ok: true, json: async () => ({ data: sessions }) };
      if (text.includes('/session?directory') && options.method === 'POST') {
        metadata = JSON.parse(options.body).metadata;
        throw new Error('connection dropped after create');
      }
      if (text.includes('/prompt_async')) return { ok: true, text: async () => '' };
      return selectionInputResponse(url);
    });
    globalThis.fetch = fetchMock;
    try {
      const payload = { directory: '/repo/app', prompt: 'Run', model: 'openai/gpt-5.5', idempotencyKey: 'delayed-key' };
      const { app } = createApp({ serviceInstanceId: 'same-service' }, { claimDirectory: claims });
      await request(app).post('/api/openchamber/sessions').send(payload).expect(409);
      sessions.push({ id: 'ses_delayed', directory: '/repo/app', metadata });
      const recovered = await request(app).post('/api/openchamber/sessions').send(payload).expect(200);

      expect(recovered.body).toMatchObject({ sessionId: 'ses_delayed', promptDispatched: true });
      expect(fetchMock.mock.calls.filter(([url, options]) => String(url).includes('/session?directory') && options.method === 'POST')).toHaveLength(1);
      expect(fetchMock.mock.calls.filter(([url]) => String(url).includes('/prompt_async'))).toHaveLength(1);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('does not let a second live service create or dispatch claimed, creating, or created claims', async () => {
    const originalFetch = globalThis.fetch;
    const fetchMock = vi.fn(async (url) => selectionInputResponse(url));
    globalThis.fetch = fetchMock;
    try {
      const key = 'live-owner-key';
      const directory = '/repo/app';
      const fingerprint = createHash('sha256').update(JSON.stringify({
        directory, title: null, prompt: 'Run', model: 'openai/gpt-5.5', agent: null, variant: null, goal: false, goalTokenBudget: null,
      })).digest('hex');
      for (const phase of ['claimed', 'creating', 'created']) {
        const claims = path.join(claimTestRoot, `live-owner-${phase}`);
        fs.mkdirSync(claims, { recursive: true });
        fs.writeFileSync(path.join(claims, `${createHash('sha256').update(key).digest('hex')}.json`), JSON.stringify({
          version: 2,
          key,
          fingerprint,
          directory,
          ownerInstanceId: 'owner-service',
          ownerPid: 12345,
          phase,
          ...(phase === 'created' ? { sessionID: 'ses_owned' } : {}),
          createdAt: 1,
          updatedAt: 1,
        }));
        await request(createApp({ serviceInstanceId: `other-${phase}`, isOwnerProcessAlive: () => true }, { claimDirectory: claims }).app)
          .post('/api/openchamber/sessions').send({ directory, prompt: 'Run', model: 'openai/gpt-5.5', idempotencyKey: key }).expect(409);
      }
      expect(fetchMock.mock.calls.some(([url, options]) => String(url).includes('/session?directory') && options.method === 'POST')).toBe(false);
      expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/prompt_async'))).toBe(false);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('blocks another service while a live keyed request lock exists', async () => {
    const originalFetch = globalThis.fetch;
    const claims = path.join(claimTestRoot, 'live-request-lock');
    const key = 'live-lock-key';
    fs.mkdirSync(claims, { recursive: true });
    fs.writeFileSync(path.join(claims, `${createHash('sha256').update(key).digest('hex')}.lock.json`), JSON.stringify({
      token: 'live-token', ownerInstanceId: 'live-service', ownerPid: process.pid, createdAt: 1, updatedAt: 1,
    }));
    const fetchMock = vi.fn(async (url) => selectionInputResponse(url));
    globalThis.fetch = fetchMock;
    try {
      const response = await request(createApp({ serviceInstanceId: 'other-service' }, { claimDirectory: claims }).app)
        .post('/api/openchamber/sessions').send({ directory: '/repo/app', prompt: 'Run', model: 'openai/gpt-5.5', idempotencyKey: key }).expect(409);

      expect(response.body).toMatchObject({ partial: true, partialAction: 'keyed-session-pending' });
      expect(fetchMock.mock.calls.some(([url, options]) => String(url).includes('/session?directory') && options.method === 'POST')).toBe(false);
      expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/prompt_async'))).toBe(false);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('atomically takes over a dead claimed state and creates exactly one session', async () => {
    const originalFetch = globalThis.fetch;
    const claims = path.join(claimTestRoot, 'dead-claimed-takeover');
    const key = 'dead-claimed-key';
    const directory = '/repo/app';
    const fingerprint = createHash('sha256').update(JSON.stringify({
      directory, title: null, prompt: 'Run', model: 'openai/gpt-5.5', agent: null, variant: null, goal: false, goalTokenBudget: null,
    })).digest('hex');
    fs.mkdirSync(claims, { recursive: true });
    fs.writeFileSync(path.join(claims, `${createHash('sha256').update(key).digest('hex')}.json`), JSON.stringify({
      version: 2, key, fingerprint, directory, ownerInstanceId: 'dead-service', ownerPid: 12345, phase: 'claimed', createdAt: 1, updatedAt: 1,
    }));
    const sessions = [];
    let releaseCreate;
    const createStarted = new Promise((resolve) => { releaseCreate = resolve; });
    let notifyCreateStarted;
    const createIsBlocked = new Promise((resolve) => { notifyCreateStarted = resolve; });
    const fetchMock = vi.fn(async (url, options = {}) => {
      const text = String(url);
      if (text.includes('/experimental/session')) return { ok: true, json: async () => ({ data: sessions }) };
      if (text.includes('/session?directory') && options.method === 'POST') {
        notifyCreateStarted();
        await createStarted;
        const metadata = JSON.parse(options.body).metadata;
        sessions.push({ id: 'ses_claimed', directory, metadata });
        return { ok: true, json: async () => ({ id: 'ses_claimed' }) };
      }
      if (text.includes('/prompt_async')) return { ok: true, text: async () => '' };
      return selectionInputResponse(url);
    });
    globalThis.fetch = fetchMock;
    try {
      const payload = { directory, prompt: 'Run', model: 'openai/gpt-5.5', idempotencyKey: key };
      const first = request(createApp({ serviceInstanceId: 'takeover-one', isOwnerProcessAlive: () => false }, { claimDirectory: claims }).app)
        .post('/api/openchamber/sessions').send(payload).then((response) => response);
      await createIsBlocked;
      const second = await request(createApp({ serviceInstanceId: 'takeover-two', isOwnerProcessAlive: () => false }, { claimDirectory: claims }).app)
        .post('/api/openchamber/sessions').send(payload).expect(409);
      releaseCreate();
      const firstResponse = await first;

      expect(firstResponse.status).toBe(200);
      expect(firstResponse.body).toMatchObject({ sessionId: 'ses_claimed', promptDispatched: true });
      expect(second.body).toMatchObject({ partialAction: 'keyed-session-pending' });
      expect(fetchMock.mock.calls.filter(([url, options]) => String(url).includes('/session?directory') && options.method === 'POST')).toHaveLength(1);
      expect(fetchMock.mock.calls.filter(([url]) => String(url).includes('/prompt_async'))).toHaveLength(1);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('allows one winner to remove a stale keyed request lock', async () => {
    const originalFetch = globalThis.fetch;
    const claims = path.join(claimTestRoot, 'stale-request-lock');
    const key = 'stale-lock-key';
    fs.mkdirSync(claims, { recursive: true });
    fs.writeFileSync(path.join(claims, `${createHash('sha256').update(key).digest('hex')}.lock.json`), JSON.stringify({
      token: 'stale-token', ownerInstanceId: 'dead-service', ownerPid: 12345, createdAt: 1, updatedAt: 1,
    }));
    let releaseCreate;
    const createStarted = new Promise((resolve) => { releaseCreate = resolve; });
    let notifyCreateStarted;
    const createIsBlocked = new Promise((resolve) => { notifyCreateStarted = resolve; });
    const fetchMock = vi.fn(async (url, options = {}) => {
      const text = String(url);
      if (text.includes('/experimental/session')) return { ok: true, json: async () => ({ data: [] }) };
      if (text.includes('/session?directory') && options.method === 'POST') {
        notifyCreateStarted();
        await createStarted;
        return { ok: true, json: async () => ({ id: 'ses_stale_lock' }) };
      }
      if (text.includes('/prompt_async')) return { ok: true, text: async () => '' };
      return selectionInputResponse(url);
    });
    globalThis.fetch = fetchMock;
    try {
      const payload = { directory: '/repo/app', prompt: 'Run', model: 'openai/gpt-5.5', idempotencyKey: key };
      const first = request(createApp({ serviceInstanceId: 'stale-one', isOwnerProcessAlive: () => false }, { claimDirectory: claims }).app)
        .post('/api/openchamber/sessions').send(payload).then((response) => response);
      await createIsBlocked;
      await request(createApp({ serviceInstanceId: 'stale-two', isOwnerProcessAlive: () => false }, { claimDirectory: claims }).app)
        .post('/api/openchamber/sessions').send(payload).expect(409);
      releaseCreate();
      expect((await first).status).toBe(200);

      expect(fetchMock.mock.calls.filter(([url, options]) => String(url).includes('/session?directory') && options.method === 'POST')).toHaveLength(1);
      expect(fs.existsSync(path.join(claims, `${createHash('sha256').update(key).digest('hex')}.lock.json`))).toBe(false);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('serializes simultaneous stale-lock takeovers without deleting the winner lock', async () => {
    const originalFetch = globalThis.fetch;
    const claims = path.join(claimTestRoot, 'simultaneous-stale-lock-takeover');
    const key = 'simultaneous-stale-lock-key';
    const primary = path.join(claims, `${createHash('sha256').update(key).digest('hex')}.lock.json`);
    fs.mkdirSync(claims, { recursive: true });
    fs.writeFileSync(primary, JSON.stringify({
      token: 'stale-token', ownerInstanceId: 'dead-service', ownerPid: 12345, createdAt: 1, updatedAt: 1,
    }));
    let notifyStaleReads;
    const staleReadsObserved = new Promise((resolve) => { notifyStaleReads = resolve; });
    let releaseStaleReads;
    const staleReadsReleased = new Promise((resolve) => { releaseStaleReads = resolve; });
    let staleReads = 0;
    const primaryUnlinks = [];
    const fsPromises = {
      mkdir: (...args) => fs.promises.mkdir(...args),
      writeFile: (...args) => fs.promises.writeFile(...args),
      rename: (...args) => fs.promises.rename(...args),
      unlink: async (target, ...args) => {
        if (target === primary) primaryUnlinks.push(target);
        return fs.promises.unlink(target, ...args);
      },
      readFile: async (target, ...args) => {
        const value = await fs.promises.readFile(target, ...args);
        if (target === primary && ++staleReads <= 2) {
          if (staleReads === 2) notifyStaleReads();
          await staleReadsReleased;
        }
        return value;
      },
    };
    const claimStore = createSessionCreateClaimStore({ directory: claims, fsPromises });
    let releaseCreate;
    const createStarted = new Promise((resolve) => { releaseCreate = resolve; });
    let notifyCreateStarted;
    const createIsBlocked = new Promise((resolve) => { notifyCreateStarted = resolve; });
    const fetchMock = vi.fn(async (url, options = {}) => {
      const text = String(url);
      if (text.includes('/experimental/session')) return { ok: true, json: async () => ({ data: [] }) };
      if (text.includes('/session?directory') && options.method === 'POST') {
        notifyCreateStarted();
        await createStarted;
        return { ok: true, json: async () => ({ id: 'ses_simultaneous_stale_lock' }) };
      }
      if (text.includes('/prompt_async')) return { ok: true, text: async () => '' };
      return selectionInputResponse(url);
    });
    globalThis.fetch = fetchMock;
    try {
      const payload = { directory: '/repo/app', prompt: 'Run', model: 'openai/gpt-5.5', idempotencyKey: key };
      const first = request(createApp({ serviceInstanceId: 'takeover-one', isOwnerProcessAlive: () => false, sessionCreateClaimStore: claimStore }, { claimDirectory: claims }).app)
        .post('/api/openchamber/sessions').send(payload).then((response) => response);
      const second = request(createApp({ serviceInstanceId: 'takeover-two', isOwnerProcessAlive: () => false, sessionCreateClaimStore: claimStore }, { claimDirectory: claims }).app)
        .post('/api/openchamber/sessions').send(payload).then((response) => response);
      await staleReadsObserved;
      releaseStaleReads();
      await createIsBlocked;

      expect(JSON.parse(fs.readFileSync(primary, 'utf8')).token).not.toBe('stale-token');
      expect(primaryUnlinks).toEqual([primary]);

      releaseCreate();
      const responses = await Promise.all([first, second]);
      expect(responses.map((response) => response.status).sort()).toEqual([200, 409]);
      expect(fetchMock.mock.calls.filter(([url, options]) => String(url).includes('/session?directory') && options.method === 'POST')).toHaveLength(1);
      expect(fetchMock.mock.calls.filter(([url]) => String(url).includes('/prompt_async'))).toHaveLength(1);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('dispatches at most once for concurrent dead-owner created claim takeovers', async () => {
    const originalFetch = globalThis.fetch;
    const claims = path.join(claimTestRoot, 'dead-created-dispatch-takeover');
    const key = 'dead-created-key';
    const directory = '/repo/app';
    const fingerprint = createHash('sha256').update(JSON.stringify({
      directory, title: null, prompt: 'Run', model: 'openai/gpt-5.5', agent: null, variant: null, goal: false, goalTokenBudget: null,
    })).digest('hex');
    fs.mkdirSync(claims, { recursive: true });
    fs.writeFileSync(path.join(claims, `${createHash('sha256').update(key).digest('hex')}.json`), JSON.stringify({
      version: 2, key, fingerprint, directory, ownerInstanceId: 'dead-service', ownerPid: 12345, phase: 'created', sessionID: 'ses_created', createdAt: 1, updatedAt: 1,
    }));
    const sessions = [{
      id: 'ses_created', directory,
      metadata: { openchamber: { sessionCreate: { version: 2, idempotencyKey: key, requestFingerprint: fingerprint, phase: 'created', hasPrompt: true } } },
    }];
    let releaseDispatch;
    const dispatchStarted = new Promise((resolve) => { releaseDispatch = resolve; });
    let notifyDispatchStarted;
    const dispatchIsBlocked = new Promise((resolve) => { notifyDispatchStarted = resolve; });
    const fetchMock = vi.fn(async (url) => {
      const text = String(url);
      if (text.includes('/experimental/session')) return { ok: true, json: async () => ({ data: sessions }) };
      if (text.includes('/prompt_async')) {
        notifyDispatchStarted();
        await dispatchStarted;
        return { ok: true, text: async () => '' };
      }
      return selectionInputResponse(url);
    });
    globalThis.fetch = fetchMock;
    try {
      const payload = { directory, prompt: 'Run', model: 'openai/gpt-5.5', idempotencyKey: key };
      const first = request(createApp({ serviceInstanceId: 'dispatch-one', isOwnerProcessAlive: () => false }, { claimDirectory: claims }).app)
        .post('/api/openchamber/sessions').send(payload).then((response) => response);
      await dispatchIsBlocked;
      await request(createApp({ serviceInstanceId: 'dispatch-two', isOwnerProcessAlive: () => false }, { claimDirectory: claims }).app)
        .post('/api/openchamber/sessions').send(payload).expect(409);
      releaseDispatch();
      expect((await first).status).toBe(200);

      expect(fetchMock.mock.calls.filter(([url]) => String(url).includes('/prompt_async'))).toHaveLength(1);
      expect(fetchMock.mock.calls.some(([url, options]) => String(url).includes('/session?directory') && options.method === 'POST')).toBe(false);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('lets a dead owner recover exactly one globally visible creating claim', async () => {
    const originalFetch = globalThis.fetch;
    const claims = path.join(claimTestRoot, 'dead-owner-recovery');
    const key = 'dead-owner-key';
    const directory = '/repo/app';
    const fingerprint = createHash('sha256').update(JSON.stringify({
      directory, title: null, prompt: 'Run', model: 'openai/gpt-5.5', agent: null, variant: null, goal: false, goalTokenBudget: null,
    })).digest('hex');
    fs.mkdirSync(claims, { recursive: true });
    fs.writeFileSync(path.join(claims, `${createHash('sha256').update(key).digest('hex')}.json`), JSON.stringify({
      version: 2,
      key,
      fingerprint,
      directory,
      ownerInstanceId: 'dead-service',
      ownerPid: 12345,
      phase: 'creating',
      createdAt: 1,
      updatedAt: 1,
    }));
    const sessions = [{
      id: 'ses_recovered',
      directory,
      metadata: { openchamber: { sessionCreate: { version: 2, idempotencyKey: key, requestFingerprint: fingerprint, phase: 'created', hasPrompt: true } } },
    }];
    const fetchMock = vi.fn(async (url, options = {}) => {
      const text = String(url);
      if (text.includes('/experimental/session')) return { ok: true, json: async () => ({ data: sessions }) };
      if (text.includes('/prompt_async')) return { ok: true, text: async () => '' };
      return selectionInputResponse(url);
    });
    globalThis.fetch = fetchMock;
    try {
      const response = await request(createApp({ serviceInstanceId: 'recovery-service', isOwnerProcessAlive: () => false }, { claimDirectory: claims }).app)
        .post('/api/openchamber/sessions').send({ directory, prompt: 'Run', model: 'openai/gpt-5.5', idempotencyKey: key }).expect(200);

      expect(response.body).toMatchObject({ sessionId: 'ses_recovered', promptDispatched: true });
      expect(fetchMock.mock.calls.some(([url, options]) => String(url).includes('/session?directory') && options.method === 'POST')).toBe(false);
      expect(fetchMock.mock.calls.filter(([url]) => String(url).includes('/prompt_async'))).toHaveLength(1);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('fails closed without dispatching duplicate, dispatching, or ambiguous keyed creations', async () => {
    const originalFetch = globalThis.fetch;
    const tagged = (id, phase) => ({ id, directory: '/repo/app', metadata: { openchamber: { sessionCreate: { version: 1, idempotencyKey: 'key', requestFingerprint: 'different', phase } } } });
    const fetchMock = vi.fn(async (url) => {
      if (String(url).includes('/experimental/session')) return { ok: true, json: async () => ({ data: [tagged('ses_a', 'dispatching'), tagged('ses_b', 'dispatching')] }) };
      return selectionInputResponse(url);
    });
    globalThis.fetch = fetchMock;
    try {
      const { app } = createApp();
      await request(app).post('/api/openchamber/sessions').send({ directory: '/repo/app', prompt: 'Run', model: 'openai/gpt-5.5', idempotencyKey: 'key' }).expect(409);
      expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/prompt_async'))).toBe(false);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('fails closed on a paginated keyed-session lookup without creating or dispatching', async () => {
    const originalFetch = globalThis.fetch;
    const fetchMock = vi.fn(async (url) => {
      if (String(url).includes('/experimental/session')) {
        return { ok: true, headers: new Headers({ 'x-next-cursor': 'next-page' }), json: async () => ({ data: [] }) };
      }
      return selectionInputResponse(url);
    });
    globalThis.fetch = fetchMock;
    try {
      const { app } = createApp();
      await request(app).post('/api/openchamber/sessions')
        .send({ directory: '/repo/app', prompt: 'Run', model: 'openai/gpt-5.5', idempotencyKey: 'cursor-key' })
        .expect(500, { error: 'Unable to prove keyed session uniqueness' });

      expect(fetchMock.mock.calls.some(([url, options]) => String(url).includes('/session?directory') && options.method === 'POST')).toBe(false);
      expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/prompt_async'))).toBe(false);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('never replays a keyed dispatch-unknown claim', async () => {
    const originalFetch = globalThis.fetch;
    const sessions = [];
    let rejectDispatch = true;
    const fetchMock = vi.fn(async (url, options = {}) => {
      const text = String(url);
      if (text.includes('/experimental/session')) return { ok: true, json: async () => ({ data: sessions }) };
      if (text.includes('/prompt_async')) return rejectDispatch
        ? { ok: false, status: 500, text: async () => 'dispatch failed' }
        : { ok: true, text: async () => '' };
      if (text.includes('/session/ses_phase') && options.method === 'GET') return { ok: true, json: async () => sessions[0] };
      if (text.includes('/session/ses_phase') && options.method === 'PATCH') {
        sessions[0].metadata = JSON.parse(options.body).metadata;
        return { ok: true, json: async () => sessions[0] };
      }
      if (text.includes('/session?directory') && options.method === 'POST') {
        sessions.push({ id: 'ses_phase', directory: '/repo/app', metadata: JSON.parse(options.body).metadata });
        return { ok: true, json: async () => ({ id: 'ses_phase' }) };
      }
      return selectionInputResponse(url);
    });
    globalThis.fetch = fetchMock;
    try {
      const { app } = createApp();
      const payload = { directory: '/repo/app', prompt: 'Run', model: 'openai/gpt-5.5', idempotencyKey: 'phase-key' };
      await request(app).post('/api/openchamber/sessions').send(payload).expect(500);
      const promptCalls = () => fetchMock.mock.calls.filter(([url]) => String(url).includes('/prompt_async')).length;
      rejectDispatch = false;
      const response = await request(app).post('/api/openchamber/sessions').send(payload).expect(409);
      expect(response.body).toMatchObject({ partial: true, sessionId: 'ses_phase', directory: '/repo/app' });
      expect(promptCalls()).toBe(1);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('does not PATCH keyed metadata after creation', async () => {
    const originalFetch = globalThis.fetch;
    const sessions = [];
    let metadataPatches = 0;
    const fetchMock = vi.fn(async (url, options = {}) => {
      const text = String(url);
      if (text.includes('/experimental/session')) return { ok: true, json: async () => ({ data: sessions }) };
      if (text.includes('/prompt_async')) return { ok: true, text: async () => '' };
      if (text.includes('/session/ses_metadata') && options.method === 'GET') return { ok: true, json: async () => sessions[0] };
      if (text.includes('/session/ses_metadata') && options.method === 'PATCH') {
        metadataPatches += 1;
        if (metadataPatches === 2) return { ok: false, status: 500, json: async () => ({}) };
        sessions[0].metadata = JSON.parse(options.body).metadata;
        return { ok: true, json: async () => sessions[0] };
      }
      if (text.includes('/session?directory') && options.method === 'POST') {
        const body = JSON.parse(options.body);
        sessions.push({ id: 'ses_metadata', directory: '/repo/app', metadata: body.metadata });
        return { ok: true, json: async () => ({ id: 'ses_metadata' }) };
      }
      return selectionInputResponse(url);
    });
    globalThis.fetch = fetchMock;
    try {
      const { app } = createApp();
      const payload = { directory: '/repo/app', prompt: 'Run', model: 'openai/gpt-5.5', idempotencyKey: 'metadata-key' };
      const first = await request(app).post('/api/openchamber/sessions').send(payload).expect(200);
      const retry = await request(app).post('/api/openchamber/sessions').send(payload).expect(200);

      expect(first.body).toMatchObject({ sessionId: 'ses_metadata', promptDispatched: true });
      expect(retry.body).toMatchObject({ sessionId: 'ses_metadata', reused: true, promptDispatched: true });
      expect(fetchMock.mock.calls.filter(([url]) => String(url).includes('/prompt_async'))).toHaveLength(1);
      expect(fetchMock.mock.calls.filter(([url, options]) => String(url).includes('/session?directory') && options.method === 'POST')).toHaveLength(1);
      expect(metadataPatches).toBe(0);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('returns a dispatched keyed session without selection discovery', async () => {
    const originalFetch = globalThis.fetch;
    const sessions = [];
    let rejectSelectionLookup = false;
    const fetchMock = vi.fn(async (url, options = {}) => {
      const text = String(url);
      if (text.includes('/experimental/session')) return { ok: true, json: async () => ({ data: sessions }) };
      if (text.includes('/prompt_async')) return { ok: true, text: async () => '' };
      if (text.includes('/session/ses_dispatched') && options.method === 'GET') return { ok: true, json: async () => sessions[0] };
      if (text.includes('/session/ses_dispatched') && options.method === 'PATCH') {
        sessions[0].metadata = JSON.parse(options.body).metadata;
        return { ok: true, json: async () => sessions[0] };
      }
      if (text.includes('/session?directory') && options.method === 'POST') {
        const body = JSON.parse(options.body);
        sessions.push({ id: 'ses_dispatched', directory: '/repo/app', metadata: body.metadata });
        return { ok: true, json: async () => ({ id: 'ses_dispatched' }) };
      }
      if (rejectSelectionLookup && (text.includes('/config/providers') || text.includes('/agent'))) {
        return { ok: false, status: 503, json: async () => ({}) };
      }
      return selectionInputResponse(url);
    });
    globalThis.fetch = fetchMock;
    try {
      const { app } = createApp();
      const payload = { directory: '/repo/app', prompt: 'Run', model: 'openai/gpt-5.5', idempotencyKey: 'dispatched-key' };
      await request(app).post('/api/openchamber/sessions').send(payload).expect(200);
      const selectionCalls = fetchMock.mock.calls.length;
      rejectSelectionLookup = true;
      const retry = await request(app).post('/api/openchamber/sessions').send(payload).expect(200);

      expect(retry.body).toMatchObject({ sessionId: 'ses_dispatched', reused: true, promptDispatched: true });
      expect(fetchMock.mock.calls.slice(selectionCalls).some(([url]) => String(url).includes('/config/providers') || String(url).includes('/agent'))).toBe(false);
      expect(fetchMock.mock.calls.filter(([url]) => String(url).includes('/prompt_async'))).toHaveLength(1);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('fails closed when an ambiguous keyed create reconciles to an archived session', async () => {
    const originalFetch = globalThis.fetch;
    let listCalls = 0;
    let fingerprint = '';
    const fetchMock = vi.fn(async (url, options = {}) => {
      const text = String(url);
      if (text.includes('/experimental/session')) {
        listCalls += 1;
        const sessions = listCalls === 1 ? [] : [{
          id: 'ses_recovered',
          directory: '/repo/app',
          time: { archived: 1 },
          metadata: {
            openchamber: {
              sessionCreate: {
                version: 1,
                idempotencyKey: 'recover',
                requestFingerprint: fingerprint,
                phase: 'dispatched',
                dispatchResult: { promptDispatched: false, dispatchedAsCommand: false },
              },
            },
          },
        }];
        return { ok: true, json: async () => ({ data: sessions }) };
      }
      if (text.includes('/session?directory') && options.method === 'POST') {
        fingerprint = JSON.parse(options.body).metadata.openchamber.sessionCreate.requestFingerprint;
        throw new Error('connection dropped');
      }
      return selectionInputResponse(url);
    });
    globalThis.fetch = fetchMock;
    try {
      const { app } = createApp();
      const response = await request(app).post('/api/openchamber/sessions').send({ directory: '/repo/app', idempotencyKey: 'recover' }).expect(409);
      expect(response.body).toMatchObject({ partial: true, sessionId: 'ses_recovered', directory: '/repo/app' });
      expect(fetchMock.mock.calls.filter(([url, options]) => String(url).includes('/session?directory') && options.method === 'POST')).toHaveLength(1);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('parses JSON body without global middleware', async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async () => ({ ok: true, json: async () => ({ id: 'ses_123' }) }));
    try {
      const { app } = createApp({}, { globalJson: false });
      const response = await request(app)
        .post('/api/openchamber/sessions')
        .send({ directory: '/repo/app' })
        .expect(200);

      expect(response.body.sessionId).toBe('ses_123');
      expect(response.body.directory).toBe('/repo/app');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('emits a session-created event after creating a session', async () => {
    const originalFetch = globalThis.fetch;
    const emitSessionCreatedEvent = vi.fn();
    globalThis.fetch = vi.fn(async () => ({ ok: true, json: async () => ({ id: 'ses_123' }) }));
    try {
      const { app } = createApp({ emitSessionCreatedEvent });
      await request(app)
        .post('/api/openchamber/sessions')
        .send({ directory: '/repo/app', title: 'Side task' })
        .expect(200);

      expect(emitSessionCreatedEvent).toHaveBeenCalledWith(expect.objectContaining({
        sessionID: 'ses_123',
        directory: '/repo/app',
        title: 'Side task',
        promptDispatched: false,
        dispatchedAsCommand: false,
      }));
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('resolves default model and agent when prompt omits them', async () => {
    const originalFetch = globalThis.fetch;
    const fetchMock = vi.fn(async (url) => {
      const text = String(url);
      if (text.includes('/prompt_async')) {
        return { ok: true, text: async () => '' };
      }
      if (text.includes('/config/providers')) {
        return { ok: true, json: async () => ({ providers: [{ id: 'openai', models: { 'gpt-5.5': { id: 'gpt-5.5' } } }] }) };
      }
      if (text.includes('/agent')) {
        return { ok: true, json: async () => [{ name: 'build', mode: 'primary' }] };
      }
      if (text.includes('/config')) {
        return { ok: true, json: async () => ({}) };
      }
      return { ok: true, json: async () => ({ id: 'ses_123' }) };
    });
    globalThis.fetch = fetchMock;
    const { app } = createApp({
      readSettingsFromDiskMigrated: async () => ({
        defaultModel: 'openai/gpt-5.5',
        defaultAgent: 'build',
        projects: [{ id: 'proj_1', path: '/repo/app' }],
      }),
    });
    try {
      const response = await request(app)
        .post('/api/openchamber/sessions')
        .send({ directory: '/repo/app', prompt: 'Run this' })
        .expect(200);

      expect(response.body.model).toEqual({ providerID: 'openai', modelID: 'gpt-5.5' });
      expect(response.body.agent).toBe('build');
      expect(fetchMock).toHaveBeenCalledWith(
        'http://opencode.test/config/providers?directory=%2Frepo%2Fapp',
        expect.any(Object),
      );
      const promptCall = fetchMock.mock.calls.find(([url]) => String(url).includes('/prompt_async'));
      expect(JSON.parse(promptCall?.[1]?.body)).toMatchObject({
        model: { providerID: 'openai', modelID: 'gpt-5.5' },
        agent: 'build',
      });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('lets the routing hook replace an Auto default before the prompt leaves', async () => {
    const originalFetch = globalThis.fetch;
    const fetchMock = vi.fn(async (url) => {
      const text = String(url);
      if (text.includes('/prompt_async')) {
        return { ok: true, text: async () => '' };
      }
      if (text.includes('/config/providers')) {
        return { ok: true, json: async () => ({ providers: [{ id: 'openai', models: { 'gpt-5.5': { id: 'gpt-5.5' } } }] }) };
      }
      if (text.includes('/agent')) {
        return { ok: true, json: async () => [{ name: 'build', mode: 'primary' }] };
      }
      if (text.includes('/config')) {
        return { ok: true, json: async () => ({}) };
      }
      return { ok: true, json: async () => ({ id: 'ses_123' }) };
    });
    globalThis.fetch = fetchMock;
    const seen = [];
    const resolvePromptBody = vi.fn(async (body, target) => {
      seen.push({ model: body.model, target });
      body.model = { providerID: 'openai', modelID: 'gpt-5.5' };
    });
    const { app } = createApp({
      readSettingsFromDiskMigrated: async () => ({
        defaultModel: 'openchamber/auto',
        defaultAgent: 'build',
        projects: [{ id: 'proj_1', path: '/repo/app' }],
      }),
      resolvePromptBody,
    });
    try {
      await request(app)
        .post('/api/openchamber/sessions')
        .send({ directory: '/repo/app', prompt: 'Run this' })
        .expect(200);

      expect(seen).toEqual([{
        model: { providerID: 'openchamber', modelID: 'auto' },
        target: { sessionId: 'ses_123', directory: '/repo/app' },
      }]);
      const promptCall = fetchMock.mock.calls.find(([url]) => String(url).includes('/prompt_async'));
      expect(JSON.parse(promptCall?.[1]?.body).model).toEqual({ providerID: 'openai', modelID: 'gpt-5.5' });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('routes a keyed ordinary Auto prompt once and reuses its dispatch result', async () => {
    const originalFetch = globalThis.fetch;
    const sessions = [];
    const fetchMock = vi.fn(async (url, options = {}) => {
      const text = String(url);
      if (text.includes('/experimental/session')) return { ok: true, json: async () => ({ data: sessions }) };
      if (text.includes('/prompt_async')) return { ok: true, text: async () => '' };
      if (text.includes('/session/ses_auto') && options.method === 'GET') return { ok: true, json: async () => sessions[0] };
      if (text.includes('/session?directory') && options.method === 'POST') {
        const body = JSON.parse(options.body);
        sessions.push({ id: 'ses_auto', directory: '/repo/app', metadata: body.metadata });
        return { ok: true, json: async () => ({ id: 'ses_auto' }) };
      }
      return selectionInputResponse(url);
    });
    globalThis.fetch = fetchMock;
    const resolvePromptBody = vi.fn(async (body) => {
      body.model = { providerID: 'openai', modelID: 'gpt-5.5' };
    });
    const { app } = createApp({
      readSettingsFromDiskMigrated: async () => ({ defaultModel: 'openchamber/auto', defaultAgent: 'build', projects: [{ id: 'proj_1', path: '/repo/app' }] }),
      resolvePromptBody,
    });
    try {
      const payload = { directory: '/repo/app', prompt: 'Run this', idempotencyKey: 'auto-key' };
      await request(app).post('/api/openchamber/sessions').send(payload).expect(200);
      const retry = await request(app).post('/api/openchamber/sessions').send(payload).expect(200);

      expect(retry.body).toMatchObject({ sessionId: 'ses_auto', reused: true, promptDispatched: true });
      expect(resolvePromptBody).toHaveBeenCalledTimes(1);
      const promptCalls = fetchMock.mock.calls.filter(([url]) => String(url).includes('/prompt_async'));
      expect(promptCalls).toHaveLength(1);
      expect(JSON.parse(promptCalls[0][1].body).model).toEqual({ providerID: 'openai', modelID: 'gpt-5.5' });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it.each([
    ['', { projectId: 'proj_1' }],
    ['', { directory: '/repo/app', worktree: { name: 'side-task' } }],
    ['', { directory: '/repo/worktrees/side-task' }],
    ['/ses_existing/send', { directory: '/repo/worktrees/side-task' }],
    ['/ses_existing/fork', { directory: '/repo/worktrees/side-task' }],
  ])('prefers project defaults for %s with %j', async (endpoint, scope) => {
    const originalFetch = globalThis.fetch;
    const fetchMock = vi.fn(async (url) => {
      const text = String(url);
      if (text.includes('/prompt_async')) {
        return { ok: true, text: async () => '' };
      }
      if (text.includes('/config/providers')) {
        return { ok: true, json: async () => ({ providers: [{ id: 'openai', models: { 'gpt-5.5': { id: 'gpt-5.5' } } }] }) };
      }
      if (text.includes('/agent')) {
        return { ok: true, json: async () => [{ name: 'build', mode: 'primary' }, { name: 'plan', mode: 'primary' }] };
      }
      if (text.includes('/config')) {
        return { ok: true, json: async () => ({}) };
      }
      return { ok: true, json: async () => ({ id: 'ses_123' }) };
    });
    globalThis.fetch = fetchMock;
    const { app } = createApp({
      readSettingsFromDiskMigrated: async () => ({
        defaultModel: 'openai/gpt-5.5',
        defaultAgent: 'build',
        projects: [{ id: 'proj_1', path: '/repo/app', defaultAgent: 'plan' }],
      }),
    });
    try {
      const response = await request(app)
        .post(`/api/openchamber/sessions${endpoint}`)
        .send({ ...scope, prompt: 'Run this' })
        .expect(200);

      expect(response.body.agent).toBe('plan');
      const promptCall = fetchMock.mock.calls.find(([url]) => String(url).includes('/prompt_async'));
      expect(JSON.parse(promptCall?.[1]?.body)).toMatchObject({ agent: 'plan' });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('dispatches an initial prompt when model is provided', async () => {
    const originalFetch = globalThis.fetch;
    const fetchMock = vi.fn(async (url) => {
      if (String(url).includes('/prompt_async')) {
        return { ok: true, text: async () => '' };
      }
      return { ok: true, json: async () => ({ id: 'ses_123' }) };
    });
    globalThis.fetch = fetchMock;
    try {
      const { app } = createApp();
      const response = await request(app)
        .post('/api/openchamber/sessions')
        .send({ directory: '/repo/app', prompt: 'Run this', model: 'openai/gpt-5.5' })
        .expect(200);

      expect(response.body.sessionId).toBe('ses_123');
      expect(response.body.promptDispatched).toBe(true);
      expect(fetchMock).toHaveBeenCalledWith(
        'http://opencode.test/session/ses_123/prompt_async?directory=%2Frepo%2Fapp',
        expect.objectContaining({ method: 'POST' }),
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('creates goal metadata before dispatching the initial goal prompt', async () => {
    const originalFetch = globalThis.fetch;
    const fetchMock = vi.fn(async (url) => {
      if (String(url).includes('/prompt_async')) return { ok: true, text: async () => '' };
      return { ok: true, json: async () => ({ id: 'ses_123' }) };
    });
    const createSessionGoal = vi.fn(async () => undefined);
    globalThis.fetch = fetchMock;
    try {
      const { app } = createApp({ createSessionGoal });
      const response = await request(app)
        .post('/api/openchamber/sessions')
        .send({
          directory: '/repo/app',
          prompt: 'Finish and verify the migration',
          model: 'openai/gpt-5.5',
          goal: true,
          goalTokenBudget: 200000,
        })
        .expect(200);

      const promptCall = fetchMock.mock.calls.find(([url]) => String(url).includes('/prompt_async'));
      const promptPayload = JSON.parse(promptCall[1].body);
      expect(createSessionGoal).toHaveBeenCalledWith(expect.objectContaining({
        sessionID: 'ses_123',
        directory: '/repo/app',
        objective: 'Finish and verify the migration',
        tokenBudget: 200000,
        providerID: 'openai',
        modelID: 'gpt-5.5',
      }));
      expect(createSessionGoal.mock.invocationCallOrder[0]).toBeLessThan(fetchMock.mock.invocationCallOrder.at(-1));
      expect(promptPayload.parts).toEqual([
        { type: 'text', text: 'Finish and verify the migration' },
        expect.objectContaining({ type: 'text', synthetic: true }),
      ]);
      expect(response.body).toMatchObject({ goalEnabled: true, goalTokenBudget: 200000, promptDispatched: true });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('rejects invalid goal requests before creating a session', async () => {
    const originalFetch = globalThis.fetch;
    const fetchMock = vi.fn();
    globalThis.fetch = fetchMock;
    try {
      const { app } = createApp();
      await request(app)
        .post('/api/openchamber/sessions')
        .send({ directory: '/repo/app', goal: true })
        .expect(400, { error: 'prompt is required when goal is enabled' });
      await request(app)
        .post('/api/openchamber/sessions')
        .send({ directory: '/repo/app', prompt: 'Run', goalTokenBudget: 200000 })
        .expect(400, { error: 'goalTokenBudget requires goal' });
      await request(app)
        .post('/api/openchamber/sessions')
        .send({ directory: '/repo/app', prompt: 'Run', goal: true, goalTokenBudget: 999 })
        .expect(400, { error: 'goalTokenBudget must be an integer from 1000 to 100000000' });
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('creates a worktree before creating a session', async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (url) => {
      if (String(url).includes('/prompt_async')) {
        return { ok: true, text: async () => '' };
      }
      return { ok: true, json: async () => ({ id: 'ses_123' }) };
    });
    try {
      const { app } = createApp();
      const response = await request(app)
        .post('/api/openchamber/sessions')
        .send({
          directory: '/repo/app',
          worktree: { name: 'side-task', branchName: 'openchamber/side-task', startRef: 'main' },
          setUpstream: false,
          prompt: 'Run this',
          model: 'openai/gpt-5.5',
        })
        .expect(200);

      expect(createWorktreeMock).toHaveBeenCalledWith('/repo/app', {
        mode: 'new',
        name: 'side-task',
        branchName: 'openchamber/side-task',
        startRef: 'main',
        setUpstream: false,
      });
      expect(response.body.directory).toBe('/repo/worktrees/side-task');
      expect(response.body.worktree.path).toBe('/repo/worktrees/side-task');
      expect(globalThis.fetch).toHaveBeenCalledWith(
        'http://opencode.test/session/ses_123/prompt_async?directory=%2Frepo%2Fworktrees%2Fside-task',
        expect.objectContaining({ method: 'POST' }),
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('waits for the worktree bootstrap to complete before creating the session', async () => {
    const statuses = [
      { status: 'pending', phase: 'directory-created', error: null, updatedAt: 1 },
      { status: 'pending', phase: 'git-ready', error: null, updatedAt: 2 },
      { status: 'ready', phase: 'setup-ready', error: null, updatedAt: 3 },
    ];
    getWorktreeBootstrapStatusMock.mockImplementation(async () => statuses.shift() || statuses[statuses.length - 1]);
    const originalFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (url) => {
      if (String(url).includes('/prompt_async')) {
        return { ok: true, text: async () => '' };
      }
      return { ok: true, json: async () => ({ id: 'ses_123' }) };
    });
    try {
      const { app } = createApp();
      const response = await request(app)
        .post('/api/openchamber/sessions')
        .send({
          directory: '/repo/app',
          worktree: { name: 'side-task' },
          prompt: 'Run this',
          model: 'openai/gpt-5.5',
        })
        .expect(200);

      expect(response.body.promptDispatched).toBe(true);
      const sessionCreateCalls = globalThis.fetch.mock.calls.filter(([url]) => String(url).includes('/session?directory'));
      const promptCalls = globalThis.fetch.mock.calls.filter(([url]) => String(url).includes('/prompt_async'));
      expect(sessionCreateCalls.length).toBeGreaterThanOrEqual(1);
      expect(promptCalls.length).toBeGreaterThanOrEqual(1);
      const createIndex = globalThis.fetch.mock.calls.indexOf(sessionCreateCalls[0]);
      const promptIndex = globalThis.fetch.mock.calls.indexOf(promptCalls[0]);
      expect(getWorktreeBootstrapStatusMock).toHaveBeenCalled();
      expect(createIndex).toBeGreaterThan(-1);
      expect(promptIndex).toBeGreaterThan(createIndex);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('fails the create when the worktree bootstrap failed', async () => {
    getWorktreeBootstrapStatusMock.mockImplementation(async () => ({
      status: 'failed',
      phase: 'directory-created',
      error: 'branch already exists',
      updatedAt: Date.now(),
    }));
    const originalFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (url) => ({ ok: true, json: async () => ({ id: 'ses_123' }) }));
    try {
      const { app } = createApp();
      await request(app)
        .post('/api/openchamber/sessions')
        .send({
          directory: '/repo/app',
          worktree: { name: 'side-task' },
          prompt: 'Run this',
          model: 'openai/gpt-5.5',
        })
        .expect(500, { error: 'Worktree bootstrap failed: branch already exists' });
      const promptCalls = globalThis.fetch.mock.calls.filter(([url]) => String(url).includes('/prompt_async'));
      expect(promptCalls.length).toBe(0);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('sends a goal prompt to an existing session after creating goal metadata', async () => {
    const originalFetch = globalThis.fetch;
    const fetchMock = vi.fn(async (url) => selectionInputResponse(url) || { ok: true, text: async () => '' });
    const createSessionGoal = vi.fn(async () => undefined);
    globalThis.fetch = fetchMock;
    try {
      setSessionMessages([{ info: { id: 'msg_before', role: 'assistant', time: { created: 10, completed: 20 } } }]);
      const { app } = createApp({ createSessionGoal });
      const response = await request(app)
        .post('/api/openchamber/sessions/ses_source/send')
        .send({
          directory: '/repo/app',
          prompt: 'Apply and verify the review feedback',
          model: 'openai/gpt-5.5',
          agent: 'build',
          variant: 'high',
          goal: true,
          goalTokenBudget: 200000,
        })
        .expect(200);

      expect(response.body).toMatchObject({
        action: 'send',
        sessionId: 'ses_source',
        directory: '/repo/app',
        promptDispatched: true,
        goalEnabled: true,
        baselineAssistantMessageId: 'msg_before',
      });
      expect(createSessionGoal).toHaveBeenCalledWith(expect.objectContaining({
        sessionID: 'ses_source',
        directory: '/repo/app',
        objective: 'Apply and verify the review feedback',
      }));
      const promptCall = fetchMock.mock.calls.find(([url]) => String(url).includes('/prompt_async'));
      expect(promptCall?.[0]).toBe('http://opencode.test/session/ses_source/prompt_async?directory=%2Frepo%2Fapp');
      expect(createSessionGoal.mock.invocationCallOrder[0]).toBeLessThan(fetchMock.mock.invocationCallOrder.at(-1));
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('uses the expanded slash-command template as the goal objective before command dispatch', async () => {
    const originalFetch = globalThis.fetch;
    const createSessionGoal = vi.fn(async () => undefined);
    commandListMock.mockResolvedValue({
      data: [{
        name: 'issue--to-pr',
        template: 'Take $ARGUMENTS from issue through a verified pull request. Confirm the PR covers $ARGUMENTS.',
      }],
    });
    globalThis.fetch = vi.fn(async (url) => selectionInputResponse(url));
    try {
      const { app } = createApp({ createSessionGoal });
      const response = await request(app)
        .post('/api/openchamber/sessions/ses_source/send')
        .send({
          directory: '/repo/app',
          prompt: '/issue--to-pr LIN-123',
          model: 'openai/gpt-5.5',
          agent: 'build',
          goal: true,
        })
        .expect(200);

      expect(createSessionGoal).toHaveBeenCalledWith(expect.objectContaining({
        objective: 'Take LIN-123 from issue through a verified pull request. Confirm the PR covers LIN-123.',
      }));
      expect(sessionCommandMock).toHaveBeenCalledWith(expect.objectContaining({
        command: 'issue--to-pr',
        arguments: 'LIN-123',
      }));
      expect(createSessionGoal.mock.invocationCallOrder[0]).toBeLessThan(sessionCommandMock.mock.invocationCallOrder[0]);
      expect(response.body).toMatchObject({ goalEnabled: true, dispatchedAsCommand: true });
      expect(globalThis.fetch.mock.calls.some(([url]) => String(url).includes('/prompt_async'))).toBe(false);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('reuses the previous session selection when send omits model, agent, and variant', async () => {
    const originalFetch = globalThis.fetch;
    const fetchMock = vi.fn(async (url) => selectionInputResponse(url) || { ok: true, text: async () => '' });
    globalThis.fetch = fetchMock;
    try {
      setSessionMessages([
          {
            info: {
              id: 'msg_user',
              role: 'user',
              agent: 'plan',
              model: { providerID: 'anthropic', modelID: 'claude-sonnet-5', variant: 'high' },
              time: { created: 5 },
            },
          },
          { info: { id: 'msg_before', role: 'assistant', time: { created: 10, completed: 20 } } },
      ]);
      const { app } = createApp();
      const response = await request(app)
        .post('/api/openchamber/sessions/ses_source/send')
        .send({ directory: '/repo/app', prompt: 'Continue where you left off' })
        .expect(200);

      expect(response.body).toMatchObject({
        action: 'send',
        sessionId: 'ses_source',
        model: { providerID: 'anthropic', modelID: 'claude-sonnet-5' },
        agent: 'plan',
        variant: 'high',
        promptDispatched: true,
      });
      const promptCall = fetchMock.mock.calls.find(([url]) => String(url).includes('/prompt_async'));
      const promptBody = JSON.parse(promptCall[1].body);
      expect(promptBody).toMatchObject({
        model: { providerID: 'anthropic', modelID: 'claude-sonnet-5' },
        agent: 'plan',
        variant: 'high',
      });
      // The default-selection inputs (config/providers/agents) must not be consulted.
      expect(fetchMock.mock.calls.every(([url]) => String(url).includes('/prompt_async'))).toBe(true);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('forks from a message, dispatches the prompt, and emits the new session', async () => {
    const originalFetch = globalThis.fetch;
    const emitSessionCreatedEvent = vi.fn();
    globalThis.fetch = vi.fn(async (url) => selectionInputResponse(url) || { ok: true, text: async () => '' });
    try {
      const { app } = createApp({ emitSessionCreatedEvent });
      const response = await request(app)
        .post('/api/openchamber/sessions/ses_source/fork')
        .send({
          directory: '/repo/app',
          messageId: 'msg_branch_point',
          prompt: 'Try the alternative implementation',
          model: 'openai/gpt-5.5',
          agent: 'build',
          variant: 'high',
        })
        .expect(200);

      expect(sessionForkMock).toHaveBeenCalledWith({
        sessionID: 'ses_source',
        directory: '/repo/app',
        messageID: 'msg_branch_point',
      });
      expect(response.body).toMatchObject({
        action: 'fork',
        sourceSessionId: 'ses_source',
        sessionId: 'ses_fork',
        directory: '/repo/app',
        promptDispatched: true,
      });
      expect(sessionMessagesMock).toHaveBeenCalledWith({
        sessionID: 'ses_fork',
        directory: '/repo/app',
        limit: 100,
      });
      expect(globalThis.fetch).toHaveBeenCalledWith(
        'http://opencode.test/session/ses_fork/prompt_async?directory=%2Frepo%2Fapp',
        expect.objectContaining({ method: 'POST' }),
      );
      expect(emitSessionCreatedEvent).toHaveBeenCalledWith(expect.objectContaining({
        sessionID: 'ses_fork',
        sourceSessionID: 'ses_source',
        directory: '/repo/app',
        promptDispatched: true,
      }));
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('rejects send and fork requests without a prompt before calling OpenCode', async () => {
    const originalFetch = globalThis.fetch;
    const fetchMock = vi.fn();
    globalThis.fetch = fetchMock;
    try {
      const { app } = createApp();
      await request(app)
        .post('/api/openchamber/sessions/ses_source/send')
        .send({ directory: '/repo/app' })
        .expect(400, { error: 'prompt is required' });
      await request(app)
        .post('/api/openchamber/sessions/ses_source/fork')
        .send({ directory: '/repo/app' })
        .expect(400, { error: 'prompt is required' });
      expect(fetchMock).not.toHaveBeenCalled();
      expect(sessionForkMock).not.toHaveBeenCalled();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('reports the forked session when prompt dispatch fails', async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (url) => selectionInputResponse(url) || { ok: false, status: 500, text: async () => 'dispatch failed' });
    try {
      const { app } = createApp();
      const response = await request(app)
        .post('/api/openchamber/sessions/ses_source/fork')
        .send({
          directory: '/repo/app',
          prompt: 'Try another approach',
          model: 'openai/gpt-5.5',
          agent: 'build',
          variant: 'high',
        })
        .expect(500);

      expect(response.body).toMatchObject({
        partial: true,
        partialAction: 'fork-created',
        sessionId: 'ses_fork',
        directory: '/repo/app',
      });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('does not apply a default variant to an explicitly requested model', async () => {
    const originalFetch = globalThis.fetch;
    const fetchMock = vi.fn(async (url) => {
      const text = String(url);
      if (text.includes('/prompt_async')) return { ok: true, text: async () => '' };
      if (text.includes('/config/providers')) {
        return {
          ok: true,
          json: async () => ({
            providers: [
              { id: 'openai', models: { requested: { id: 'requested' }, default: { id: 'default', variants: { high: {} } } } },
            ],
          }),
        };
      }
      if (text.includes('/agent')) return { ok: true, json: async () => [{ name: 'build', mode: 'primary' }] };
      if (text.includes('/config')) return { ok: true, json: async () => ({}) };
      return { ok: true, json: async () => ({ id: 'ses_123' }) };
    });
    globalThis.fetch = fetchMock;
    try {
      const { app } = createApp({
        readSettingsFromDiskMigrated: async () => ({
          defaultModel: 'openai/default',
          defaultVariant: 'high',
          projects: [{ id: 'proj_1', path: '/repo/app' }],
        }),
      });
      await request(app)
        .post('/api/openchamber/sessions/ses_source/send')
        .send({ directory: '/repo/app', prompt: 'Continue', model: 'openai/requested', agent: 'build' })
        .expect(200);

      const promptCall = fetchMock.mock.calls.find(([url]) => String(url).includes('/prompt_async'));
      expect(JSON.parse(promptCall[1].body)).not.toHaveProperty('variant');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('rejects an unknown agent before creating a session or worktree', async () => {
    const originalFetch = globalThis.fetch;
    const fetchMock = vi.fn(async (url) => selectionInputResponse(url) || { ok: true, json: async () => ({ id: 'ses_123' }) });
    globalThis.fetch = fetchMock;
    try {
      const { app } = createApp();
      await request(app)
        .post('/api/openchamber/sessions')
        .send({
          directory: '/repo/app',
          prompt: 'Run this',
          agent: 'not-an-agent',
          worktree: { name: 'side-task' },
        })
        .expect(400, { error: "Unknown agent 'not-an-agent' for /repo/app" });

      expect(createWorktreeMock).not.toHaveBeenCalled();
      expect(fetchMock.mock.calls.some(([url]) => String(url) === 'http://opencode.test/session?directory=%2Frepo%2Fapp')).toBe(false);
      expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/prompt_async'))).toBe(false);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('rejects an unknown model and an unknown variant before dispatching', async () => {
    const originalFetch = globalThis.fetch;
    const fetchMock = vi.fn(async (url) => selectionInputResponse(url) || { ok: true, json: async () => ({ id: 'ses_123' }) });
    globalThis.fetch = fetchMock;
    try {
      const { app } = createApp();
      await request(app)
        .post('/api/openchamber/sessions')
        .send({ directory: '/repo/app', prompt: 'Run this', model: 'openai/gpt-nope' })
        .expect(400, { error: "Unknown model 'openai/gpt-nope' for /repo/app" });
      await request(app)
        .post('/api/openchamber/sessions')
        .send({ directory: '/repo/app', prompt: 'Run this', model: 'openai/gpt-5.5', variant: 'ultra' })
        .expect(400, { error: "Unknown variant 'ultra' for model 'openai/gpt-5.5'" });

      expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/prompt_async'))).toBe(false);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('reports promptDispatched false when the accepted prompt never reaches the session', async () => {
    const originalFetch = globalThis.fetch;
    const fetchMock = vi.fn(async (url) => {
      if (String(url).includes('/prompt_async')) return { ok: true, text: async () => '' };
      return selectionInputResponse(url) || { ok: true, json: async () => ({ id: 'ses_123' }) };
    });
    globalThis.fetch = fetchMock;
    sessionMessagesMock.mockResolvedValue({ data: [] });
    try {
      const { app } = createApp();
      const response = await request(app)
        .post('/api/openchamber/sessions')
        .send({ directory: '/repo/app', prompt: 'Run this', model: 'openai/gpt-5.5' })
        .expect(200);

      expect(response.body.sessionId).toBe('ses_123');
      expect(response.body.promptDispatched).toBe(false);
      expect(response.body.promptError).toBeTruthy();
    } finally {
      globalThis.fetch = originalFetch;
    }
  }, 20_000);

  it('does not retry a failed slash command as a normal prompt', async () => {
    const originalFetch = globalThis.fetch;
    const fetchMock = vi.fn(async (url) => selectionInputResponse(url));
    commandListMock.mockResolvedValue({ data: [{ name: 'review' }] });
    sessionCommandMock.mockRejectedValue(new Error('command response failed'));
    globalThis.fetch = fetchMock;
    try {
      const { app } = createApp();
      await request(app)
        .post('/api/openchamber/sessions/ses_source/send')
        .send({
          directory: '/repo/app',
          prompt: '/review fix this',
          model: 'openai/gpt-5.5',
          agent: 'build',
          variant: 'high',
        })
        .expect(500);

      expect(sessionCommandMock).toHaveBeenCalledTimes(1);
      expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/prompt_async'))).toBe(false);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
