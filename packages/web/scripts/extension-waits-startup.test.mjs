import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { expect, test } from 'vitest';

const entry = new URL('../server/index.js', import.meta.url).href;
const sessionID = 'ses_startup_wait';

async function until(read, logs) {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const value = await read();
    if (value) return value;
    await delay(20);
  }
  throw new Error(`Startup fixture did not reach the expected state:\n${logs()}`);
}

test('a due wait checks archive state after OpenCode readiness', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'oc-wait-startup-'));
  const data = path.join(root, 'data');
  let infoRequested = false;
  const requests = new Set();
  let waits;
  const readiness = Promise.withResolvers();
  const upstream = createServer(async (req, res) => {
    const route = new URL(req.url, 'http://localhost').pathname;
    requests.add(`${req.method} ${route}`);
    let data = {};
    if (route === '/api/info') {
      infoRequested = true;
      await readiness.promise;
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ version: '2.4.3' }));
      return;
    }
    if (route === '/api/event') {
      res.writeHead(200, { 'content-type': 'text/event-stream' }).write(': fixture\n\n');
      return;
    }
    if (route === '/api/session') data = [];
    if (route === `/api/session/${sessionID}`) data = {
      id: sessionID, projectID: 'global', location: { directory: root }, cost: 0,
      time: { created: 1, updated: 2, archived: 2 },
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    };
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ data }));
  });
  let child;
  let exited;
  let output = '';
  const logs = () => `${output}\nUpstream requests: ${[...requests].join(', ')}\nWaits: ${JSON.stringify(waits)}`;
  try {
    await mkdir(data);
    await writeFile(path.join(data, 'extension-waits.json'), JSON.stringify({ waits: [{
      id: 'wait_startup1', sessionID, directory: null, guestId: null, type: 'timer',
      title: 'Timer', label: '1 min', args: { minutes: 1 }, state: null,
      startedAt: 0, nextCheckAt: 1, wake: null,
    }] }));
    upstream.listen(0, 'localhost');
    await once(upstream, 'listening');
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
      !/^(OPENCHAMBER_|OPENCODE_|XDG_|GIT_|NODE_OPTIONS$|HTTP_PROXY$|HTTPS_PROXY$|ALL_PROXY$)/i.test(name)));
    Object.assign(env, {
      HOME: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root,
      XDG_CONFIG_HOME: root, XDG_DATA_HOME: root, XDG_CACHE_HOME: root, XDG_STATE_HOME: root,
      OPENCHAMBER_DATA_DIR: data, OPENCHAMBER_RELAY_HOST: 'off',
      OPENCODE_HOST: `http://localhost:${upstream.address().port}`, OPENCODE_SKIP_START: 'true',
    });
    child = spawn(process.execPath, ['--input-type=module', '-e', `
      const { startWebUiServer } = await import(${JSON.stringify(entry)});
      const server = await startWebUiServer({ host: 'localhost', port: 0, apiOnly: true, attachSignals: false });
      console.log('fixture-port=' + server.getPort());
      process.stdin.once('data', async () => { await server.stop(); process.exit(0); });
    `], { cwd: root, env, windowsHide: true });
    exited = once(child, 'exit');
    for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => { output += chunk; });
    const port = await until(() => infoRequested && output.match(/fixture-port=(\d+)/)?.[1], logs);
    const waitSnapshot = async () => {
      const response = await fetch(`http://localhost:${port}/api/extension-waits`, { signal: AbortSignal.timeout(1_000) });
      expect(response.status, logs()).toBe(200);
      waits = (await response.json()).waits;
      return waits;
    };
    expect(await waitSnapshot(), logs()).toMatchObject([{ sessionID, status: 'waiting' }]);
    expect(requests).not.toContain(`GET /api/session/${sessionID}`);

    readiness.resolve();
    await until(async () => (await waitSnapshot()).length === 0, logs);
    expect(requests).toContain(`GET /api/session/${sessionID}`);
    expect(requests).not.toContain(`POST /api/session/${sessionID}/synthetic`);
    expect(logs()).not.toContain('OpenCode port is not available');
  } finally {
    readiness.resolve();
    if (child) {
      child.stdin.on('error', () => {});
      child.stdin.end('shutdown\n');
      const abort = new AbortController();
      if (await Promise.race([exited, delay(2_000, false, { signal: abort.signal })]) === false) child.kill();
      abort.abort();
      await exited;
    }
    upstream.close();
    upstream.closeAllConnections();
    await rm(root, { recursive: true, force: true });
  }
}, 35_000);
