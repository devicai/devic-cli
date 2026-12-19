import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { resolve } from 'node:path';

const BIN = resolve('bin/devic.js');

/**
 * Runs the CLI against a mock API. `route(call)` returns
 * `{ data }` (wrapped in the success envelope), `{ status, json }`, or
 * `{ raw: Buffer, headers }` for binary responses.
 */
async function run(args, { route = () => ({ data: {} }), env = {}, cwd, stdin } = {}) {
  const calls = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const call = { method: req.method, url: req.url, headers: req.headers, body: body ? JSON.parse(body) : undefined };
    calls.push(call);
    const r = (await route(call)) ?? { data: {} };
    if (r.raw) {
      res.writeHead(r.status ?? 200, r.headers ?? {});
      res.end(r.raw);
      return;
    }
    res.writeHead(r.status ?? 200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(r.json ?? { success: true, data: r.data }));
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  try {
    const childEnv = { ...process.env, DEVIC_API_KEY: 'test-only', DEVIC_BASE_URL: `http://127.0.0.1:${server.address().port}`, ...env };
    if (!('DEVIC_USER' in env)) delete childEnv.DEVIC_USER;
    const child = spawn(process.execPath, [BIN, '-o', 'json', ...args], { env: childEnv, cwd, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.on('data', (c) => { stdout += c; });
    child.stderr.on('data', (c) => { stderr += c; });
    const done = new Promise((ok, fail) => { child.once('error', fail); child.once('close', ok); });
    child.stdin.end(stdin);
    return { code: await done, calls, stdout, stderr };
  } finally {
    await new Promise((done) => server.close(done));
  }
}

/** Final JSON document of stdout, skipping NDJSON status lines. */
function finalJson(stdout) {
  return JSON.parse(stdout.split('\n').filter((l) => !l.startsWith('{"type":')).join('\n'));
}

const BASE = '/api/v1/onboarding';

test('start registers the agent and prints what to do', async () => {
  const r = await run(['onboarding', 'start', '--agent-name', 'Claude Code'], {
    route: (c) => ({ data: c.url.endsWith('/instructions') ? { instructions: '# Steps' } : {} }),
  });
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(r.calls.map((c) => `${c.method} ${c.url}`), [`POST ${BASE}/agent`, `GET ${BASE}/agent/instructions`]);
  assert.deepEqual(r.calls[0].body, { agentName: 'Claude Code' });
  assert.equal(finalJson(r.stdout).instructions, '# Steps');
});

test('start does not print instructions when the setup could not start', async () => {
  const r = await run(['onboarding', 'start'], { route: () => ({ status: 409, json: { message: 'ONBOARDING_IN_PROGRESS', statusCode: 409 } }) });
  assert.notEqual(r.code, 0);
  assert.equal(r.calls.length, 1);
});

test('each step sends what the canvas expects', async () => {
  for (const [args, path, body] of [
    [['canvas', '--data', '{"company":{"name":"Acme"}}'], 'canvas', { company: { name: 'Acme' } }],
    [['use-case', 'Fill in a claim', '--reason', 'Long forms', '--uploads', 'images'], 'use-case', { title: 'Fill in a claim', reason: 'Long forms', uploads: 'images' }],
    [['step', 'Reading'], 'steps', { text: 'Reading' }],
    [['finish', '--assistant', 'acme', '--data', '{"simulation":{"productName":"Acme"}}'], 'finish', { assistant: 'acme', simulation: { productName: 'Acme' } }],
    [['finish', '--assistant', 'acme', '--data', '{"productName":"Acme"}'], 'finish', { assistant: 'acme', simulation: { productName: 'Acme' } }],
  ]) {
    const r = await run(['onboarding', ...args]);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.calls[0].url, `${BASE}/${path}`);
    assert.deepEqual(r.calls[0].body, body);
  }
});
