import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { resolve } from 'node:path';

const TIER = { tierId: 'pro', name: 'Pro', rules: [{ scope: 'tenant', metric: 'cost', windowUnit: 'month', windowEvery: 1, limit: 20 }] };

async function run(args, stdin = '', format = 'json') {
  const calls = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    calls.push({ method: req.method, url: req.url, body: body ? JSON.parse(body) : undefined });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true, data: req.url.endsWith('/tenant-tiers') && req.method === 'GET' ? [TIER] : TIER }));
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
