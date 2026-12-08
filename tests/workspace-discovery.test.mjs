import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const BIN = resolve('bin/devic.js');
const WS = '/api/v1/workspaces';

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

test('tools run: a read returns its result at once', async () => {
  const r = await run(['ws', 'tools', 'run', 'w1', 'c1', 'GMAIL_FETCH_EMAILS', '--data', '{"max_results":5}'], {
    route: () => ({ data: { status: 'completed', readOnly: true, result: { successful: true, data: { messages: [] } } } }),
  });
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.calls[0].method, 'POST');
  assert.equal(r.calls[0].url, `${WS}/w1/connections/c1/tools/GMAIL_FETCH_EMAILS/run`);
  assert.deepEqual(r.calls[0].body, { arguments: { max_results: 5 } });
  assert.equal(finalJson(r.stdout).result.successful, true);
});

test('tools run: a connection busy with another call is retried', async () => {
  let n = 0;
  const r = await run(['ws', 'tools', 'run', 'w1', 'c1', 'GMAIL_FETCH_EMAILS', '--data', '{}'], {
    route: () =>
      ++n === 1
        ? { status: 409, json: { error: 'WORKSPACE_CONNECTION_BUSY', code: 'CONFLICT', statusCode: 409 } }
        : { data: { status: 'completed', readOnly: true, result: { successful: true } } },
  });
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.calls.length, 2);
  assert.equal(finalJson(r.stdout).result.successful, true);
});

test('tools run --wait: a write waits for the approval, then runs once with the request id', async () => {
  let polls = 0;
  const r = await run(['ws', 'tools', 'run', 'w1', 'c1', 'GMAIL_SEND_EMAIL', '--data', '{"to":"a@b.test"}', '--wait', '--timeout', '30'], {
    route: (call) => {
      if (call.method === 'GET') return { data: { requestId: 'q1', state: ++polls < 2 ? 'pending' : 'approved' } };
      if (!call.body.requestId)
        return { data: { status: 'approval_required', requestId: 'q1', name: 'GMAIL_SEND_EMAIL', approvalUrl: 'https://app/x', expiresAt: 'soon' } };
      return { data: { status: 'completed', readOnly: false, requestId: 'q1', result: { successful: true } } };
    },
  });
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stderr, /https:\/\/app\/x/);
  assert.equal(r.calls.at(-1).method, 'POST');
  assert.deepEqual(r.calls.at(-1).body, { arguments: { to: 'a@b.test' }, requestId: 'q1' });
  assert.equal(r.calls.filter((c) => c.method === 'GET')[0].url, `${WS}/w1/tool-requests/q1`);
  assert.equal(finalJson(r.stdout).status, 'completed');
});

test('tools run --wait: a rejected write never runs', async () => {
  const r = await run(['ws', 'tools', 'run', 'w1', 'c1', 'GMAIL_SEND_EMAIL', '--wait'], {
    route: (call) =>
      call.method === 'GET'
        ? { data: { requestId: 'q1', state: 'rejected' } }
        : { data: { status: 'approval_required', requestId: 'q1', name: 'GMAIL_SEND_EMAIL', approvalUrl: 'u', expiresAt: 'e' } },
  });
  assert.notEqual(r.code, 0);
  assert.equal(r.calls.filter((c) => c.method === 'POST').length, 1);
});

test('discovery: start with own mail access, then canvas, emails, step and finish', async () => {
  const start = await run(['ws', 'discovery', 'start', '--mailbox-source', 'gmail', '--mailbox-email', 'me@acme.test', '--agent-name', 'Claude Code'], {
    route: () => ({ data: { workspaceId: 'home', instructions: 'Do it', tools: [] } }),
  });
  assert.equal(start.code, 0, start.stderr);
  assert.equal(start.calls[0].url, `${WS}/onboarding/discovery/agent`);
  assert.deepEqual(start.calls[0].body, { mailbox: { source: 'gmail', email: 'me@acme.test' }, agentName: 'Claude Code' });

  const canvas = await run(['ws', 'discovery', 'canvas', 'company', '--status', 'ready', '--data', '{"name":"Acme"}']);
  assert.equal(canvas.code, 0, canvas.stderr);
  assert.equal(canvas.calls[0].url, `${WS}/onboarding/discovery/canvas`);
  assert.deepEqual(canvas.calls[0].body, { widget: 'company', status: 'ready', data: { name: 'Acme' } });
  const titled = await run(['ws', 'discovery', 'canvas', 'role', '--status', 'ready', '--data', '{}', '--title', 'Your role', '--summary', 'CEO']);
  assert.deepEqual(titled.calls[0].body, { widget: 'role', status: 'ready', data: {}, title: 'Your role', summary: 'CEO' });

  const emails = await run(['ws', 'discovery', 'emails', '--data', '[{"id":"m1","subject":"Hi"}]']);
  assert.deepEqual(emails.calls[0].body, { emails: [{ id: 'm1', subject: 'Hi' }] });

  const step = await run(['ws', 'discovery', 'step', 'Reading November']);
  assert.equal(step.calls[0].url, `${WS}/onboarding/discovery/steps`);
  assert.deepEqual(step.calls[0].body, { text: 'Reading November' });

  const thread = await run(['ws', 'discovery', 'propose-thread', '--data', '{"workspaceKey":"sales","key":"deal"}']);
  assert.equal(thread.calls[0].url, `${WS}/onboarding/discovery/threads`);

  const finish = await run(['ws', 'discovery', 'finish']);
  assert.equal(finish.calls[0].url, `${WS}/onboarding/discovery/finish`);
  // A short summary, not the whole canvas.
  assert.equal(finalJson(finish.stdout).finished, true);
});

test('discovery confirm and dismiss: threads and invitees as lists', async () => {
  const c = await run(['ws', 'discovery', 'confirm', 'client-acme', '--threads', 'deal, renewal', '--invite', 'ana@acme.test'], {
    route: () => ({
      data: {
        workspaceId: 'w9',
        invitations: [{ email: 'ana@acme.test', status: 'invited' }],
        state: { plan: [{ key: 'client-acme', inPersonal: false, threads: [{ key: 'deal', title: 'Deal', status: 'created', threadId: 't1' }] }] },
      },
    }),
  });
  assert.equal(c.code, 0, c.stderr);
  assert.equal(c.calls[0].url, `${WS}/onboarding/discovery/workspaces/client-acme/confirm`);
  assert.deepEqual(c.calls[0].body, { threads: ['deal', 'renewal'], invite: ['ana@acme.test'] });
  assert.equal(finalJson(c.stdout).workspaceId, 'w9');
  const p = await run(['ws', 'discovery', 'confirm', 'client-acme', '--invite', 'ana@beta.test'], {
    route: () => ({
      data: {
        workspaceId: 'w9',
        pendingInvitations: { emails: ['ana@beta.test'], approvalUrl: 'https://workspaces.devic.ai/workspaces/h/discovery?invites=client-acme' },
        state: { plan: [] },
      },
    }),
  });
  assert.equal(finalJson(p.stdout).pendingInvitations.approvalUrl, 'https://workspaces.devic.ai/workspaces/h/discovery?invites=client-acme');
  const d = await run(['ws', 'discovery', 'dismiss', 'client-acme', '--thread', 'renewal']);
  assert.equal(d.calls[0].url, `${WS}/onboarding/discovery/workspaces/client-acme/dismiss`);
  assert.deepEqual(d.calls[0].body, { thread: 'renewal' });
});

test('discovery start: --connection and --mailbox-source are exclusive; bad status fails before HTTP', async () => {
  const both = await run(['ws', 'discovery', 'start', '--connection', 'c1', '--mailbox-source', 'gmail']);
  assert.notEqual(both.code, 0);
  assert.equal(both.calls.length, 0);
  const bad = await run(['ws', 'discovery', 'canvas', 'company', '--status', 'done', '--data', '{}']);
  assert.notEqual(bad.code, 0);
  assert.equal(bad.calls.length, 0);
});
