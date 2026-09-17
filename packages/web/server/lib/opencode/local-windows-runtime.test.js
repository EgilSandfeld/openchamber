import { describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import vm from 'node:vm';

const proxy = fs.readFileSync(new URL('./proxy.js', import.meta.url), 'utf8');
const template = fs.readFileSync(new URL('../notifications/template-runtime.js', import.meta.url), 'utf8');
const block = proxy.match(/const forwardSanitizedSessionListRequest = async \(req, res, next, logLabel\) => \{[\s\S]*?\n  \};/)?.[0];
const mergeCondition = proxy.match(/\/\/ Windows: session merge[^\n]*\n  if \(([^\n]+)\) \{/)?.[1];

describe('local Windows runtime patches', () => {
  for (const [platform, optIn, label, global] of [
    ['win32', undefined, 'session.list', true],
    ['win32', '0', 'session.list', true],
    ['win32', '1', 'session.list', false],
    ['win32', undefined, 'experimental.session', false],
    ['linux', undefined, 'session.list', false],
  ]) {
    it(`${platform}/${optIn}/${label}: preserves intended query scope`, async () => {
      expect(block).toBeDefined();
      const calls = [];
      const req = { originalUrl: '/api/session?directory=project', headers: { 'x-opencode-directory': 'project' } };
      const context = {
        process: { platform, env: { OPENCHAMBER_WINDOWS_SESSION_MERGE: optIn } },
        getRequestUpstreamPath: async () => '/session?directory=project',
        fetchSessionListPayload: async (...args) => { calls.push(args); return { upstream: { status: 200, headers: {} }, isJson: true, contentType: 'application/json', payload: [] }; },
        applyForwardProxyResponseHeaders() {}, sanitizeSessionListPayload: x => x,
        isAbortError: () => false, console,
      };
      const forward = vm.runInNewContext(`${block}; forwardSanitizedSessionListRequest`, context);
      const res = { status() {}, setHeader() {}, json() {} };
      await forward(req, res, error => { throw error; }, label);
      expect(calls).toHaveLength(1);
      expect(calls[0][0]).toBe(global ? '/session' : '/session?directory=project');
      expect(calls[0][1].req).toBe(global ? null : req);
      expect(mergeCondition).toBeDefined();
      expect(vm.runInNewContext(mergeCondition, context)).toBe(platform === 'win32' && optIn === '1');
    });
  }
  it('permits the explicitly configured git binary in notification templates', () => {
    expect(template).toMatch(/binary: resolveGitBinaryForSpawn\(\),\s*unsafe: \{ allowUnsafeCustomBinary: true \}/);
  });
});
