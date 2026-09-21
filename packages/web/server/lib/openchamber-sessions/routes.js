import express from 'express';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createOpencodeClient } from '@opencode-ai/sdk/v2';
import { createWorktree, getWorktreeBootstrapStatus, resolvePrimaryWorktreeRoot } from '../git/index.js';
import { expandSnippets } from '../opencode/snippets.js';
import { expandCommandGoalObjective, parseScheduledCommandPrompt } from '../scheduled-tasks/runtime.js';
import { buildGoalIntroText, createSessionGoal } from '../session-goal/create.js';
import { OpenChamberControlError, asControlError } from '../openchamber-control/error.js';

const asNonEmptyString = (value) => {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
};

const splitModel = (value) => {
  const model = asNonEmptyString(value);
  if (!model) return null;
  const slashIndex = model.indexOf('/');
  if (slashIndex <= 0 || slashIndex === model.length - 1) return null;
  return {
    providerID: model.slice(0, slashIndex),
    modelID: model.slice(slashIndex + 1),
  };
};

const resolveRequestedModel = (payload) => {
  const model = splitModel(payload?.model);
  if (model) return model;

  const providerID = asNonEmptyString(payload?.providerID);
  const modelID = asNonEmptyString(payload?.modelID);
  return providerID && modelID ? { providerID, modelID } : null;
};

const FALLBACK_PROVIDER_ID = 'opencode';
const FALLBACK_MODEL_ID = 'big-pickle';
const MIN_GOAL_TOKEN_BUDGET = 1_000;
const MAX_GOAL_TOKEN_BUDGET = 100_000_000;

const resolveGoalInput = (payload, prompt) => {
  const enabled = payload?.goal === true;
  if (payload?.goalTokenBudget !== undefined && !enabled) {
    return { ok: false, error: 'goalTokenBudget requires goal' };
  }
  if (enabled && !prompt) {
    return { ok: false, error: 'prompt is required when goal is enabled' };
  }
  if (payload?.goalTokenBudget === undefined) {
    return { ok: true, enabled, tokenBudget: null };
  }
  const tokenBudget = payload.goalTokenBudget;
  if (!Number.isSafeInteger(tokenBudget)
    || tokenBudget < MIN_GOAL_TOKEN_BUDGET
    || tokenBudget > MAX_GOAL_TOKEN_BUDGET) {
    return { ok: false, error: `goalTokenBudget must be an integer from ${MIN_GOAL_TOKEN_BUDGET} to ${MAX_GOAL_TOKEN_BUDGET}` };
  }
  return { ok: true, enabled, tokenBudget };
};

const isPrimaryAgentMode = (mode) => !mode || mode === 'primary' || mode === 'all';

const providerModels = (provider) => {
  if (Array.isArray(provider?.models)) return provider.models;
  if (provider?.models && typeof provider.models === 'object') return Object.values(provider.models);
  return [];
};

const hasProviderModel = (providers, providerID, modelID) => {
  return providers.some((provider) => provider?.id === providerID
    && providerModels(provider).some((model) => model?.id === modelID));
};

const resolveVariant = (providers, providerID, modelID, variant) => {
  const normalized = asNonEmptyString(variant);
  if (!normalized) return undefined;
  const provider = providers.find((entry) => entry?.id === providerID);
  const model = providerModels(provider).find((entry) => entry?.id === modelID);
  if (!model) return normalized;
  return model?.variants && Object.prototype.hasOwnProperty.call(model.variants, normalized)
    ? normalized
    : undefined;
};

const parseConfigModel = (value) => splitModel(value);

const resolveProjectDefaults = (settings, directory, projectId) => {
  const projects = Array.isArray(settings?.projects) ? settings.projects : [];
  const matchedProject = projectId
    ? projects.find((entry) => entry?.id === projectId) || null
    : projects.find((entry) => entry?.path === directory) || null;
  return {
    defaultAgent: asNonEmptyString(matchedProject?.defaultAgent),
    defaultModel: asNonEmptyString(matchedProject?.defaultModel),
    defaultVariant: asNonEmptyString(matchedProject?.defaultVariant),
  };
};

const buildDirectoryHeaders = (directory) => ({
  // OpenCode rejects non-ASCII header values; the official SDK sends this
  // header percent-encoded, so match that wire format (non-ASCII checkout
  // paths such as "Masaüstü" otherwise fail every dispatched prompt).
  ...(directory ? { 'x-opencode-directory': encodeURIComponent(directory) } : {}),
});

const fetchJson = async (url, authHeaders, fallback, directory) => {
  const response = await fetch(url.toString(), {
    headers: { ...authHeaders, ...buildDirectoryHeaders(directory), accept: 'application/json' },
  });
  if (!response.ok) return fallback;
  return response.json().catch(() => fallback);
};

const fetchSelectionInputs = async ({ buildOpenCodeUrl, authHeaders, directory, readSettingsFromDiskMigrated }) => {
  const settings = await readSettingsFromDiskMigrated();
  const providersUrl = new URL(buildOpenCodeUrl('/config/providers', ''));
  providersUrl.searchParams.set('directory', directory);
  const agentsUrl = new URL(buildOpenCodeUrl('/agent', ''));
  agentsUrl.searchParams.set('directory', directory);
  const configUrl = new URL(buildOpenCodeUrl('/config', ''));
  configUrl.searchParams.set('directory', directory);

  const [providersBody, agentsBody, configBody] = await Promise.all([
    fetchJson(providersUrl, authHeaders, { providers: [] }, directory),
    fetchJson(agentsUrl, authHeaders, [], directory),
    fetchJson(configUrl, authHeaders, {}, directory),
  ]);

  return {
    settings,
    providers: Array.isArray(providersBody?.providers) ? providersBody.providers : [],
    agents: Array.isArray(agentsBody) ? agentsBody : [],
    opencodeDefaultAgent: asNonEmptyString(configBody?.default_agent) || asNonEmptyString(configBody?.defaultAgent),
    opencodeDefaultModel: asNonEmptyString(configBody?.model),
  };
};

const resolveDefaultSelection = ({ agents, providers, settings, projectDefaults, opencodeDefaultAgent, opencodeDefaultModel }) => {
  const primaryAgents = agents.filter((agent) => isPrimaryAgentMode(agent?.mode) && agent?.hidden !== true);
  let resolvedAgent = null;
  const projectDefaultAgent = asNonEmptyString(projectDefaults?.defaultAgent);
  const settingsDefaultAgent = asNonEmptyString(settings?.defaultAgent);
  if (projectDefaultAgent) {
    resolvedAgent = agents.find((agent) => agent?.name === projectDefaultAgent) || null;
  }
  if (!resolvedAgent && settingsDefaultAgent) {
    resolvedAgent = agents.find((agent) => agent?.name === settingsDefaultAgent) || null;
  }
  if (!resolvedAgent && opencodeDefaultAgent) {
    const candidate = agents.find((agent) => agent?.name === opencodeDefaultAgent) || null;
    if (candidate && isPrimaryAgentMode(candidate.mode) && candidate.hidden !== true) {
      resolvedAgent = candidate;
    }
  }
  if (!resolvedAgent) {
    resolvedAgent = primaryAgents.find((agent) => agent?.name === 'build') || primaryAgents[0] || agents[0] || null;
  }

  let model = null;
  let variant;
  const projectDefaultModel = parseConfigModel(projectDefaults?.defaultModel);
  const settingsDefaultModel = parseConfigModel(settings?.defaultModel);
  if (projectDefaultModel) {
    model = projectDefaultModel;
    variant = resolveVariant(providers, model.providerID, model.modelID, projectDefaults?.defaultVariant);
  }
  if (!model && settingsDefaultModel) {
    model = settingsDefaultModel;
    variant = resolveVariant(providers, model.providerID, model.modelID, settings?.defaultVariant);
  }

  if (!model && resolvedAgent?.model?.providerID && resolvedAgent?.model?.modelID) {
    model = { providerID: resolvedAgent.model.providerID, modelID: resolvedAgent.model.modelID };
    variant = resolveVariant(providers, model.providerID, model.modelID, resolvedAgent.variant);
  }

  const opencodeModel = parseConfigModel(opencodeDefaultModel);
  if (!model && opencodeModel) {
    model = opencodeModel;
  }

  if (!model && hasProviderModel(providers, FALLBACK_PROVIDER_ID, FALLBACK_MODEL_ID)) {
    model = { providerID: FALLBACK_PROVIDER_ID, modelID: FALLBACK_MODEL_ID };
  }

  if (!model) {
    const provider = providers[0];
    const firstModel = providerModels(provider)[0];
    if (provider?.id && firstModel?.id) {
      model = { providerID: provider.id, modelID: firstModel.id };
    }
  }

  return {
    agent: resolvedAgent?.name,
    model,
    variant,
  };
};

const runPromptAsync = async ({ baseUrl, authHeaders, sessionID, directory, payload }) => {
  const promptUrl = new URL(`${baseUrl}/session/${encodeURIComponent(sessionID)}/prompt_async`);
  promptUrl.searchParams.set('directory', directory);
  const response = await fetch(promptUrl.toString(), {
    method: 'POST',
    headers: {
      ...authHeaders,
      ...buildDirectoryHeaders(directory),
      'content-type': 'application/json',
      accept: 'application/json',
    },
    body: JSON.stringify(payload),
  });

  if (!response.ok) {
    const body = await response.text().catch(() => '');
    throw new Error(`prompt_async failed (${response.status})${body ? `: ${body}` : ''}`);
  }
};

const createSession = async ({ baseUrl, authHeaders, directory, title, metadata }) => {
  const sessionUrl = new URL(`${baseUrl}/session`);
  sessionUrl.searchParams.set('directory', directory);
  const response = await fetch(sessionUrl.toString(), {
    method: 'POST',
    headers: {
      ...authHeaders,
      ...buildDirectoryHeaders(directory),
      'content-type': 'application/json',
      accept: 'application/json',
    },
    body: JSON.stringify({ directory, ...(title ? { title } : {}), ...(metadata ? { metadata } : {}) }),
  });

  if (!response.ok) {
    const body = await response.text().catch(() => '');
    throw new Error(`session create failed (${response.status})${body ? `: ${body}` : ''}`);
  }

  const body = await response.json().catch(() => null);
  const sessionID = body?.id || body?.data?.id;
  if (!sessionID) {
    throw new Error('failed to create session');
  }
  return sessionID;
};

const isRecord = (value) => Boolean(value && typeof value === 'object' && !Array.isArray(value));
const SESSION_CREATE_METADATA_KEY = 'sessionCreate';
const SESSION_CREATE_LIST_LIMIT = 10_000;
const SESSION_CREATE_CLAIM_VERSION = 2;

const handoffSender = (value) => {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || !/^ses_[A-Za-z0-9]{1,124}$/.test(value)) {
    throw new OpenChamberControlError('Expected one bounded x-openchamber-handoff-from-session-id header', 400);
  }
  return value;
};

const isArchivedSession = (session) => session?.archived === true
  || Boolean(session?.time?.archived);

const sessionCreateRecord = (session) => {
  const record = session?.metadata?.openchamber?.[SESSION_CREATE_METADATA_KEY];
  return isRecord(record) ? record : null;
};

const requestFingerprint = ({ directory, title, prompt, model, agent, variant }) => createHash('sha256')
  .update(JSON.stringify({
    directory,
    title: title || null,
    prompt: prompt || null,
    model: model ? `${model.providerID}/${model.modelID}` : null,
    agent: agent || null,
    variant: variant || null,
    goal: false,
    goalTokenBudget: null,
  }))
  .digest('hex');

const listKeyedSessions = async ({ baseUrl, authHeaders, idempotencyKey, signal }) => {
  const url = new URL(`${baseUrl}/experimental/session`);
  url.searchParams.set('limit', String(SESSION_CREATE_LIST_LIMIT));
  url.searchParams.set('roots', 'true');
  url.searchParams.set('archived', 'true');
  const response = await fetch(url.toString(), {
    signal,
    headers: { ...authHeaders, accept: 'application/json' },
  });
  if (!response.ok) throw new OpenChamberControlError('Unable to prove keyed session uniqueness', 500);
  const nextCursor = response.headers?.get?.('x-next-cursor');
  const body = await response.json().catch(() => null);
  const sessions = Array.isArray(body) ? body : Array.isArray(body?.data) ? body.data : Array.isArray(body?.sessions) ? body.sessions : null;
  if (!sessions || typeof nextCursor === 'string' && nextCursor.trim() || sessions.length >= SESSION_CREATE_LIST_LIMIT
    || body?.next || body?.nextCursor || body?.hasMore === true || body?.truncated === true) {
    throw new OpenChamberControlError('Unable to prove keyed session uniqueness', 500);
  }
  return sessions.filter((session) => sessionCreateRecord(session)?.idempotencyKey === idempotencyKey);
};

const defaultSessionCreateClaimDirectory = () => path.join(
  process.env.OPENCHAMBER_DATA_DIR ? path.resolve(process.env.OPENCHAMBER_DATA_DIR) : path.join(os.homedir(), '.config', 'openchamber'),
  'session-create-claims',
);

export const createSessionCreateClaimStore = ({ directory = defaultSessionCreateClaimDirectory(), fsPromises = fs, pathImpl = path } = {}) => {
  const keyHash = (idempotencyKey) => createHash('sha256').update(idempotencyKey).digest('hex');
  const claimPath = (idempotencyKey) => pathImpl.join(directory, `${keyHash(idempotencyKey)}.json`);
  const lockPath = (idempotencyKey) => pathImpl.join(directory, `${keyHash(idempotencyKey)}.lock.json`);
  const takeoverGuardPath = (idempotencyKey) => pathImpl.join(directory, `${keyHash(idempotencyKey)}.lock.takeover.json`);
  const persistedState = (state) => ({
    version: state.version,
    key: state.key,
    fingerprint: state.fingerprint,
    directory: state.directory,
    ownerInstanceId: state.ownerInstanceId,
    ownerPid: state.ownerPid,
    phase: state.phase,
    ...(state.fromSessionID ? { fromSessionID: state.fromSessionID } : {}),
    ...(state.messageID ? { messageID: state.messageID } : {}),
    ...(state.selection ? { selection: state.selection } : {}),
    ...(state.recovery ? { recovery: state.recovery } : {}),
    ...(state.sessionID ? { sessionID: state.sessionID } : {}),
    createdAt: state.createdAt,
    updatedAt: state.updatedAt,
    ...(isRecord(state.dispatchResult) ? {
      dispatchResult: {
        promptDispatched: state.dispatchResult.promptDispatched === true,
        dispatchedAsCommand: state.dispatchResult.dispatchedAsCommand === true,
        ...(asNonEmptyString(state.dispatchResult.promptError) ? { promptError: state.dispatchResult.promptError } : {}),
      },
    } : {}),
  });
  const read = async (idempotencyKey) => {
    try {
      const value = JSON.parse(await fsPromises.readFile(claimPath(idempotencyKey), 'utf8'));
      if (!isRecord(value)) return null;
      // Keep existing in-flight v2 claims recoverable; their next state write
      // strips the payload fields that older versions persisted.
      return {
        ...value,
        key: value.key || value.idempotencyKey,
        fingerprint: value.fingerprint || value.requestFingerprint,
      };
    } catch (error) {
      if (error?.code === 'ENOENT') return null;
      throw new OpenChamberControlError('Unable to read keyed session claim', 500);
    }
  };
  const write = async (state) => {
    const target = claimPath(state.key);
    const temporary = `${target}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`;
    await fsPromises.writeFile(temporary, JSON.stringify(persistedState(state)), 'utf8');
    await fsPromises.rename(temporary, target);
    return state;
  };
  const readLock = async (idempotencyKey) => {
    try {
      const value = JSON.parse(await fsPromises.readFile(lockPath(idempotencyKey), 'utf8'));
      return isRecord(value) ? value : null;
    } catch (error) {
      if (error?.code === 'ENOENT') return undefined;
      return null;
    }
  };
  return {
    async claim(state) {
      const target = claimPath(state.key);
      await fsPromises.mkdir(directory, { recursive: true });
      try {
        await fsPromises.writeFile(target, JSON.stringify(persistedState(state)), { encoding: 'utf8', flag: 'wx' });
        return { owner: true, state };
      } catch (error) {
        if (error?.code !== 'EEXIST') throw new OpenChamberControlError('Unable to create keyed session claim', 500);
        const existing = await read(state.key);
        if (!existing) throw new OpenChamberControlError('Unable to read keyed session claim', 500);
        return { owner: false, state: existing };
      }
    },
    read,
    write,
    async acquireLock(idempotencyKey, ownerInstanceId, isProcessAlive) {
      await fsPromises.mkdir(directory, { recursive: true });
      const target = lockPath(idempotencyKey);
      const guardTarget = takeoverGuardPath(idempotencyKey);
      for (;;) {
        const token = randomUUID();
        const now = Date.now();
        try {
          await fsPromises.writeFile(target, JSON.stringify({
            token,
            ownerInstanceId,
            ownerPid: process.pid,
            createdAt: now,
            updatedAt: now,
          }), { encoding: 'utf8', flag: 'wx' });
          return {
            acquired: true,
            token,
            async release() {
              const current = await readLock(idempotencyKey);
              if (current?.token !== token) return;
              await fsPromises.unlink(target).catch((error) => {
                if (error?.code !== 'ENOENT') throw error;
              });
            },
          };
        } catch (error) {
          if (error?.code !== 'EEXIST') throw new OpenChamberControlError('Unable to create keyed session lock', 500);
        }
        const existing = await readLock(idempotencyKey);
        if (existing === undefined) continue;
        if (!existing || !Number.isInteger(existing.ownerPid) || existing.ownerPid <= 0
          || existing.ownerPid === process.pid || await isProcessAlive(existing.ownerPid)) {
          return { acquired: false };
        }

        const staleToken = existing.token;
        if (typeof staleToken !== 'string' || !staleToken) return { acquired: false };
        const guardToken = randomUUID();
        try {
          await fsPromises.writeFile(guardTarget, JSON.stringify({ token: guardToken }), { encoding: 'utf8', flag: 'wx' });
        } catch (error) {
          if (error?.code === 'EEXIST') return { acquired: false };
          throw new OpenChamberControlError('Unable to create keyed session lock takeover guard', 500);
        }
        try {
          const current = await readLock(idempotencyKey);
          if (current?.token !== staleToken
            || !Number.isInteger(current?.ownerPid)
            || current.ownerPid <= 0
            || current.ownerPid === process.pid
            || await isProcessAlive(current.ownerPid)) {
            return { acquired: false };
          }
          try {
            await fsPromises.unlink(target);
          } catch (error) {
            if (error?.code !== 'ENOENT') throw new OpenChamberControlError('Unable to remove stale keyed session lock', 500);
          }
          try {
            await fsPromises.writeFile(target, JSON.stringify({
              token,
              ownerInstanceId,
              ownerPid: process.pid,
              createdAt: now,
              updatedAt: now,
            }), { encoding: 'utf8', flag: 'wx' });
            return {
              acquired: true,
              token,
              async release() {
                const currentLock = await readLock(idempotencyKey);
                if (currentLock?.token !== token) return;
                await fsPromises.unlink(target).catch((error) => {
                  if (error?.code !== 'ENOENT') throw error;
                });
              },
            };
          } catch (error) {
            if (error?.code === 'EEXIST') return { acquired: false };
            throw new OpenChamberControlError('Unable to create keyed session lock', 500);
          }
        } finally {
          const guard = await fsPromises.readFile(guardTarget, 'utf8')
            .then((value) => JSON.parse(value))
            .catch(() => null);
          if (guard?.token === guardToken) {
            await fsPromises.unlink(guardTarget).catch((error) => {
              if (error?.code !== 'ENOENT') throw error;
            });
          }
        }
      }
    },
  };
};

const forkSession = async ({ client, sessionID, directory, messageID }) => {
  const response = await client.session.fork({
    sessionID,
    directory,
    ...(messageID ? { messageID } : {}),
  });
  const session = response?.data;
  if (!session?.id) {
    throw new Error('failed to fork session');
  }
  return session;
};

const latestCompletedAssistantMessageID = async ({ client, sessionID, directory }) => {
  let response;
  try {
    response = await client.session.messages({ sessionID, directory, limit: 100 });
  } catch {
    return null;
  }
  const messages = Array.isArray(response?.data) ? response.data : [];
  let latest = null;
  for (const message of messages) {
    const info = message?.info;
    if (info?.role !== 'assistant' || !Number.isFinite(info?.time?.completed)) continue;
    if (!latest || (info.time.created || 0) >= (latest.time?.created || 0)) latest = info;
  }
  return asNonEmptyString(latest?.id);
};

/**
 * Upper bound on one archive batch.
 *
 * The batch is applied one session at a time against OpenCode, so an unbounded
 * list would hold a request open for as long as the list is large. Callers with
 * more sessions than this send several batches and keep their own partial
 * results.
 */
const MAX_ARCHIVE_BATCH = 500;

const parseArchiveRequest = (payload) => {
  const rawIds = payload?.ids;
  if (!Array.isArray(rawIds) || rawIds.length === 0) {
    return { ok: false, error: 'ids must be a non-empty array of session ids' };
  }
  if (rawIds.length > MAX_ARCHIVE_BATCH) {
    return { ok: false, error: `ids must contain at most ${MAX_ARCHIVE_BATCH} session ids` };
  }

  const ids = [];
  for (const value of rawIds) {
    const id = asNonEmptyString(value);
    if (!id) return { ok: false, error: 'ids must contain non-empty session ids' };
    ids.push(id);
  }

  const archivedAt = payload?.archivedAt;
  if (archivedAt !== undefined && (!Number.isSafeInteger(archivedAt) || archivedAt <= 0)) {
    return { ok: false, error: 'archivedAt must be a positive integer timestamp' };
  }

  return { ok: true, ids, archivedAt: archivedAt ?? Date.now() };
};

const resolveRequestedDirectory = async ({ payload, readSettingsFromDiskMigrated, sanitizeProjects, validateDirectoryPath }) => {
  const projectID = asNonEmptyString(payload?.projectId) || asNonEmptyString(payload?.projectID);
  if (projectID) {
    const settings = await readSettingsFromDiskMigrated();
    const projects = sanitizeProjects(settings?.projects || []);
    const project = projects.find((entry) => entry.id === projectID) || null;
    if (!project?.path) {
      return { ok: false, status: 404, error: 'Project not found' };
    }
    const validated = await validateDirectoryPath(project.path);
    return validated.ok
      ? { ok: true, directory: validated.directory, projectId: projectID }
      : { ok: false, status: 400, error: validated.error || 'Invalid project directory' };
  }

  const directory = asNonEmptyString(payload?.directory);
  const validated = await validateDirectoryPath(directory);
  if (!validated.ok) return { ok: false, status: 400, error: validated.error || 'Invalid directory' };
  const settings = await readSettingsFromDiskMigrated();
  const projects = sanitizeProjects(settings?.projects || []);
  let project = projects.find((entry) => entry.path === validated.directory);
  if (!project && projects.length > 0) {
    const { root } = await resolvePrimaryWorktreeRoot(validated.directory);
    project = projects.find((entry) => entry.path === root);
  }
  const wireDirectory = /^(?:[A-Za-z]:[\\/]|\\\\)/.test(directory)
    && path.win32.normalize(directory).toLowerCase() === path.win32.normalize(validated.directory).toLowerCase()
    ? path.win32.normalize(directory) : validated.directory;
  return { ok: true, directory: validated.directory, wireDirectory, ...(project ? { projectId: project.id } : {}) };
};

const PROMPT_LANDED_TIMEOUT_MS = 5_000;
const PROMPT_LANDED_POLL_MS = 150;

// Reads may be aborted. Mutation deadlines only stop waiting, never cancel or replay.
const boundedRead = async (read, timeoutMs = PROMPT_LANDED_TIMEOUT_MS, cancelOnTimeout = true) => {
  const controller = new AbortController();
  let timer;
  try {
    return await Promise.race([
      Promise.resolve().then(() => read(controller.signal)),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          if (cancelOnTimeout) controller.abort();
          reject(new Error('OpenCode observation timed out'));
        }, timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
};

const observeHandoff = async ({ client, sessionID, directory, messageID, selection, failed = () => false }) => {
  const deadline = Date.now() + PROMPT_LANDED_TIMEOUT_MS;
  for (;;) {
    if (failed()) return false;
    try {
      const response = await boundedRead((signal) => client.session.message(
        { sessionID, directory, messageID }, { signal },
      ), Math.max(1, deadline - Date.now()));
      const info = response?.data?.info;
      const recordedText = response?.data?.parts?.some((part) => part?.type === 'text'
        && part.messageID === messageID && part.sessionID === sessionID
        && part.synthetic !== true && part.ignored !== true && asNonEmptyString(part.text));
      if (!response?.error && info?.id === messageID && info.sessionID === sessionID
        && info.role === 'user' && info.agent === selection.agent
        && info.model?.providerID === selection.model.providerID
        && info.model?.modelID === selection.model.modelID
        && (info.model?.variant ?? null) === (selection.variant ?? null) && recordedText && !failed()) return true;
    } catch {
      // A failed read is unknown, never acceptance.
    }
    if (failed() || Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, Math.min(PROMPT_LANDED_POLL_MS, deadline - Date.now())));
  }
};

// createWorktree returns while the worktree is still being populated in the
// background (git reset --hard after a --no-checkout add). Dispatching a
// prompt into a half-populated directory makes opencode's run die with
// UnknownError (agent and config files are not there yet), so wait until the
// bootstrap reaches git-ready (population done) or fails before creating the
// session and dispatching.
const WORKTREE_BOOTSTRAP_TIMEOUT_MS = 60_000;
const WORKTREE_BOOTSTRAP_POLL_MS = 150;

const waitForWorktreeBootstrapReady = async ({ directory }) => {
  const deadline = Date.now() + WORKTREE_BOOTSTRAP_TIMEOUT_MS;
  for (;;) {
    const status = await getWorktreeBootstrapStatus(directory);
    if (status?.status === 'failed') {
      throw new OpenChamberControlError(`Worktree bootstrap failed: ${status.error || 'unknown error'}`, 500);
    }
    const phase = status?.phase;
    if (status?.status === 'ready' || phase === 'git-ready' || phase === 'setup-ready') return;
    if (Date.now() >= deadline) {
      throw new OpenChamberControlError('Timed out waiting for the worktree bootstrap', 500);
    }
    await new Promise((resolve) => setTimeout(resolve, WORKTREE_BOOTSTRAP_POLL_MS));
  }
};

const latestUserMessageID = async ({ client, sessionID, directory }) => {
  let response;
  try {
    response = await client.session.messages({ sessionID, directory, limit: 100 });
  } catch {
    return { ok: false, messageID: null };
  }
  const messages = Array.isArray(response?.data) ? response.data : [];
  let latest = null;
  for (const message of messages) {
    const info = message?.info;
    if (info?.role !== 'user') continue;
    if (!latest || (info.time?.created || 0) >= (latest.time?.created || 0)) latest = info;
  }
  return { ok: true, messageID: asNonEmptyString(latest?.id) };
};

// `prompt_async` answers 204 as soon as OpenCode forks the run, and every later
// failure is reported only on the session event stream. Confirm the prompt was
// actually recorded so `promptDispatched` never claims a dispatch that vanished.
const waitForPromptLanded = async ({ client, sessionID, directory, baselineUserMessageID }) => {
  const deadline = Date.now() + PROMPT_LANDED_TIMEOUT_MS;
  for (;;) {
    const latest = await latestUserMessageID({ client, sessionID, directory });
    // A failed lookup is not authoritative evidence that the prompt was lost.
    if (!latest.ok) return true;
    if (latest.messageID && latest.messageID !== baselineUserMessageID) return true;
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, PROMPT_LANDED_POLL_MS));
  }
};

const resolveWorktreeInput = (payload) => {
  if (!payload?.worktree || typeof payload.worktree !== 'object') return null;
  const name = asNonEmptyString(payload.worktree.name);
  if (!name) return null;
  const branchName = asNonEmptyString(payload.worktree.branchName);
  const startRef = asNonEmptyString(payload.worktree.startRef);
  return {
    mode: 'new',
    name,
    ...(branchName ? { branchName } : {}),
    ...(startRef ? { startRef } : {}),
    ...(typeof payload.setUpstream === 'boolean' ? { setUpstream: payload.setUpstream } : {}),
  };
};

export const createOpenChamberSessionService = (dependencies) => {
  const {
    readSettingsFromDiskMigrated,
    sanitizeProjects,
    validateDirectoryPath,
    buildOpenCodeUrl,
    getOpenCodeAuthHeaders,
    waitForOpenCodeReady,
    emitSessionCreatedEvent,
    createSessionGoal: createSessionGoalOverride,
    sessionKnowledgeRuntime = null,
    // Auto routing. Prompts dispatched here go straight to OpenCode, not
    // through the proxy that rewrites the Auto sentinel, so the same hook runs
    // on the body before it is sent. Null when routing is not wired in.
    resolvePromptBody = null,
    sessionCreateClaimDirectory,
    sessionCreateClaimStore,
    serviceInstanceId: serviceInstanceIdOverride,
    isOwnerProcessAlive: isOwnerProcessAliveOverride,
  } = dependencies;
  const claimStore = sessionCreateClaimStore || createSessionCreateClaimStore({ directory: sessionCreateClaimDirectory });
  const serviceInstanceId = asNonEmptyString(serviceInstanceIdOverride) || randomUUID();
  const isOwnerProcessAlive = isOwnerProcessAliveOverride || ((pid) => {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      return error?.code === 'EPERM';
    }
  });

  // Last user message of an existing session, as a selection to reuse. Returns
  // null when the session has no user message carrying a model.
  const fetchLastUserSelection = async ({ client, sessionID, directory }) => {
    try {
      const response = await client.session.messages({ sessionID, directory, limit: 20 });
      const records = Array.isArray(response?.data) ? response.data : [];
      for (let index = records.length - 1; index >= 0; index -= 1) {
        const info = records[index]?.info;
        if (info?.role !== 'user') continue;
        const providerID = asNonEmptyString(info.model?.providerID);
        const modelID = asNonEmptyString(info.model?.modelID);
        if (!providerID || !modelID) continue;
        return {
          model: { providerID, modelID },
          agent: asNonEmptyString(info.agent),
          variant: asNonEmptyString(info.model?.variant),
        };
      }
    } catch {
    }
    return null;
  };

  // Explicit model/agent/variant are never checked by `prompt_async`: an unknown
  // agent makes the forked run fail silently, leaving a session with no message.
  // Reject them before any session, worktree, or goal side effect happens.
  const validateRequestedSelection = async ({ directory, requestedModel, requestedAgent, requestedVariant }) => {
    if (!requestedModel && !requestedAgent && !requestedVariant) return;
    const authHeaders = getOpenCodeAuthHeaders();
    const { providers, agents } = await fetchSelectionInputs({
      buildOpenCodeUrl,
      authHeaders,
      directory,
      readSettingsFromDiskMigrated,
    });

    // An empty list means the lookup failed or returned nothing authoritative;
    // it must not turn a valid selection into a rejection.
    if (requestedAgent && agents.length > 0) {
      const agent = agents.find((entry) => entry?.name === requestedAgent) || null;
      if (!agent) {
        throw new OpenChamberControlError(`Unknown agent '${requestedAgent}' for ${directory}`, 400);
      }
      if (!isPrimaryAgentMode(agent.mode)) {
        throw new OpenChamberControlError(`Agent '${requestedAgent}' is a subagent and cannot receive a prompt directly`, 400);
      }
    }

    if (requestedModel && providers.length > 0) {
      if (!hasProviderModel(providers, requestedModel.providerID, requestedModel.modelID)) {
        throw new OpenChamberControlError(
          `Unknown model '${requestedModel.providerID}/${requestedModel.modelID}' for ${directory}`,
          400,
        );
      }
      if (requestedVariant
        && !resolveVariant(providers, requestedModel.providerID, requestedModel.modelID, requestedVariant)) {
        throw new OpenChamberControlError(
          `Unknown variant '${requestedVariant}' for model '${requestedModel.providerID}/${requestedModel.modelID}'`,
          400,
        );
      }
    }
  };

  const dispatchPrompt = async ({
    client,
    baseUrl,
    authHeaders,
    sessionID,
    directory,
    projectId,
    prompt,
    goalInput,
    requestedModel,
    requestedAgent,
    requestedVariant,
    reuseSessionSelection = false,
  }) => {
    let model = requestedModel;
    let agent = requestedAgent;
    let variant = requestedVariant;
    if (reuseSessionSelection && (!model || !agent)) {
      const previous = await fetchLastUserSelection({ client, sessionID, directory });
      if (previous) {
        if (!model && previous.model) {
          model = previous.model;
          if (variant == null) variant = previous.variant ?? undefined;
        }
        if (!agent && previous.agent) agent = previous.agent;
      }
    }
    if (!model || !agent) {
      const inputs = await fetchSelectionInputs({
        buildOpenCodeUrl,
        authHeaders,
        directory,
        readSettingsFromDiskMigrated,
      });
      const defaults = resolveDefaultSelection({
        ...inputs,
        projectDefaults: resolveProjectDefaults(inputs.settings, directory, projectId),
      });
      if (!model) {
        model = defaults.model;
        if (variant == null) variant = defaults.variant;
      }
      agent = agent || defaults.agent;
    }
    if (!model) {
      const error = new Error('No model is configured or available for the requested directory');
      error.statusCode = 400;
      throw error;
    }

    const expandedPrompt = expandSnippets(prompt, directory);
    const parsedCommand = parseScheduledCommandPrompt(prompt);
    let resolvedCommand = null;
    if (parsedCommand) {
      try {
        const response = await client.command.list({ directory });
        const commands = Array.isArray(response?.data) ? response.data : [];
        const command = commands.find((candidate) => candidate?.name === parsedCommand.command);
        if (command) resolvedCommand = { ...parsedCommand, template: command.template };
      } catch {
      }
    }
    if (goalInput.enabled) {
      const commandObjective = resolvedCommand
        ? expandCommandGoalObjective(resolvedCommand.template, resolvedCommand.arguments)
        : null;
      await (createSessionGoalOverride || createSessionGoal)({
        baseUrl,
        authHeaders,
        sessionID,
        directory,
        objective: commandObjective ?? expandedPrompt,
        tokenBudget: goalInput.tokenBudget,
        providerID: model.providerID,
        modelID: model.modelID,
        onWarning: (message, error) => console.warn(`[OpenChamberSessions] ${message}:`, error?.message || error),
      });
    }

    const markGoalPartial = (error) => {
      if (goalInput.enabled && error && typeof error === 'object') error.goalConfigured = true;
      return error;
    };

    if (resolvedCommand) {
      try {
        await client.session.command({
          sessionID,
          directory,
          command: resolvedCommand.command,
          arguments: resolvedCommand.arguments,
          ...(agent ? { agent } : {}),
          model: `${model.providerID}/${model.modelID}`,
          ...(variant ? { variant } : {}),
        });
      } catch (error) {
        throw markGoalPartial(error);
      }
    } else {
      const baseline = await latestUserMessageID({ client, sessionID, directory });
      // A session the agent dispatched has no UI to attach the project's
      // standing context, so it is asked for here. Never fails the dispatch:
      // a session that runs without its background beats one that never runs.
      const knowledge = sessionKnowledgeRuntime
        ? await sessionKnowledgeRuntime.resolvePendingForSession(sessionID, directory)
          .catch(() => ({ text: '', signature: '' }))
        : { text: '', signature: '' };
      const payload = {
        model,
        ...(agent ? { agent } : {}),
        ...(variant ? { variant } : {}),
        parts: [
          ...(knowledge.text ? [{ type: 'text', text: knowledge.text, synthetic: true }] : []),
          { type: 'text', text: expandedPrompt },
          ...(goalInput.enabled
            ? [{ type: 'text', text: buildGoalIntroText(goalInput.tokenBudget), synthetic: true }]
            : []),
        ],
      };
      await resolvePromptBody?.(payload, { sessionId: sessionID, directory });
      try {
        await runPromptAsync({ baseUrl, authHeaders, sessionID, directory, payload });
      } catch (error) {
        throw markGoalPartial(error);
      }
      if (knowledge.text && sessionKnowledgeRuntime) {
        // After the prompt is accepted, so a rejected dispatch carries it again.
        await sessionKnowledgeRuntime.recordDelivered(sessionID, directory, knowledge.signature)
          .catch(() => undefined);
      }
      const landed = await waitForPromptLanded({
        client,
        sessionID,
        directory,
        baselineUserMessageID: baseline.messageID,
      });
      if (!landed) {
        return {
          model,
          agent,
          variant,
          promptDispatched: false,
          dispatchedAsCommand: false,
          promptError: 'OpenCode accepted the prompt but it never appeared in the session',
        };
      }
    }

    return { model, agent, variant, promptDispatched: true, dispatchedAsCommand: Boolean(resolvedCommand) };
  };

  /**
   * Archive a batch of sessions in one request.
   *
   * The UI archives every session linked to a worktree before removing it.
   * Doing that from the browser costs one request per session plus a store
   * reconciliation between each of them, which is what made deleting a
   * worktree with many sessions take tens of seconds. Here the batch stays on
   * the server, next to OpenCode, and the client reconciles once.
   *
   * Sessions are updated one at a time on purpose: they are archived against a
   * single OpenCode instance, and a fan-out of concurrent writes would trade a
   * UI stall for server event-loop starvation. One failed session never stops
   * the batch — it is reported in `failedIds` while the rest still archive, so
   * callers keep the partial-failure behaviour they already show.
   */
  const archive = async (payload = {}) => {
    const parsed = parseArchiveRequest(payload);
    if (!parsed.ok) {
      throw new OpenChamberControlError(parsed.error, 400);
    }

    const resolvedDirectory = await resolveRequestedDirectory({
      payload,
      readSettingsFromDiskMigrated,
      sanitizeProjects,
      validateDirectoryPath,
    });
    if (!resolvedDirectory.ok) {
      throw new OpenChamberControlError(resolvedDirectory.error, resolvedDirectory.status || 400);
    }

    if (typeof waitForOpenCodeReady === 'function') await waitForOpenCodeReady(10_000, 250);

    const directory = resolvedDirectory.directory;
    const baseUrl = buildOpenCodeUrl('/', '').replace(/\/$/, '');
    const client = createOpencodeClient({ baseUrl, headers: getOpenCodeAuthHeaders() });

    const archived = [];
    const failedIds = [];
    for (const sessionID of parsed.ids) {
      try {
        const response = await client.session.update({
          sessionID,
          directory,
          time: { archived: parsed.archivedAt },
        });
        const session = response?.data;
        if (session?.id) archived.push(session);
        else failedIds.push(sessionID);
      } catch (error) {
        console.warn('[OpenChamberSessions] failed to archive session', sessionID, error);
        failedIds.push(sessionID);
      }
    }

    return { directory, archived, failedIds };
  };

  const keyedCreates = new Map();

  const createKeyed = async ({ idempotencyKey, fingerprint, title, prompt, model, agent, variant, resolvedDirectory, fromSessionID, recovery }) => {
    const directory = resolvedDirectory.directory;
    const baseUrl = buildOpenCodeUrl('/', '').replace(/\/$/, '');
    const authHeaders = getOpenCodeAuthHeaders();
    const client = createOpencodeClient({ baseUrl, headers: authHeaders });
    let lineageSource = fromSessionID ? 'captured' : 'missing';
    let boundSender = null;
    const resultFor = (sessionID, dispatch, reused = false) => ({
      sessionId: sessionID,
      directory: resolvedDirectory.wireDirectory || directory,
      requestedDirectory: resolvedDirectory.wireDirectory || directory,
      handoffFromSessionId: boundSender,
      lineageSource,
      ...(resolvedDirectory.projectId ? { projectId: resolvedDirectory.projectId } : {}),
      ...(title ? { title } : {}),
      model: dispatch.model || model || null,
      agent: dispatch.agent || agent || null,
      variant: dispatch.variant || variant || null,
      ...(dispatch.messageID ? { messageID: dispatch.messageID } : {}),
      promptDispatched: dispatch.promptDispatched === true,
      ...(dispatch.promptError ? { promptError: dispatch.promptError } : {}),
      dispatchedAsCommand: dispatch.dispatchedAsCommand === true,
      ...(reused ? { reused: true } : {}),
    });
    const compactDispatch = (dispatch) => ({
      promptDispatched: dispatch.promptDispatched === true,
      dispatchedAsCommand: dispatch.dispatchedAsCommand === true,
      ...(dispatch.promptError ? { promptError: dispatch.promptError } : {}),
    });
    const ambiguousDispatch = (sessionID, action = 'dispatch-ambiguous') => {
      throw new OpenChamberControlError('Session dispatch outcome is ambiguous and will not be replayed', 409, {
        partial: true,
        partialAction: action,
        sessionId: sessionID,
        directory,
      });
    };
    const ambiguousState = (state, action = 'keyed-session-ambiguous') => {
      throw new OpenChamberControlError('Keyed session outcome is ambiguous and will not be replayed', 409, {
        partial: true,
        partialAction: action,
        ...(state.sessionID ? { sessionId: state.sessionID } : {}),
        directory,
      });
    };
    const verifyState = (state) => {
      if (state.fingerprint !== fingerprint || state.directory !== directory) {
        throw new OpenChamberControlError('Idempotency key was already used for a different request', 409);
      }
      if ((state.fromSessionID || null) !== fromSessionID && !recovery) {
        throw new OpenChamberControlError('Handoff sender does not match the original claim', 409);
      }
    };
    const findGlobal = async () => {
      const matches = await boundedRead((signal) => listKeyedSessions({ baseUrl, authHeaders, idempotencyKey, signal }));
      if (matches.length > 1) throw new OpenChamberControlError('Multiple sessions use this idempotency key', 409);
      return matches[0] || null;
    };
    const reconcileGlobal = async (state) => {
      const session = await findGlobal();
      if (!session) return null;
      const record = sessionCreateRecord(session);
      const sessionID = asNonEmptyString(session?.id);
      if (!record || !sessionID || isArchivedSession(session)) return ambiguousDispatch(sessionID, 'keyed-session-ambiguous');
      if (session?.directory !== directory || record.requestFingerprint !== fingerprint) {
        throw new OpenChamberControlError('Idempotency key was already used for a different request', 409);
      }
      if ((record.fromSessionID || null) !== (state.fromSessionID || null)) {
        throw new OpenChamberControlError('Handoff sender metadata does not match the claim', 409);
      }
      if (record.phase === 'dispatched' && isRecord(record.dispatchResult)) {
        return { result: resultFor(sessionID, record.dispatchResult, true) };
      }
      if (record.phase !== 'created' || state.phase === 'claimed' && record.hasPrompt === true) {
        return ambiguousDispatch(sessionID, 'keyed-session-ambiguous');
      }
      return { sessionID };
    };
    const verifyReceiver = async (state, allowArchived = false) => {
      const session = await findGlobal();
      const record = sessionCreateRecord(session);
      if (!session || session.id !== state.sessionID || session.directory !== directory
        || record?.requestFingerprint !== fingerprint || (record.fromSessionID || null) !== (state.fromSessionID || null)) {
        throw new OpenChamberControlError('Unable to verify the original keyed receiver and lineage', 409);
      }
      if (!allowArchived && isArchivedSession(session)) return ambiguousDispatch(state.sessionID, 'keyed-session-archived');
      return session;
    };
    const prepareHandoff = async (originalSelection) => {
      const parsed = parseScheduledCommandPrompt(prompt);
      if (!parsed) throw new OpenChamberControlError('Recovery requires the original slash command', 400);
      const response = await boundedRead((signal) => client.command.list({ directory }, { signal }));
      if (response?.error || !Array.isArray(response?.data)
        || response.data.filter((entry) => entry?.name === parsed.command).length !== 1) {
        throw new OpenChamberControlError('Handoff command discovery failed; literal prompt fallback is disabled', 409);
      }
      let selection = originalSelection || { model, agent, variant: variant || null };
      if (!selection.model || !selection.agent) {
        const defaults = resolveDefaultSelection(await fetchSelectionInputs({
          buildOpenCodeUrl, authHeaders, directory, readSettingsFromDiskMigrated,
        }));
        selection = { model: model || defaults.model, agent: agent || defaults.agent, variant: variant || (!model ? defaults.variant : null) || null };
      }
      if (!selection.model || !selection.agent) throw new OpenChamberControlError('Handoff selection is unavailable', 409);
      return { parsed, selection };
    };
    const reconcileHandoff = async (state, attempt = state, reused = true) => {
      if (!attempt.messageID || !attempt.selection || !await observeHandoff({
        client, sessionID: state.sessionID, directory, messageID: attempt.messageID, selection: attempt.selection,
      })) return ambiguousDispatch(state.sessionID, 'dispatch-unknown');
      return resultFor(state.sessionID, { ...attempt.selection, messageID: attempt.messageID, promptDispatched: true, dispatchedAsCommand: true }, reused);
    };
    const invokeHandoff = async (state, attempt, parsed) => {
      let failed = false;
      // Attach rejection handling immediately; the command intentionally outlives
      // this HTTP request. Never replay it, even when observation times out.
      Promise.resolve().then(() => client.session.command({
        sessionID: state.sessionID,
        directory,
        messageID: attempt.messageID,
        command: parsed.command,
        arguments: parsed.arguments,
        agent: attempt.selection.agent,
        model: `${attempt.selection.model.providerID}/${attempt.selection.model.modelID}`,
        ...(attempt.selection.variant ? { variant: attempt.selection.variant } : {}),
      })).then((response) => { failed = Boolean(response?.error); }, () => { failed = true; });
      const accepted = await observeHandoff({
        client, sessionID: state.sessionID, directory, messageID: attempt.messageID, selection: attempt.selection, failed: () => failed,
      });
      if (!accepted) return ambiguousDispatch(state.sessionID, 'dispatch-unknown');
      const dispatch = { ...attempt.selection, messageID: attempt.messageID, promptDispatched: true, dispatchedAsCommand: true };
      await claimStore.write({ ...state, phase: 'dispatched', dispatchResult: compactDispatch(dispatch), updatedAt: Date.now() });
      return resultFor(state.sessionID, dispatch);
    };
    const dispatchHandoff = async (state) => {
      const { parsed, selection } = await prepareHandoff();
      const dispatching = await claimStore.write({
        ...state, phase: 'dispatching', messageID: `msg_${randomUUID().replaceAll('-', '')}`, selection, updatedAt: Date.now(),
      });
      return invokeHandoff(dispatching, dispatching, parsed);
    };
    const checkpoint = async (sessionID) => {
      const response = await boundedRead((signal) => client.session.messages({ sessionID, directory }, { signal }));
      if (response?.error || !Array.isArray(response?.data) || response.data.some((message) => message?.info?.sessionID !== sessionID)) {
        throw new OpenChamberControlError('Unable to read the complete receiver transcript', 409);
      }
      return createHash('sha256').update(JSON.stringify(response.data)).digest('hex');
    };
    const requireIdleCheckpoint = async (state) => {
      const response = await boundedRead((signal) => client.session.status({ directory }, { signal }));
      // OpenCode 1.18.29 deletes idle entries from its authoritative directory
      // status map. Absence means idle only after a successful complete read.
      if (response?.error || !isRecord(response?.data)
        || Object.prototype.hasOwnProperty.call(response.data, state.sessionID) && response.data[state.sessionID]?.type !== 'idle') {
        throw new OpenChamberControlError('Recovery requires authoritative idle status', 409);
      }
      if (await checkpoint(state.sessionID) !== recovery.transcriptCheckpoint) {
        throw new OpenChamberControlError('Receiver transcript checkpoint changed', 409);
      }
    };
    const recoverHandoff = async (state) => {
      const admission = recovery?.admission;
      const refs = admission?.receiptRefs;
      if (!fromSessionID || recovery.sessionId !== state.sessionID || recovery.requestFingerprint !== fingerprint
        || !/^[a-f0-9]{64}$/.test(recovery.transcriptCheckpoint || '')
        || admission?.admitted !== true || admission.fromSessionID !== fromSessionID || admission.receiverSessionID !== state.sessionID
        || !Array.isArray(refs) || refs.length < 1 || refs.length > 10
        || refs.some((ref) => typeof ref !== 'string' || !ref.trim() || ref.length > 512)) {
        throw new OpenChamberControlError('Recovery requires original identity, checkpoint, and parent admission receipt references', 400);
      }
      if (state.fromSessionID && state.fromSessionID !== fromSessionID) {
        throw new OpenChamberControlError('Recovery cannot change captured lineage', 409);
      }
      const migration = recovery.lineageMigration;
      if (!state.fromSessionID && (migration?.fromSessionID !== fromSessionID
        || typeof migration.originalSenderEvidenceRef !== 'string'
        || !migration.originalSenderEvidenceRef.trim() || migration.originalSenderEvidenceRef.length > 512)) {
        throw new OpenChamberControlError('Legacy lineage requires an explicit original-sender evidence migration', 409);
      }
      if (!state.fromSessionID) lineageSource = 'explicit-migration';
      const audit = {
        fromSessionID,
        transcriptCheckpoint: recovery.transcriptCheckpoint,
        admission: { admitted: true, fromSessionID, receiverSessionID: state.sessionID, receiptRefs: refs },
        ...(!state.fromSessionID ? { lineageMigration: { fromSessionID, originalSenderEvidenceRef: migration.originalSenderEvidenceRef } } : {}),
      };
      const requestHash = createHash('sha256').update(JSON.stringify(audit)).digest('hex');
      const session = await verifyReceiver(state, true);
      if (state.recovery) {
        if (state.recovery.requestHash !== requestHash) throw new OpenChamberControlError('Recovery attempt is immutable', 409);
        boundSender = state.recovery.fromSessionID;
        if (isArchivedSession(session)) return ambiguousDispatch(state.sessionID, 'recovery-unknown');
        return reconcileHandoff(state, state.recovery);
      }
      if (!isArchivedSession(session)) throw new OpenChamberControlError('Recovery requires an archived receiver', 409);
      await requireIdleCheckpoint(state);
      await validateRequestedSelection({ directory, requestedModel: model, requestedAgent: agent, requestedVariant: variant });
      const { parsed, selection } = await prepareHandoff(state.selection);
      const attempt = { ...audit, requestHash, messageID: `msg_${randomUUID().replaceAll('-', '')}`, selection, reservedAt: Date.now() };
      // Reservation precedes every mutation. Any crash from here consumes the
      // one attempt, including a crash before unarchive actually reaches OpenCode.
      const reserved = await claimStore.write({ ...state, recovery: attempt, updatedAt: Date.now() });
      boundSender = reserved.recovery.fromSessionID;
      try {
        await requireIdleCheckpoint(state);
        // Stop waiting, not the possible mutation. The reservation is consumed
        // and the key lock is released on timeout; retries must never resend.
        const updated = await boundedRead(() => client.session.update({ sessionID: state.sessionID, directory, time: { archived: 0 } }), PROMPT_LANDED_TIMEOUT_MS, false);
        if (updated?.error) return ambiguousDispatch(state.sessionID, 'recovery-unknown');
        const readback = await boundedRead((signal) => client.session.get({ sessionID: state.sessionID, directory }, { signal }));
        const readbackRecord = sessionCreateRecord(readback?.data);
        if (readback?.error || readback?.data?.id !== state.sessionID || readback.data.directory !== directory
          || readbackRecord?.requestFingerprint !== fingerprint || readbackRecord.idempotencyKey !== idempotencyKey
          || (readbackRecord.fromSessionID || null) !== (state.fromSessionID || null)
          || readback.data.time?.archived !== 0 || isArchivedSession(readback.data)) return ambiguousDispatch(state.sessionID, 'recovery-unknown');
        await requireIdleCheckpoint(state);
        return await invokeHandoff(reserved, attempt, parsed);
      } catch {
        return ambiguousDispatch(state.sessionID, 'recovery-unknown');
      }
    };
    const dispatchCreated = async (state) => {
      let dispatch = { model, agent, variant, promptDispatched: false, dispatchedAsCommand: false };
      if (prompt) {
        await validateRequestedSelection({ directory, requestedModel: model, requestedAgent: agent, requestedVariant: variant });
        if (parseScheduledCommandPrompt(prompt)) return dispatchHandoff(state);
        const dispatching = await claimStore.write({ ...state, phase: 'dispatching', updatedAt: Date.now() });
        try {
          dispatch = await dispatchPrompt({
            client,
            baseUrl,
            authHeaders,
            sessionID: state.sessionID,
            directory,
            prompt,
            goalInput: { enabled: false, tokenBudget: null },
            requestedModel: model,
            requestedAgent: agent,
            requestedVariant: variant,
          });
        } catch (error) {
          await claimStore.write({ ...dispatching, phase: 'dispatch-unknown', updatedAt: Date.now() }).catch(() => undefined);
          throw new OpenChamberControlError(error instanceof Error ? error.message : 'Session dispatch failed', Number(error?.statusCode) || 500, {
            partial: true, partialAction: 'dispatch-unknown', sessionId: state.sessionID, directory,
          });
        }
        if (!dispatch.promptDispatched) return ambiguousDispatch(state.sessionID, 'dispatch-accepted');
      }
      await claimStore.write({ ...state, phase: 'dispatched', updatedAt: Date.now(), dispatchResult: compactDispatch(dispatch) });
      return resultFor(state.sessionID, dispatch);
    };
    const persistCreated = async (state, sessionID) => claimStore.write({
      ...state,
      ownerInstanceId: serviceInstanceId,
      ownerPid: process.pid,
      phase: 'created',
      sessionID,
      updatedAt: Date.now(),
    });
    const recoverVisible = async (state) => {
      const global = await reconcileGlobal(state);
      if (!global) return null;
      if (global.result) return global;
      return { state: await persistCreated(state, global.sessionID) };
    };
    const ownerIsLive = async (state) => {
      if (state.ownerInstanceId === serviceInstanceId) return true;
      return Boolean(await isOwnerProcessAlive(state.ownerPid));
    };
    const pendingState = (state) => ambiguousState(state, 'keyed-session-pending');
    const takeOwnership = async (state) => claimStore.write({
      ...state,
      ownerInstanceId: serviceInstanceId,
      ownerPid: process.pid,
      updatedAt: Date.now(),
    });
    const resumeClaim = async (state, ownsClaim = false) => {
      verifyState(state);
      boundSender = state.fromSessionID || null;
      if (recovery) return recoverHandoff(state);
      if (state.phase === 'dispatched' || state.phase === 'dispatching' || state.phase === 'dispatch-unknown' || state.recovery) {
        await verifyReceiver(state);
        if (state.recovery) return ambiguousDispatch(state.sessionID, 'explicit-recovery-required');
        if (state.messageID && state.selection) return reconcileHandoff(state);
        if (state.phase === 'dispatched' && isRecord(state.dispatchResult)) return resultFor(state.sessionID, state.dispatchResult, true);
        return ambiguousDispatch(state.sessionID);
      }

      const sameOwner = state.ownerInstanceId === serviceInstanceId;
      if (!sameOwner && await ownerIsLive(state)) return pendingState(state);

      if (state.phase === 'created' && state.sessionID) {
        await verifyReceiver(state);
        if (!sameOwner) {
          const recovered = await reconcileGlobal(state);
          if (recovered?.result) return recovered.result;
          if (!recovered || recovered.sessionID !== state.sessionID) return pendingState(state);
        }
        const created = sameOwner ? state : await persistCreated(state, state.sessionID);
        return dispatchCreated(created);
      }
      if (state.phase === 'creating') {
        const recovered = await recoverVisible(state);
        if (recovered?.result) return recovered.result;
        if (recovered?.state) return dispatchCreated(recovered.state);
        return ambiguousState(state, 'keyed-create-ambiguous');
      }
      if (state.phase === 'claimed') {
        const recovered = await recoverVisible(state);
        if (recovered?.result) return recovered.result;
        if (recovered?.state) return dispatchCreated(recovered.state);
        if (!sameOwner || !ownsClaim) state = await takeOwnership(state);
        if (prompt) await validateRequestedSelection({ directory, requestedModel: model, requestedAgent: agent, requestedVariant: variant });
        const creating = await claimStore.write({ ...state, phase: 'creating', updatedAt: Date.now() });
        let sessionID;
        try {
          const metadataRecord = {
            version: SESSION_CREATE_CLAIM_VERSION,
            idempotencyKey,
            requestFingerprint: fingerprint,
            phase: 'created',
            hasPrompt: Boolean(prompt),
            ...(fromSessionID ? { fromSessionID } : {}),
            createdAt: creating.createdAt,
          };
          sessionID = await createSession({
            baseUrl,
            authHeaders,
            directory,
            ...(title ? { title } : {}),
            metadata: { openchamber: { [SESSION_CREATE_METADATA_KEY]: metadataRecord } },
          });
        } catch {
          const recovered = await recoverVisible(creating);
          if (recovered?.result) return recovered.result;
          if (recovered?.state) return dispatchCreated(recovered.state);
          return ambiguousState(creating, 'keyed-create-ambiguous');
        }
        return dispatchCreated(await persistCreated(creating, sessionID));
      }
      return pendingState(state);
    };

    const createdAt = Date.now();
    const initialState = {
      version: SESSION_CREATE_CLAIM_VERSION,
      key: idempotencyKey,
      fingerprint,
      directory,
      ...(fromSessionID ? { fromSessionID } : {}),
      ownerInstanceId: serviceInstanceId,
      ownerPid: process.pid,
      phase: 'claimed',
      createdAt,
      updatedAt: createdAt,
    };
    const lock = await claimStore.acquireLock(idempotencyKey, serviceInstanceId, isOwnerProcessAlive);
    if (!lock.acquired) return pendingState({});
    try {
      if (recovery) {
        const state = await claimStore.read(idempotencyKey);
        if (!state) throw new OpenChamberControlError('Recovery requires the original durable claim', 409);
        return await resumeClaim(state);
      }
      const claim = await claimStore.claim(initialState);
      return await resumeClaim(claim.state, claim.owner);
    } finally {
      await lock.release();
    }
  };

  const create = async (payload = {}, context = {}) => {
    const fromSessionID = handoffSender(context.fromSessionID);
    const recovery = context.recovery;
    const suppliedKey = payload?.idempotencyKey;
    const idempotencyKey = suppliedKey === undefined ? null : asNonEmptyString(suppliedKey);
    if (suppliedKey !== undefined && (!idempotencyKey || idempotencyKey.length > 512)) {
      throw new OpenChamberControlError('idempotencyKey must be a non-empty string of at most 512 characters', 400);
    }
    if ((fromSessionID || recovery) && !idempotencyKey) throw new OpenChamberControlError('Handoff requires idempotencyKey', 400);
    if (idempotencyKey?.startsWith('notion-loop:v1:') && !fromSessionID
      && !await claimStore.read(idempotencyKey)) {
      throw new OpenChamberControlError('New notion-loop handoffs require x-openchamber-handoff-from-session-id', 400);
    }
    if (idempotencyKey && (Object.prototype.hasOwnProperty.call(payload, 'worktree') || Object.prototype.hasOwnProperty.call(payload, 'goal'))) {
      throw new OpenChamberControlError('idempotencyKey requests cannot use worktree or goal', 400);
    }
    const title = asNonEmptyString(payload.title);
    const prompt = asNonEmptyString(payload.prompt);
    const goalInput = resolveGoalInput(payload, prompt);
    if (!goalInput.ok) {
      throw new OpenChamberControlError(goalInput.error, 400);
    }
    const model = resolveRequestedModel(payload);
    const agent = asNonEmptyString(payload.agent);
    const variant = asNonEmptyString(payload.variant);

    const resolvedDirectory = await resolveRequestedDirectory({
      payload,
      readSettingsFromDiskMigrated,
      sanitizeProjects,
      validateDirectoryPath,
    });
    if (!resolvedDirectory.ok) {
      throw new OpenChamberControlError(resolvedDirectory.error, resolvedDirectory.status || 400);
    }

    if (idempotencyKey) {
      const fingerprint = requestFingerprint({
        directory: resolvedDirectory.directory,
        title,
        prompt,
        model,
        agent,
        variant,
      });
      const inFlight = keyedCreates.get(idempotencyKey);
      if (inFlight) {
        if (inFlight.fingerprint !== fingerprint || inFlight.fromSessionID !== fromSessionID || recovery || inFlight.recovery) {
          throw new OpenChamberControlError('Idempotency key was already used for a different request', 409);
        }
        return inFlight.promise;
      }
      const promise = (async () => {
        if (typeof waitForOpenCodeReady === 'function') await waitForOpenCodeReady(10_000, 250);
        return createKeyed({ idempotencyKey, fingerprint, title, prompt, model, agent, variant, resolvedDirectory, fromSessionID, recovery });
      })();
      keyedCreates.set(idempotencyKey, { fingerprint, fromSessionID, recovery: Boolean(recovery), promise });
      try {
        return await promise;
      } finally {
        if (keyedCreates.get(idempotencyKey)?.promise === promise) keyedCreates.delete(idempotencyKey);
      }
    }

    const worktreeInput = resolveWorktreeInput(payload);
    let worktree = null;
    let sessionDirectory = resolvedDirectory.directory;
    if (payload?.worktree && !worktreeInput) {
      throw new OpenChamberControlError('worktree.name is required when worktree is provided', 400);
    }

    if (typeof waitForOpenCodeReady === 'function') await waitForOpenCodeReady(10_000, 250);

    if (prompt) {
      await validateRequestedSelection({
        directory: resolvedDirectory.directory,
        requestedModel: model,
        requestedAgent: agent,
        requestedVariant: variant,
      });
    }

    if (worktreeInput) {
      worktree = await createWorktree(resolvedDirectory.directory, worktreeInput);
      sessionDirectory = worktree.path;
      await waitForWorktreeBootstrapReady({ directory: sessionDirectory });
    }

    const baseUrl = buildOpenCodeUrl('/', '').replace(/\/$/, '');
    const authHeaders = getOpenCodeAuthHeaders();
    const client = createOpencodeClient({ baseUrl, headers: authHeaders });
    const sessionID = await createSession({
      client,
      baseUrl,
      authHeaders,
      directory: sessionDirectory,
      ...(title ? { title } : {}),
    });

    let dispatch = { model, agent, variant, promptDispatched: false, dispatchedAsCommand: false };
    if (prompt) {
      dispatch = await dispatchPrompt({
        client,
        baseUrl,
        authHeaders,
        sessionID,
        directory: sessionDirectory,
        projectId: resolvedDirectory.projectId,
        prompt,
        goalInput,
        requestedModel: model,
        requestedAgent: agent,
        requestedVariant: variant,
      });
    }

    const result = {
      sessionId: sessionID,
      directory: sessionDirectory,
      ...(resolvedDirectory.projectId ? { projectId: resolvedDirectory.projectId } : {}),
      ...(title ? { title } : {}),
      ...(worktree ? { worktree } : {}),
      ...(prompt && dispatch.model ? { model: dispatch.model } : {}),
      ...(prompt && dispatch.agent ? { agent: dispatch.agent } : {}),
      ...(prompt && dispatch.variant ? { variant: dispatch.variant } : {}),
      promptDispatched: dispatch.promptDispatched,
      ...(dispatch.promptError ? { promptError: dispatch.promptError } : {}),
      dispatchedAsCommand: dispatch.dispatchedAsCommand,
      ...(goalInput.enabled ? { goalEnabled: true } : {}),
      ...(goalInput.tokenBudget ? { goalTokenBudget: goalInput.tokenBudget } : {}),
    };

    try {
      emitSessionCreatedEvent?.({
        sessionID,
        directory: sessionDirectory,
        ...(resolvedDirectory.projectId ? { projectID: resolvedDirectory.projectId } : {}),
        ...(title ? { title } : {}),
        ...(worktree ? { worktree } : {}),
        ...(prompt && dispatch.model ? { model: dispatch.model } : {}),
        ...(prompt && dispatch.agent ? { agent: dispatch.agent } : {}),
        ...(prompt && dispatch.variant ? { variant: dispatch.variant } : {}),
        promptDispatched: dispatch.promptDispatched,
        dispatchedAsCommand: dispatch.dispatchedAsCommand,
        ...(goalInput.enabled ? { goalEnabled: true } : {}),
        ...(goalInput.tokenBudget ? { goalTokenBudget: goalInput.tokenBudget } : {}),
        createdAt: Date.now(),
      });
    } catch {
    }

    return result;
  };

  const runExisting = async (action, sourceSessionId, payload = {}) => {
    const sourceSessionID = asNonEmptyString(sourceSessionId);
    const prompt = asNonEmptyString(payload.prompt);
    if (!sourceSessionID) throw new OpenChamberControlError('sessionId is required', 400);
    if (!prompt) throw new OpenChamberControlError('prompt is required', 400);
    const goalInput = resolveGoalInput(payload, prompt);
    if (!goalInput.ok) throw new OpenChamberControlError(goalInput.error, 400);
    const requestedModel = resolveRequestedModel(payload);

    let targetSessionID = sourceSessionID;
    let targetSession = null;
    let directory = null;
    try {
      const resolvedDirectory = await resolveRequestedDirectory({
        payload,
        readSettingsFromDiskMigrated,
        sanitizeProjects,
        validateDirectoryPath,
      });
      if (!resolvedDirectory.ok) {
        throw new OpenChamberControlError(resolvedDirectory.error, resolvedDirectory.status || 400);
      }
      directory = resolvedDirectory.directory;
      if (typeof waitForOpenCodeReady === 'function') await waitForOpenCodeReady(10_000, 250);

      await validateRequestedSelection({
        directory,
        requestedModel,
        requestedAgent: asNonEmptyString(payload.agent),
        requestedVariant: asNonEmptyString(payload.variant),
      });

      const baseUrl = buildOpenCodeUrl('/', '').replace(/\/$/, '');
      const authHeaders = getOpenCodeAuthHeaders();
      const client = createOpencodeClient({ baseUrl, headers: authHeaders });
      if (action === 'fork') {
        targetSession = await forkSession({
          client,
          sessionID: sourceSessionID,
          directory,
          messageID: asNonEmptyString(payload.messageId) || undefined,
        });
        targetSessionID = targetSession.id;
      }

      const baselineAssistantMessageId = await latestCompletedAssistantMessageID({
        client,
        sessionID: targetSessionID,
        directory,
      });

      const dispatch = await dispatchPrompt({
        client,
        baseUrl,
        authHeaders,
        sessionID: targetSessionID,
        directory,
        projectId: resolvedDirectory.projectId,
        prompt,
        goalInput,
        requestedModel,
        requestedAgent: asNonEmptyString(payload.agent),
        requestedVariant: asNonEmptyString(payload.variant),
        reuseSessionSelection: true,
      });
      const result = {
        action,
        sessionId: targetSessionID,
        directory,
        ...(action === 'fork' ? { sourceSessionId: sourceSessionID } : {}),
        ...(targetSession?.title ? { title: targetSession.title } : {}),
        ...(baselineAssistantMessageId ? { baselineAssistantMessageId } : {}),
        model: dispatch.model,
        ...(dispatch.agent ? { agent: dispatch.agent } : {}),
        ...(dispatch.variant ? { variant: dispatch.variant } : {}),
        promptDispatched: dispatch.promptDispatched,
        ...(dispatch.promptError ? { promptError: dispatch.promptError } : {}),
        dispatchedAsCommand: dispatch.dispatchedAsCommand,
        ...(goalInput.enabled ? { goalEnabled: true } : {}),
        ...(goalInput.tokenBudget ? { goalTokenBudget: goalInput.tokenBudget } : {}),
      };

      if (action === 'fork') {
        try {
          emitSessionCreatedEvent?.({
            sessionID: targetSessionID,
            directory,
            sourceSessionID,
            ...(targetSession?.title ? { title: targetSession.title } : {}),
            model: dispatch.model,
            ...(dispatch.agent ? { agent: dispatch.agent } : {}),
            ...(dispatch.variant ? { variant: dispatch.variant } : {}),
            promptDispatched: dispatch.promptDispatched,
            dispatchedAsCommand: dispatch.dispatchedAsCommand,
            ...(goalInput.enabled ? { goalEnabled: true } : {}),
            ...(goalInput.tokenBudget ? { goalTokenBudget: goalInput.tokenBudget } : {}),
            createdAt: Date.now(),
          });
        } catch {
        }
      }
      return result;
    } catch (error) {
      const statusCode = Number(error?.statusCode) || 500;
      const forkCreated = action === 'fork' && targetSessionID !== sourceSessionID;
      const goalConfigured = error?.goalConfigured === true;
      throw new OpenChamberControlError(
        error instanceof Error ? error.message : `Failed to ${action} session`,
        statusCode,
        {
        ...(forkCreated || goalConfigured
          ? {
            partial: true,
            partialAction: forkCreated ? 'fork-created' : 'goal-configured',
            sessionId: targetSessionID,
            directory,
          }
          : {}),
        },
      );
    }
  };

  return {
    create,
    recover: (payload, context) => create(payload?.original, { ...context, recovery: payload?.recovery || {} }),
    archive,
    send: (sessionID, payload) => runExisting('send', sessionID, payload),
    fork: (sessionID, payload) => runExisting('fork', sessionID, payload),
  };
};

const sendServiceError = (res, error, fallback) => {
  const controlError = asControlError(error, fallback);
  return res.status(controlError.statusCode).json({
    error: controlError.message,
    ...(controlError.partial === true ? {
      partial: true,
      partialAction: controlError.partialAction,
      sessionId: controlError.sessionId,
      directory: controlError.directory,
    } : {}),
  });
};

export const registerOpenChamberSessionRoutes = (app, dependencies) => {
  const service = dependencies.sessionService || createOpenChamberSessionService(dependencies);
  const handoffContext = (req) => {
    const name = 'x-openchamber-handoff-from-session-id';
    const count = req.rawHeaders.filter((value, index) => index % 2 === 0 && value.toLowerCase() === name).length;
    if (count > 1) throw new OpenChamberControlError('Duplicate handoff sender header', 400);
    return { fromSessionID: handoffSender(req.get(name)) };
  };

  app.post('/api/openchamber/sessions', express.json({ limit: '1mb' }), async (req, res) => {
    try {
      return res.json(await service.create(req.body && typeof req.body === 'object' ? req.body : {}, handoffContext(req)));
    } catch (error) {
      console.error('[OpenChamberSessions] failed to create session:', error);
      return sendServiceError(res, error, 'Failed to create session');
    }
  });

  app.post('/api/openchamber/sessions/recover', express.json({ limit: '1mb' }), async (req, res) => {
    try {
      return res.json(await service.recover(req.body, handoffContext(req)));
    } catch (error) {
      return sendServiceError(res, error, 'Failed to recover handoff');
    }
  });

  app.post('/api/openchamber/sessions/archive', express.json({ limit: '1mb' }), async (req, res) => {
    try {
      return res.json(await service.archive(req.body && typeof req.body === 'object' ? req.body : {}));
    } catch (error) {
      console.error('[OpenChamberSessions] failed to archive sessions:', error);
      return sendServiceError(res, error, 'Failed to archive sessions');
    }
  });

  app.post(
    '/api/openchamber/sessions/:sessionId/send',
    express.json({ limit: '1mb' }),
    async (req, res) => {
      try {
        return res.json(await service.send(req.params.sessionId, req.body));
      } catch (error) {
        console.error('[OpenChamberSessions] failed to send session:', error);
        return sendServiceError(res, error, 'Failed to send session');
      }
    },
  );
  app.post(
    '/api/openchamber/sessions/:sessionId/fork',
    express.json({ limit: '1mb' }),
    async (req, res) => {
      try {
        return res.json(await service.fork(req.params.sessionId, req.body));
      } catch (error) {
        console.error('[OpenChamberSessions] failed to fork session:', error);
        return sendServiceError(res, error, 'Failed to fork session');
      }
    },
  );
};
