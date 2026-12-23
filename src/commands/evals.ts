import { setTimeout as sleep } from 'node:timers/promises';
import { Command, InvalidArgumentError } from 'commander';
import { createClient, readJsonInput, withAction } from '../helpers.js';
import { inspectRun, kpis } from './evalMetrics.js';
import { statusLine } from '../output.js';
import { EXIT_CODES } from '../types.js';

function seconds(value: string) {
  if (!/^[0-9]+$/.test(value) || Number(value) < 1 || Number(value) > 86400) {
    throw new InvalidArgumentError('Expected 1–86400 seconds.');
  }
  return Number(value);
}

function revision(value: string) {
  if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value))) {
    throw new InvalidArgumentError('Expected a positive draft revision.');
  }
  return Number(value);
}

function pagination(command: Command) {
  const count = (value: string) => {
    if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) {
      throw new InvalidArgumentError('Expected a non-negative integer.');
    }
    return Number(value);
  };
  return command
    .option('--limit <n>', 'Page size (1–100)', (value) => {
      const n = count(value);
      if (n < 1 || n > 100) throw new InvalidArgumentError('Expected 1–100.');
      return n;
    })
    .option('--offset <n>', 'Number of records to skip', count);
}

function page(options: unknown) {
  const { limit, offset } = options as { limit?: number; offset?: number };
  return { limit, offset };
}

function confirm(opts: unknown) {
  if (!(opts as { confirm?: boolean }).confirm) {
    throw new Error('Review the experiment first, then pass --confirm to proceed.');
  }
}

export function registerEvaluationCommands(program: Command): void {
  const ev = program.command('evals').alias('evaluations')
    .description('Design and review Devic agent experiments with simulated tools (account admins)');

  ev.command('status').description('Check adapter availability and the native channelEnabled flag')
    .action(withAction(async () => createClient().evaluation(['status'])));
  ev.command('agents').description('List eligible agents and their Devic project IDs')
    .action(withAction(async () => createClient().evaluation(['channel', 'agents'])));
  ev.command('context <agentId>').description('Show recent references, model choices and recommended supervisor')
    .action(withAction(async id => createClient().evaluation(['channel', 'agents', String(id)])));

  ev.command('plan').description('Save a server draft for review. Starts no runs')
    .option('--shared', 'Allow other administrators of this account, including the console, to review, edit and launch')
    .requiredOption('--from-json <file>', 'Plan with target, name, objective, type, repetitions and cases (- for stdin)')
    .addHelpText('after', [
      'Types: performance, model (add candidate with provider and model), prompt (add promptAppend).',
      'Each case needs title, expected and exactly one of threadId or synthetic input.',
      'Use evals context first. Review the returned plan, runs and supervisor before launch.',
    ].join('\n'))
    .action(withAction(async opts => {
      const body = await readJsonInput((opts as { fromJson: string }).fromJson);
      return createClient().evaluation(['channel', 'plans'], { method: 'POST', body, query: { shared: (opts as { shared?: boolean }).shared || undefined } });
    }));
  pagination(ev.command('drafts').description('List my saved evaluation drafts')
    .option('--agent <id>', 'Only drafts for this agent'))
    .action(withAction(async opts => createClient().evaluation(['channel', 'plans'], {
      query: { ...page(opts), target: (opts as { agent?: string }).agent },
    })));
  ev.command('draft <planId>').description('Read a saved design, supervisor, run count and revision')
    .action(withAction(async id => createClient().evaluation(['channel', 'plans', String(id)])));
  ev.command('revise <planId>').description('Replace a draft with a complete design for the same agent. Starts no runs')
    .requiredOption('--revision <n>', 'Current revision from evals draft', revision)
    .requiredOption('--from-json <file>', 'Complete design as for evals plan (- for stdin)')
    .option('--provider <id>', 'Change the supervisor provider together with --model')
    .option('--model <id>', 'Change the supervisor model together with --provider')
    .action(withAction(async (id, opts) => {
      const { revision, fromJson, provider, model } = opts as {
        revision: number; fromJson: string; provider?: string; model?: string;
      };
      if (!!provider !== !!model) throw new Error('Specify both --provider and --model.');
      const design = await readJsonInput(fromJson);
      return createClient().evaluation(['channel', 'plans', String(id)], {
        method: 'PUT', body: { revision, design, ...(provider && { supervisor: { provider, model } }) },
      });
    }));
  ev.command('discard <planId>').description('Discard a saved draft without launching')
    .requiredOption('--revision <n>', 'Current revision from evals draft', revision)
    .option('--confirm', 'Confirm draft deletion')
    .action(withAction(async (id, opts) => {
      confirm(opts);
      return createClient().evaluation(['channel', 'plans', String(id)], {
        method: 'DELETE', query: { revision: (opts as { revision: number }).revision },
      });
    }));
  ev.command('launch <planId>').description('Launch an approved draft. Executor and supervisor calls may incur costs')
    .requiredOption('--provider <id>', 'Supervisor provider from the plan')
    .requiredOption('--model <id>', 'Supervisor model from that provider')
    .option('--revision <n>', 'Reviewed revision (required after edits)', revision)
    .option('--confirm', 'Confirm the reviewed plan and supervisor')
    .action(withAction(async (id, opts) => {
      confirm(opts);
      const { provider, model, revision } = opts as { provider: string; model: string; revision?: number };
      return createClient().evaluation(['channel', 'plans', String(id), 'launch'], {
        method: 'POST', body: { provider, model, revision },
      });
    }));

  pagination(ev.command('list').description('List experiments with devicProjectId'))
    .action(withAction(async opts => createClient().evaluation(['channel', 'experiments'], { query: page(opts) })));
  ev.command('get <experimentId>').description('Read the full experiment, run timelines and billing')
    .action(withAction(async id => createClient().evaluation(['experiments', String(id)])));
  pagination(ev.command('runs <experimentId>').description('List runs in an experiment'))
    .action(withAction(async (id, opts) => createClient().evaluation(['experiments', String(id), 'runs'], { query: page(opts) })));
  ev.command('run <experimentId> <runId>').description('Show one timeline, latest grade and run billing')
    .action(withAction(async (id, runId) =>
      inspectRun(await createClient().evaluation(['experiments', String(id)]), String(runId))));
  ev.command('kpis <experimentId>').description('Show progress, latest grades, timing, tokens, spend and goal checks')
    .action(withAction(async id => kpis(await createClient().evaluation(['experiments', String(id)]))));
  ev.command('watch <experimentId>').description('Stream experiment KPIs until finished, review required or timeout')
    .option('--interval <seconds>', 'Poll interval', seconds, 10)
    .option('--timeout <seconds>', 'Maximum monitoring time', seconds, 120)
    .action(withAction(async (id, opts) => {
      const { interval, timeout } = opts as { interval: number; timeout: number };
      const client = createClient();
      const until = Date.now() + timeout * 1000;
      do {
        const metrics = kpis(await client.evaluation(['experiments', String(id)]));
        statusLine('evaluation', metrics);
        if (!['running', 'grading'].includes(metrics.status)) return;
        await sleep(Math.min(interval * 1000, Math.max(0, until - Date.now())));
      } while (Date.now() < until);
      statusLine('timeout', { experimentId: String(id) });
      process.exitCode = EXIT_CODES.POLL_TIMEOUT;
    }));
  ev.command('results <experimentId>').description('Inspect grading results and revisions')
    .action(withAction(async id => createClient().evaluation(['experiments', String(id), 'results'])));
  ev.command('traces <experimentId>').description('Inspect the native supervisor calls, evidence, timings and usage')
    .action(withAction(async id => createClient().evaluation(['channel', 'traces', String(id)])));
  ev.command('cancel <experimentId>').description('Cancel an active experiment')
    .option('--confirm', 'Confirm cancellation')
    .action(withAction(async (id, opts) => {
      confirm(opts);
      return createClient().evaluation(['experiments', String(id), 'cancel'], { method: 'POST' });
    }));
  pagination(ev.command('datasets').description('List evaluation datasets'))
    .action(withAction(async opts => createClient().evaluation(['datasets'], { query: page(opts) })));
  ev.command('dataset <datasetId>').description('Read cases, input provenance, references and recorded steps')
    .action(withAction(async id => createClient().evaluation(['datasets', String(id)])));
}
