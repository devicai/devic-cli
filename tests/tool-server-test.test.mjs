import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const CLI = fileURLToPath(new URL('../bin/devic.js', import.meta.url));

test('a tool is tested with its parameters and, apart, the metadata of the conversation', async (t) => {
  const bodies = [];
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    bodies.push([req.url, JSON.parse(raw)]);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ success: true, data: {} }));
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const home = await mkdtemp(path.join(tmpdir(), 'devic-tool-'));
  t.after(async () => { server.close(); await rm(home, { recursive: true, force: true }); });
  const params = path.join(home, 'try.json');
  const user = path.join(home, 'user.json');
  await writeFile(params, '{"limit":5}');
  await writeFile(user, '{"userToken":"t-1"}');
  const run = async (...extra) => {
    const child = spawn(process.execPath, [CLI, '-o', 'json', 'tool-servers', 'tools', 'test', 's1', 'list', '--from-json', params, ...extra], {
      env: { ...process.env, HOME: home, DEVIC_API_KEY: 'k', DEVIC_BASE_URL: `http://127.0.0.1:${server.address().port}` },
    });
    assert.equal((await once(child, 'close'))[0], 0);
  };
  await run();
  await run('--metadata-from-json', user);
  const url = '/api/v1/tool-servers/s1/tools/list/test';
  assert.deepEqual(bodies, [[url, { parameters: { limit: 5 } }], [url, { parameters: { limit: 5 }, metadata: { userToken: 't-1' } }]]);
});
