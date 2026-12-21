import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { resolve } from 'node:path';

const TIER = { tierId: 'pro', name: 'Pro', rules: [{ scope: 'tenant', metric: 'cost', windowUnit: 'month', windowEvery: 1, limit: 20 }] };

async function run(args, stdin = '', format = 'json', tier = TIER) {
  const calls = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    calls.push({ method: req.method, url: req.url, body: body ? JSON.parse(body) : undefined });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true, data: req.url.endsWith('/tenant-tiers') && req.method === 'GET' ? [tier] : tier }));
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  try {
    const env = { ...process.env, DEVIC_API_KEY: 'test-only', DEVIC_BASE_URL: `http://127.0.0.1:${server.address().port}` };
    delete env.DEVIC_USER;
    const child = spawn(process.execPath, [resolve('bin/devic.js'), '-o', format, 'tenant-tiers', ...args], { env });
    let stdout = '', stderr = '';
    child.stdout.on('data', (c) => { stdout += c; });
    child.stderr.on('data', (c) => { stderr += c; });
    const closed = new Promise((ok, fail) => { child.once('error', fail); child.once('close', ok); });
    child.stdin.end(stdin);
    return { code: await closed, calls, stdout, stderr };
  } finally {
    await new Promise((done) => server.close(done));
  }
}

test('each command calls its route', async () => {
  const path = '/api/v1/tenant-tiers';
  for (const [args, method, url, body] of [
    [['list'], 'GET', path],
    [['get', 'pro'], 'GET', `${path}/pro`],
    [['create', '--from-json', '-'], 'POST', path, TIER],
    [['update', 'a/b', '--from-json', '-'], 'PATCH', `${path}/a%2Fb`, TIER],
    [['delete', 'pro'], 'DELETE', `${path}/pro`],
  ]) {
    const r = await run(args, body ? JSON.stringify(body) : '');
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(r.calls, [{ method, url, body }]);
  }
});

test('a plan reads as its limits', async () => {
  const r = await run(['list'], '', 'human');
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /\$20 every 1 month, per tenant/);
});

const PAID = { tierId: 'pro', name: 'Pro', rules: [
  { scope: 'subtenant', metric: 'cost', windowUnit: 'day', windowEvery: 1, limit: 4, enabled: true },
  { scope: 'tenant', metric: 'cost', windowUnit: 'month', windowEvery: 1, limit: 10, enabled: true },
] };

test('--remove-rule sends the plan without that rule', async () => {
  const r = await run(['update', 'pro', '--remove-rule', 'subtenant:cost:day'], '', 'json', PAID);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(r.calls, [
    { method: 'GET', url: '/api/v1/tenant-tiers/pro', body: undefined },
    { method: 'PATCH', url: '/api/v1/tenant-tiers/pro', body: { rules: [PAID.rules[1]] } },
  ]);
});

test('--remove-rule with a count only drops that window', async () => {
  const r = await run(['update', 'pro', '--remove-rule', 'subtenant:cost:day:2'], '', 'json', PAID);
  assert.notEqual(r.code, 0);
  assert.match(r.stdout + r.stderr, /no rule subtenant:cost:day:2/);
  assert.equal(r.calls.length, 1, 'nothing is written when a rule is not there');
});

test('--remove-rule keeps the other fields of --from-json', async () => {
  const r = await run(['update', 'pro', '--from-json', '-', '--remove-rule', 'tenant:cost:month'], '{"name":"Pro+"}', 'json', PAID);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(r.calls[1].body, { name: 'Pro+', rules: [PAID.rules[0]] });
});

test('update refuses a bad rule, a clash with "rules" or nothing to change', async () => {
  for (const [args, stdin, message] of [
    [['update', 'pro', '--remove-rule', 'user:cost:day'], '', /scope:metric:windowUnit/],
    [['update', 'pro', '--from-json', '-', '--remove-rule', 'tenant:cost:month'], '{"rules":[]}', /cannot be combined/],
    [['update', 'pro'], '', /--from-json, --remove-rule/],
  ]) {
    const r = await run(args, stdin, 'json', PAID);
    assert.notEqual(r.code, 0);
    assert.match(r.stdout + r.stderr, message);
    assert.equal(r.calls.filter((c) => c.method === 'PATCH').length, 0);
  }
});
