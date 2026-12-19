import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

test('environment links only set policy or request the URL explicitly', async (t) => {
  const calls = [];
  const id = 'a'.repeat(24);
  const api = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    calls.push([req.method, req.url, body ? JSON.parse(body) : {}]);
    res.setHeader('content-type', 'application/json');
    const data = req.method === 'PATCH' ? { access: 'authenticated' } :
      { access: 'authenticated', url: 'https://app.example/sandbox/' + id };
    res.end(JSON.stringify({ success: true, data }));
  });
  await new Promise((ok) => api.listen(0, '127.0.0.1', ok));
  t.after(() => api.close());
  const run = (...args) => promisify(execFile)(process.execPath, ['bin/devic.js', '-o', 'json', 'envs', ...args], {
    env: { ...process.env, DEVIC_API_KEY: 'test-only', DEVIC_BASE_URL: `http://127.0.0.1:${api.address().port}` },
  });
  await assert.rejects(run('link-access', id, '--access', 'unknown'));
  await run('link-access', id, '--access', 'authenticated');
  const { stdout } = await run('link', id);
  assert.match(stdout, /app\.example\/sandbox/);
  const path = '/api/v1/environments/' + id + '/link';
  assert.deepEqual(calls, [['PATCH', path, { access: 'authenticated' }], ['POST', path, {}]]);
});
