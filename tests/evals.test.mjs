import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { resolve } from 'node:path';

async function run(args, body, payload = { id: 'one' }) {
  const calls = [];
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    calls.push([req.method, req.url, raw ? JSON.parse(raw) : null]);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true, data: payload, meta: {} }));
  });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  try {
    const env = { ...process.env, DEVIC_API_KEY: 'test-only', DEVIC_BASE_URL: 'http://127.0.0.1:' + server.address().port };
    const child = spawn(process.execPath, [resolve('bin/devic.js'), '-o', 'json', 'evals', ...args], { env });
    let stdout = '', stderr = '';
    child.stdout.on('data', c => { stdout += c; });
    child.stderr.on('data', c => { stderr += c; });
    const closed = new Promise((ok, fail) => { child.once('error', fail); child.once('close', ok); });
    child.stdin.end(JSON.stringify(body));
    return { code: await closed, calls, stdout, stderr };
  } finally {
    await new Promise(done => server.close(done));
  }
}

const root = '/api/v1/evals/';
test('the native channel returns the original page and keeps Devic project IDs', async () => {
  const page = { data: [{ id: 'e', devicProjectId: 'p' }], pagination: { hasMore: true } };
  for (const [args, path] of [
    [['status'], 'status'],
    [['agents'], 'channel/agents'],
    [['context', 'a'], 'channel/agents/a'],
    [['list', '--limit', '10', '--offset', '0'], 'channel/experiments?limit=10&offset=0'],
    [['get', 'e'], 'experiments/e'],
    [['runs', 'e', '--offset', '5'], 'experiments/e/runs?offset=5'],
    [['results', 'e'], 'experiments/e/results'],
    [['traces', 'e'], 'channel/traces/e'],
    [['datasets'], 'datasets'],
    [['dataset', 'd'], 'datasets/d'],
  ]) {
    const r = await run(args, undefined, page);
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(r.calls, [['GET', root + path, null]]);
    assert.deepEqual(JSON.parse(r.stdout), page);
  }
});
test('draft, launch and cancel are separate operations', async () => {
  const draft = { name: 'demo', target: 'a', type: 'performance', objective: 'answer', repetitions: 1,
    cases: [{ title: 'simple', input: 'Hi', expected: 'Greet' }] };
  for (const [args, path, body] of [
    [['plan', '--from-json', '-'], 'channel/plans', draft],
    [['launch', 'p', '--provider', 'a', '--model', 'b', '--confirm'], 'channel/plans/p/launch', { provider: 'a', model: 'b' }],
    [['cancel', 'e', '--confirm'], 'experiments/e/cancel', null],
  ]) {
    const r = await run(args, draft);
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(r.calls, [['POST', root + path, body]]);
  }
});
test('missing confirmation, malformed IDs and bad pagination never make requests', async () => {
  for (const args of [
    ['launch', 'p', '--provider', 'a', '--model', 'b'], ['cancel', 'e'],
    ['get', '..'], ['context', 'a/b'], ['dataset', '%2e'], ['list', '--limit', '0'], ['list', '--offset', '-1'],
  ]) {
    const r = await run(args);
    assert.notEqual(r.code, 0);
    assert.deepEqual(r.calls, []);
  }
});
