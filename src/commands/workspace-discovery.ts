import { Command } from 'commander';
import { createClient, readJsonArg, withAction } from '../helpers.js';
import { md } from '../output.js';
import { DevicApiError, DevicCliError } from '../errors.js';
import { EXIT_CODES } from '../types.js';
import { dataObject, itemsOf } from './workspace-shared.js';

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function positiveSeconds(value: string, flag: string): number {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) throw new DevicCliError(`${flag} must be a positive number.`, 'INVALID_USAGE');
  return n * 1000;
}

/** One call at a time per connection: a busy one is retried a few times, briefly. */
export async function retryWhenBusy<T>(call: () => Promise<T>, waits = [1000, 2000, 4000, 8000]): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await call();
    } catch (err) {
      const busy =
        err instanceof DevicApiError &&
        err.statusCode === 409 &&
        (err.errorType === 'WORKSPACE_CONNECTION_BUSY' || err.message === 'WORKSPACE_CONNECTION_BUSY');
      if (!busy || attempt >= waits.length) throw err;
      await sleep(waits[attempt]);
    }
  }
}

function toolsTable(d: unknown): string {
  const items = itemsOf(d, 'items');
  if (!items.length) return '_No tools._';
  // --tool: each tool with its arguments schema.
  if (items.some((t: any) => t.parameters))
    return items
      .map((t: any) =>
        [`### ${t.name}${t.readOnly ? ' (read-only)' : ' (needs approval)'}`, String(t.description ?? ''),
          '```json\n' + JSON.stringify(t.parameters ?? {}, null, 2) + '\n```'].join('\n\n'))
      .join('\n\n');
  return md.table(
    items.map((t: any) => ({
      name: t.name,
      readOnly: t.readOnly ? 'yes' : 'needs approval',
      description: String(t.description ?? '').split('\n')[0].slice(0, 100),
    })),
    { columns: ['name', 'readOnly', 'description'] },
  );
}

/** A write waiting for the person: where to approve it and how to run it after. */
function approvalText(d: any, retry?: string): string {
  return [
    md.success(`${md.code(String(d.name))} changes data: it needs your approval in Devic.`),
    `Open this link to approve or reject it (it expires at ${d.expiresAt}):\n\n${d.approvalUrl}`,
    retry ? `Then run it with:\n\n${retry}` : '',
  ]
    .filter(Boolean)
    .join('\n\n');
}

function toolRunText(d: unknown): string {
  const r = (d as any) ?? {};
  if (r.status === 'approval_required') return approvalText(r);
  return '```json\n' + JSON.stringify(r.result ?? r, null, 2) + '\n```';
}

export function registerWorkspaceToolCommands(ws: Command): void {
  const tools = ws
    .command('tools')
    .description('Run the tools of a connected app account as yourself (reads at once, writes after your approval)');

  tools
    .command('list <wid> <connectionId>')
    .description('Tools of a connection you can use in this workspace, marking the read-only ones')
    .option('--tool <names>', 'Only these tools (comma-separated), with their arguments schema')
    .action(withAction(async (wid: unknown, cid: unknown, opts: unknown) =>
      createClient().listWorkspaceConnectionTools(wid as string, cid as string, (opts as { tool?: string }).tool),
      toolsTable));

  tools
    .command('run <wid> <connectionId> <tool>')
    .description('Run a tool. Read-only tools run at once; others need your approval in Devic first')
    .option('--data <json|file|->', 'Tool arguments (JSON object)')
    .option('--request <requestId>', 'Run a write you already approved (same arguments)')
    .option('--wait', 'For a write: wait until you approve or reject it in Devic, then run it')
    .option('--timeout <s>', 'With --wait: give up after this many seconds (exit 3)', '600')
    .action(withAction(async (wid: unknown, cid: unknown, tool: unknown, opts: unknown) => {
      const o = opts as { data?: string; request?: string; wait?: boolean; timeout: string };
      const client = createClient();
      const args = await dataObject(o.data);
      const body = { arguments: args, ...(o.request ? { requestId: o.request } : {}) };
      const first = (await retryWhenBusy(() =>
        client.runWorkspaceConnectionTool(wid as string, cid as string, tool as string, body),
      )) as any;
      if (first?.status !== 'approval_required' || !o.wait) return first;
      // Waiting on a person: the link goes to stderr so stdout stays the result.
      process.stderr.write(`${approvalText(first)}\n\nWaiting for your decision…\n`);
      const deadline = Date.now() + positiveSeconds(o.timeout, '--timeout');
      let interval = 2000;
      for (;;) {
        if (Date.now() >= deadline)
          throw new DevicCliError(
            `Timed out waiting for the approval of ${first.requestId}. Run it later with --request ${first.requestId}.`,
            'POLL_TIMEOUT',
            EXIT_CODES.POLL_TIMEOUT,
          );
        await sleep(Math.min(interval, Math.max(0, deadline - Date.now())));
        interval = Math.min(interval * 1.5, 5000);
        const request = (await client.getWorkspaceToolRequest(wid as string, first.requestId)) as any;
        if (request.state === 'pending') continue;
        if (request.state === 'rejected')
          throw new DevicCliError(`You rejected ${first.requestId}: the tool did not run.`, 'TOOL_REQUEST_REJECTED');
        if (request.state !== 'approved')
          throw new DevicCliError(`Request ${first.requestId} is ${request.state}.`, 'TOOL_REQUEST_NOT_APPROVED');
        return retryWhenBusy(() =>
          client.runWorkspaceConnectionTool(wid as string, cid as string, tool as string, {
            arguments: args,
            requestId: first.requestId,
          }),
        );
      }
    }, toolRunText));

  tools
    .command('request <wid> <requestId>')
    .description('State of a write you asked to run: pending, approved, rejected, executed…')
    .action(withAction(async (wid: unknown, id: unknown) =>
      createClient().getWorkspaceToolRequest(wid as string, id as string)));
}

const MAIL_SOURCES = ['gmail', 'outlook', 'zoho_mail', 'email'];

function discoveryText(d: unknown): string {
  const s = (d as any) ?? {};
  const widgets = itemsOf(s.widgets);
  const lines = [
    `**Discovery**: ${md.status(s.status)} ${s.status}${s.mode ? ` (${s.mode === 'agent' ? 'your coding agent' : 'Devic assistant'})` : ''}`,
    `Emails reviewed: ${s.emailsReviewed ?? 0}`,
  ];
  if (widgets.length)
    lines.push(
      md.table(
        widgets.map((w: any) => ({ widget: w.type ?? w.widget, status: w.status })),
        { columns: ['widget', 'status'] },
      ),
    );
  const plan = itemsOf(s.plan);
  if (plan.length)
    lines.push(
      md.table(
        plan.map((w: any) => ({ key: w.key, workspace: w.name, status: w.status, threads: (w.threads || []).length })),
        { columns: ['key', 'workspace', 'status', 'threads'] },
      ),
    );
  const steps = s.agent?.steps || [];
  if (steps.length) lines.push(`Last step: ${steps[steps.length - 1].text}`);
  return lines.join('\n\n');
}

/** What finishing leaves: a short summary, not the whole canvas (see `status`). */
function finished(d: unknown) {
  const s = (d as any) ?? {};
  const plan = itemsOf(s.plan);
  return {
    finished: true,
    finishedAt: s.agent?.finishedAt ?? null,
    emailsReviewed: s.emailsReviewed ?? 0,
    emailsOpened: s.emailsOpened ?? 0,
    widgets: itemsOf(s.widgets).map((w: any) => w.type ?? w.widget),
    proposedWorkspaces: plan.length,
    proposedThreads: plan.reduce((n: number, w: any) => n + (w.threads || []).length, 0),
  };
}

function finishedText(d: unknown): string {
  const r = d as ReturnType<typeof finished>;
  return [
    md.success('Discovery finished. The user reviews it on the canvas in Devic.'),
    `Emails reviewed: ${r.emailsReviewed} (${r.emailsOpened} opened) · widgets: ${r.widgets.join(', ') || '-'}`,
    `Proposed: ${r.proposedWorkspaces} workspaces, ${r.proposedThreads} threads (nothing is created until the user confirms)`,
  ].join('\n');
}

function instructionsText(d: unknown): string {
  return String((d as any)?.instructions ?? '');
}

export function registerWorkspaceDiscoveryCommands(ws: Command): void {
  const discovery = ws
    .command('discovery')
    .description('Run the onboarding discovery yourself: read your email on this computer, publish only the results');

  discovery
    .command('status')
    .description('The discovery canvas: status, widgets and proposed workspaces')
    .action(withAction(async () => createClient().getWorkspaceDiscovery(), discoveryText));

  discovery
    .command('start')
    .description('Start (or restart) the discovery run by your coding agent and print its instructions')
    .option('--connection <connectionId>', 'Read your mailbox connected in Devic (see `devic ws connections list`)')
    .option('--mailbox-source <source>', `Read with your own mail access: ${MAIL_SOURCES.join(' | ')}`)
    .option('--mailbox-email <email>', 'The address of the mailbox you read')
    .option('--slack <connectionId>', 'Your Slack connected in Devic to read too (default: the first one you have, if any)')
    .option('--agent-name <name>', 'Shown on the canvas, e.g. "Claude Code"')
    .action(withAction(async (opts: unknown) => {
      const o = opts as { connection?: string; mailboxSource?: string; mailboxEmail?: string; slack?: string; agentName?: string };
      if (o.connection && (o.mailboxSource || o.mailboxEmail))
        throw new DevicCliError('Pass --connection or --mailbox-source/--mailbox-email, not both.', 'INVALID_USAGE');
      if (o.mailboxSource && !MAIL_SOURCES.includes(o.mailboxSource))
        throw new DevicCliError(`--mailbox-source must be one of ${MAIL_SOURCES.join(', ')}.`, 'INVALID_USAGE');
      return createClient().startWorkspaceDiscoveryAgent({
        ...(o.connection ? { connectionId: o.connection } : {}),
        ...(o.mailboxSource || o.mailboxEmail
          ? { mailbox: { source: o.mailboxSource ?? 'email', ...(o.mailboxEmail ? { email: o.mailboxEmail } : {}) } }
          : {}),
        ...(o.slack ? { slackConnectionId: o.slack } : {}),
        ...(o.agentName ? { agentName: o.agentName } : {}),
      });
    }, instructionsText));

  discovery
    .command('instructions')
    .description('What to do and the exact argument schemas (field `tools` in JSON)')
    .action(withAction(async () => createClient().getWorkspaceDiscoveryInstructions(), instructionsText));

  discovery
    .command('canvas <widget>')
    .description('Publish a widget: progress, company, role, colleagues, workspaces, integrations, automations')
    .requiredOption('--status <status>', 'searching | ready')
    .requiredOption('--data <json|file|->', 'The widget data (JSON object)')
    .option('--title <title>', 'The widget title shown on the canvas')
    .option('--summary <text>', 'One or two lines under the title')
    .action(withAction(async (widget: unknown, opts: unknown) => {
      const o = opts as { status: string; data: string; title?: string; summary?: string };
      if (!['searching', 'ready'].includes(o.status))
        throw new DevicCliError('--status must be searching or ready.', 'INVALID_USAGE');
      return createClient().postWorkspaceDiscovery('canvas', {
        widget: widget as string,
        status: o.status,
        data: await dataObject(o.data),
        ...(o.title ? { title: o.title } : {}),
        ...(o.summary ? { summary: o.summary } : {}),
      });
    }));

  for (const [command, what, help] of [
    ['propose-workspace', 'workspaces', 'Propose a workspace (a preview the person confirms on the canvas)'],
    ['propose-thread', 'threads', 'Propose a thread inside a proposed workspace (attachments are not copied)'],
  ] as const) {
    discovery
      .command(command)
      .description(help)
      .requiredOption('--data <json|file|->', 'Same fields as the onboarding tool (see `instructions`)')
      .action(withAction(async (opts: unknown) =>
        createClient().postWorkspaceDiscovery(what, await dataObject((opts as { data: string }).data))));
  }

  discovery
    .command('emails')
    .description('Report the emails you looked at: metadata only (id, subject, from, date, opened)')
    .requiredOption('--data <json|file|->', '{"source":"gmail","emails":[…]} or just the array')
    .action(withAction(async (opts: unknown) => {
      const parsed = await readJsonArg((opts as { data: string }).data, '--data');
      if (Array.isArray(parsed)) return createClient().postWorkspaceDiscovery('emails', { emails: parsed });
      if (!parsed || typeof parsed !== 'object')
        throw new DevicCliError('--data must be a JSON object or array.', 'INVALID_USAGE');
      return createClient().postWorkspaceDiscovery('emails', parsed as Record<string, unknown>);
    }));

  discovery
    .command('step <text>')
    .description('Tell the person what you are doing now (shown in the progress bar)')
    .action(withAction(async (text: unknown) => createClient().postWorkspaceDiscovery('steps', { text: text as string })));

  const list = (value?: string) =>
    value
      ? value
          .split(',')
          .map((v) => v.trim())
          .filter(Boolean)
      : undefined;

  discovery
    .command('confirm <workspaceKey>')
    .description(
      "Create a proposed workspace, as the canvas button (only with the person's yes): its threads, rules and intro messages; optionally invite key actors of its brief",
    )
    .option('--threads <keys>', 'Comma-separated thread keys to keep (default: every proposed thread)')
    .option('--invite <emails>', 'Comma-separated emails of key actors to invite (they get an email)')
    .action(withAction(async (key: unknown, opts: unknown) => {
      const o = opts as { threads?: string; invite?: string };
      const threads = list(o.threads);
      const invite = list(o.invite);
      const r = (await createClient().decideWorkspaceDiscoveryProposal(key as string, 'confirm', {
        ...(threads ? { threads } : {}),
        ...(invite ? { invite } : {}),
      })) as any;
      const created = itemsOf(r?.state?.plan).find((p: any) => p.key === key);
      return {
        key,
        workspaceId: r?.workspaceId ?? null,
        inPersonal: !!created?.inPersonal,
        threads: (created?.threads || []).map((t: any) => ({ key: t.key, title: t.title, status: t.status, threadId: t.threadId ?? null })),
        invitations: r?.invitations ?? [],
        // People outside the organization: not sent until the user confirms them in Devic.
        pendingInvitations: r?.pendingInvitations ?? null,
      };
    }, (d) => {
      const r = d as any;
      const failed = r.invitations.filter((i: any) => i.status !== 'invited');
      return [
        md.success(`${r.inPersonal ? 'Threads added to Your Workspace' : 'Workspace created'}: ${r.workspaceId}`),
        md.table(r.threads, { columns: ['key', 'title', 'status'] }),
        r.invitations.length
          ? `Invited: ${r.invitations.filter((i: any) => i.status === 'invited').map((i: any) => i.email).join(', ') || '-'}` +
            (failed.length ? `\nNot invited: ${failed.map((i: any) => `${i.email} (${i.error})`).join(', ')}` : '')
          : '',
        r.pendingInvitations
          ? `Not sent yet (outside the organization): ${r.pendingInvitations.emails.join(', ')}\nGive the user this link to send or cancel them in Devic: ${r.pendingInvitations.approvalUrl}`
          : '',
      ]
        .filter(Boolean)
        .join('\n\n');
    }));

  discovery
    .command('dismiss <workspaceKey>')
    .description('Dismiss a proposed workspace, or one of its threads with --thread')
    .option('--thread <key>', 'Only this thread')
    .action(withAction(async (key: unknown, opts: unknown) => {
      const o = opts as { thread?: string };
      await createClient().decideWorkspaceDiscoveryProposal(key as string, 'dismiss', o.thread ? { thread: o.thread } : {});
      return { key, thread: o.thread ?? null, status: 'dismissed' };
    }, (d) => md.success(`Dismissed ${(d as any).thread ? `thread ${(d as any).thread} of ` : ''}${(d as any).key}.`)));

  discovery
    .command('finish')
    .description('Mark the discovery as finished')
    .action(withAction(async () => finished(await createClient().postWorkspaceDiscovery('finish')), finishedText));
}
