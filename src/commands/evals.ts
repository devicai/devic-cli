import { Command, InvalidArgumentError } from 'commander';
import { createClient, readJsonInput, withAction } from '../helpers.js';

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

  ev.command('plan').description('Validate a draft for review (expires after 24h). Starts no runs')
    .requiredOption('--from-json <file>', 'Plan with target, name, objective, type, repetitions and cases (- for stdin)')
    .addHelpText('after', [
      'Types: performance, model (add candidate with provider and model), prompt (add promptAppend).',
      'Each case needs title, expected and exactly one of threadId or synthetic input.',
      'Use evals context first. Review the returned plan, runs and supervisor before launch.',
    ].join('\n'))
    .action(withAction(async opts => {
      const body = await readJsonInput((opts as { fromJson: string }).fromJson);
      return createClient().evaluation(['channel', 'plans'], { method: 'POST', body });
    }));
  ev.command('launch <planId>').description('Launch an approved draft. Executor and supervisor calls may incur costs')
    .requiredOption('--provider <id>', 'Supervisor provider from the plan')
    .requiredOption('--model <id>', 'Supervisor model from that provider')
    .option('--confirm', 'Confirm the reviewed plan and supervisor')
    .action(withAction(async (id, opts) => {
      confirm(opts);
      const { provider, model } = opts as { provider: string; model: string };
      return createClient().evaluation(['channel', 'plans', String(id), 'launch'], {
        method: 'POST', body: { provider, model },
      });
    }));

  pagination(ev.command('list').description('List experiments with devicProjectId'))
    .action(withAction(async opts => createClient().evaluation(['channel', 'experiments'], { query: page(opts) })));
  ev.command('get <experimentId>').description('Read the full experiment, run timelines and billing')
    .action(withAction(async id => createClient().evaluation(['experiments', String(id)])));
  pagination(ev.command('runs <experimentId>').description('List runs in an experiment'))
    .action(withAction(async (id, opts) => createClient().evaluation(['experiments', String(id), 'runs'], { query: page(opts) })));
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
