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
    [['plan', '--shared', '--from-json', '-'], 'channel/plans?shared=true', draft],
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

const snapshot = {
  id: 'e', name: 'Sample', status: 'completed', datasetId: 'data',
  runs: [
    { id: 'a', status: 'completed', host: { startedAt: '2026-01-01T10:00:00Z' }, turns: [
      { createdAt: '2026-01-01T10:00:01Z', usage: { inputTokens: 10, outputTokens: 2 }, calls: [{ tool: 'test' }] },
      { createdAt: '2026-01-01T10:00:03Z', usage: { inputTokens: 20, outputTokens: 3 } },
    ] },
    { id: 'b', status: 'completed', host: { startedAt: '2026-01-01T10:00:00Z' }, turns: [
      { createdAt: '2026-01-01T10:00:05Z', usage: { inputTokens: 5, outputTokens: 2 }, text: 'only b' },
    ] },
  ],
  results: [
    { scope: 'a', version: 2, value: { verdict: 'pass' } },
    { scope: 'a', version: 1, value: { verdict: 'fail' } },
    { scope: 'b', version: 1, value: { verdict: 'review' } },
    { scope: 'experiment', version: 1, value: { verdict: 'review' } },
  ],
  billing: { executor: { costUsd: 1 }, supervisor: { costUsd: 2 }, combined: { costUsd: 3, cached: 7 }, runs: { a: { combined: { costUsd: 1 } } } },
  goalReport: { status: 'missed' },
};

test('KPIs use latest grades, reported totals including final grading and completed timing', async () => {
  const r = await run(['kpis','e'], null, snapshot);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(r.calls, [['GET', root + 'experiments/e', null]]);
  const m = JSON.parse(r.stdout);
  assert.equal(m.passRatePct, 50);
  assert.deepEqual(m.grades, {pass:1,fail:0,review:1,ungraded:0});
  assert.equal(m.meanRunDurationMs, 4000);
  assert.equal(m.meanMessageLatencyMs, 2000);
  assert.equal(m.meanExecutorTokensPerRun, 21);
  assert.equal(m.billing.combined.cached, 7);
  assert.equal(m.billing.combined.costUsd, 3);
  assert.equal(m.toolCalls, 1);
  assert.equal(m.goalReport.status, 'missed');
  assert.ok(!r.stdout.includes('only b'));
});

test('one run includes just its timeline, current grade and billing', async () => {
  const r = await run(['run','e','a'], null, snapshot);
  assert.equal(r.code, 0, r.stderr);
  const x = JSON.parse(r.stdout);
  assert.equal(x.result.version, 2);
  assert.equal(x.run.turns.length, 2);
  assert.equal(x.billing.combined.costUsd, 1);
  assert.ok(!r.stdout.includes('only b'));
  assert.notEqual((await run(['run','e','missing'],null,snapshot)).code,0);
});

test('watch stops for review and leaves incomplete metrics unknown', async () => {
  const r = await run(['watch','e'], null, {
    id:'e', status:'review_required', runs:[{id:'a', status:'waiting', turns:[]}],
  });
  assert.equal(r.code, 0, r.stderr);
  const m=JSON.parse(r.stdout);
  assert.equal(m.type,'evaluation');
  assert.equal(m.grades.ungraded,1);
  assert.equal(m.passRatePct,null);
  assert.equal(m.meanRunDurationMs,null);
  assert.equal(m.billing.combined,null);
  assert.equal(r.calls.length,1);
});

test('watch times out without cancelling, and rejects malformed polling options', async () => {
  const r = await run(['watch','e','--timeout','1'], null, {...snapshot,status:'running'});
  assert.equal(r.code,3,r.stderr);
  assert.deepEqual(r.stdout.trim().split('\n').map(line=>JSON.parse(line).type),['evaluation','timeout']);
  assert.deepEqual(r.calls,[['GET',root+'experiments/e',null]]);
  assert.equal((await run(['watch','e','--interval','0'])).calls.length,0);
});

test('draft recovery, revision, explicit discard and launch stay bound to the reviewed version', async () => {
  const design = { target: 't', name: 'revised' };
  const supervisor = { provider: 'p', model: 'm' };
  for (const [args, method, path, body] of [
    [['drafts', '--agent', 't', '--limit', '10'], 'GET', '?limit=10&target=t', null],
    [['draft', 'd'], 'GET', '/d', null],
    [['revise', 'd', '--revision', '1', '--from-json', '-', '--provider', 'p', '--model', 'm'], 'PUT', '/d', { revision: 1, design, supervisor }],
    [['discard', 'd', '--revision', '2', '--confirm'], 'DELETE', '/d?revision=2', null],
    [['launch', 'd', '--revision', '2', '--provider', 'p', '--model', 'm', '--confirm'], 'POST', '/d/launch', { ...supervisor, revision: 2 }],
  ]) {
    const r = await run(args, design);
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(r.calls, [[method, root + 'channel/plans' + path, body]]);
  }
  for (const args of [['discard', 'd', '--revision', '1'], ['discard', 'd', '--revision', '0', '--confirm'],
    ['revise', 'd', '--revision', '1', '--from-json', '-', '--model', 'm'], ['draft', '../a']]) {
    const r = await run(args, design);
    assert.notEqual(r.code, 0);
    assert.deepEqual(r.calls, []);
  }
});
