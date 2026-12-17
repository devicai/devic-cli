import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';

const order = {
  name: 'order.created',
  description: 'A new order',
  source: { endpoint: '/orders/events' },
  inputSchema: { type: 'object', properties: { code: { type: 'string' } } },
};

/** Runs the CLI against a fake API holding one tool server with `events`. */
async function run(args, { events = [order], input, answers = {}, output = 'json' } = {}) {
  const calls = [];
  let stored = events;
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const parsed = body ? JSON.parse(body) : undefined;
    calls.push({ method: req.method, url: req.url, body: parsed });
    let data;
    if (req.method === 'PATCH') { stored = parsed.mcpEvents; data = { _id: 'ts1', name: 'Shop', mcpEvents: stored }; }
    else if (req.url.endsWith('/events/test')) data = answers.test;
    else if (req.url.endsWith('/events/payload-schema')) data = answers.suggest;
    else data = { _id: 'ts1', name: 'Shop', mcpEvents: stored };
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ success: true, data }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const child = spawn(process.execPath, ['bin/devic.js', '-o', output, ...args], {
      env: { ...process.env, DEVIC_API_KEY: 'test-only', DEVIC_BASE_URL: `http://127.0.0.1:${server.address().port}` },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '', stderr = '';
    child.stdout.on('data', c => { stdout += c; });
    child.stderr.on('data', c => { stderr += c; });
    const done = new Promise((resolve, reject) => { child.once('error', reject); child.once('close', resolve); });
    child.stdin.end(input === undefined ? undefined : JSON.stringify(input));
    return { code: await done, calls, stdout, stderr };
  } finally { await new Promise(resolve => server.close(resolve)); }
}

const patches = (r) => r.calls.filter(c => c.method === 'PATCH').map(c => c.body.mcpEvents);

test('add appends to the stored events, refusing a taken name', async () => {
  const ticket = { name: 'ticket.assigned', description: 'Assigned', source: { endpoint: '/tickets/events' } };
  const r = await run(['tool-servers', 'events', 'add', 'ts1', '--from-json', '-'], { input: ticket });
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(patches(r), [[order, ticket]]);
  const dup = await run(['tool-servers', 'events', 'add', 'ts1', '--from-json', '-'], { input: order });
  assert.notEqual(dup.code, 0);
  assert.match(dup.stdout + dup.stderr, /EVENT_NAME_CONFLICT|already exists/);
  assert.equal(patches(dup).length, 0);
});

test('update merges fields into one event and delete removes it', async () => {
  const r = await run(['tool-servers', 'events', 'update', 'ts1', 'order.created', '--from-json', '-'], { input: { title: 'New order' } });
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(patches(r), [[{ ...order, title: 'New order' }]]);
  const d = await run(['tool-servers', 'events', 'delete', 'ts1', 'order.created']);
  assert.deepEqual(patches(d), [[]]);
  const missing = await run(['tool-servers', 'events', 'delete', 'ts1', 'nope']);
  assert.notEqual(missing.code, 0);
  assert.match(missing.stdout + missing.stderr, /not found/);
});

test('set replaces all, from an array or { mcpEvents }', async () => {
  const r = await run(['tool-servers', 'events', 'set', 'ts1', '--from-json', '-'], { input: { mcpEvents: [] } });
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(patches(r), [[]]);
});

test('test sends the saved event, cursor and typed arguments', async () => {
  const r = await run(['tool-servers', 'events', 'test', 'ts1', 'order.created', '--cursor', 'c1', '--arg', 'storeId=42', '--arg', 'vip=true', '--arg', 'code=007'], {
    answers: { test: { success: true, problems: [], page: { events: [], cursor: 'c1' }, requestUrl: 'x', query: {}, executionTimeMs: 3 } },
  });
  assert.equal(r.code, 0, r.stderr);
  const call = r.calls.find(c => c.url.endsWith('/events/test'));
  assert.deepEqual(call.body, { event: order, cursor: 'c1', arguments: { storeId: 42, vip: true, code: '007' } });
});

test('test sends a list argument as an array, its items typed', async () => {
  const listed = {
    ...order,
    inputSchema: { type: 'object', properties: {
      storeIds: { type: 'array', items: { type: 'string' } },
      sizes: { type: 'array', items: { type: 'integer' } },
    } },
  };
  const r = await run(['tool-servers', 'events', 'test', 'ts1', 'order.created', '--arg', 'storeIds=s1, s2', '--arg', 'sizes=1,2'], {
    events: [listed],
    answers: { test: { success: true, problems: [], page: { events: [], cursor: 'c1' }, requestUrl: 'x', query: {}, executionTimeMs: 3 } },
  });
  assert.equal(r.code, 0, r.stderr);
  const call = r.calls.find(c => c.url.endsWith('/events/test'));
  assert.deepEqual(call.body.arguments, { storeIds: ['s1', 's2'], sizes: [1, 2] });
});

test('test tells contract problems apart from payload schema mismatches', async () => {
  const r = await run(['tool-servers', 'events', 'test', 'ts1', 'order.created', '--cursor', 'c1'], {
    output: 'human',
    answers: { test: {
      success: false, problems: [], payloadProblems: ['events[0].data.total must be number'],
      page: { events: [], cursor: 'c2' }, requestUrl: 'x', query: {}, executionTimeMs: 3,
    } },
  });
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /Follows the contract:\*\* Yes/);
  assert.match(r.stdout, /Data matches the payload schema:\*\* No/);
  assert.match(r.stdout, /events\[0\]\.data\.total must be number/);
});

test('suggest-schema prints the suggestion and saves it only with --apply', async () => {
  const schema = { type: 'object', properties: { orderId: { type: 'string' } } };
  const answers = { suggest: { payloadSchema: schema, basedOn: 'events', sampleCount: 2, sourceProblems: [] } };
  const dry = await run(['tool-servers', 'events', 'suggest-schema', 'ts1', 'order.created'], { answers });
  assert.equal(dry.code, 0, dry.stderr);
  assert.equal(patches(dry).length, 0);
  const applied = await run(['tool-servers', 'events', 'suggest-schema', 'ts1', 'order.created', '--apply'], { answers });
  assert.equal(applied.code, 0, applied.stderr);
  assert.deepEqual(patches(applied), [[{ ...order, payloadSchema: schema }]]);
});

test('tool-server JSON accepts mcpEvents and points `events` to it', async () => {
  const ok = await run(['tool-servers', 'update', 'ts1', '--from-json', '-'], { input: { mcpEvents: [order] } });
  assert.equal(ok.code, 0, ok.stderr);
  const typo = await run(['tool-servers', 'update', 'ts1', '--from-json', '-'], { input: { events: [order] } });
  assert.notEqual(typo.code, 0);
  assert.match(typo.stdout + typo.stderr, /mcpEvents/);
});
