import { Command } from 'commander';
import { createClient, readJsonInput, withAction } from '../helpers.js';
import { md } from '../output.js';

const tierText = (d: unknown): string => {
  const t = d as any;
  return [
    `**${t?.name}** (${md.code(String(t?.tierId))})${t?.isDefault ? ', default' : ''}`,
    t?.description ?? '',
    ...(t?.rules ?? []).map((r: any) =>
      `- ${r.metric === 'cost' ? `$${r.limit}` : `${r.limit} tokens`} every ${r.windowEvery} ${r.windowUnit}, per ${r.scope}${r.enabled === false ? ' (off)' : ''}`),
  ].filter(Boolean).join('\n');
};

interface TierRule { scope: string; metric: string; windowUnit: string; windowEvery?: number; [k: string]: unknown }
interface RuleSpec { text: string; scope: string; metric: string; windowUnit: string; windowEvery?: number }

const SCOPES = ['tenant', 'subtenant'];
const METRICS = ['tokens', 'cost'];
const UNITS = ['hour', 'day', 'week', 'month'];

/** `subtenant:cost:day` or `tenant:cost:hour:3`; without the count it matches any. */
export function parseRuleSpec(text: string): RuleSpec {
  const [scope, metric, windowUnit, every, ...rest] = text.split(':');
  const windowEvery = every === undefined ? undefined : Number(every);
  if (rest.length || !SCOPES.includes(scope) || !METRICS.includes(metric) || !UNITS.includes(windowUnit)
    || (windowEvery !== undefined && (!Number.isInteger(windowEvery) || windowEvery < 1)))
    throw new Error(`--remove-rule expects scope:metric:windowUnit[:windowEvery] (${SCOPES.join('|')}:${METRICS.join('|')}:${UNITS.join('|')}), got "${text}"`);
  return { text, scope, metric, windowUnit, windowEvery };
}

/** The rules left once every spec has taken its matches; a spec that matches nothing is an error. */
export function withoutRules(rules: TierRule[], specs: RuleSpec[]): TierRule[] {
  const matches = (r: TierRule, s: RuleSpec) => r.scope === s.scope && r.metric === s.metric
    && r.windowUnit === s.windowUnit && (s.windowEvery === undefined || (r.windowEvery ?? 1) === s.windowEvery);
  const unmatched = specs.filter((s) => !rules.some((r) => matches(r, s)));
  if (unmatched.length) throw new Error(`The plan has no rule ${unmatched.map((s) => s.text).join(', ')}`);
  return rules.filter((r) => !specs.some((s) => matches(r, s)));
}

/** The plans an account gives its own customers (tenants). */
export function registerTenantTierCommands(program: Command): void {
  const tiers = program
    .command('tenant-tiers')
    .description('Manage the plans (usage limits) of your tenants');

  tiers
    .command('list')
    .description('List the plans')
    .action(withAction(async () => createClient().listTenantTiers(), (d) =>
      (d as unknown[]).length ? (d as unknown[]).map(tierText).join('\n\n') : '_No plans._'));

  tiers
    .command('get <tierId>')
    .description('Show a plan')
    .action(withAction(async (tierId: unknown) => createClient().getTenantTier(tierId as string), tierText));

  tiers
    .command('create')
    .description('Create a plan')
    .requiredOption('--from-json <file>', '{"tierId":"pro","name":"Pro","rules":[{"scope":"tenant","metric":"cost","windowUnit":"month","windowEvery":1,"limit":20}]} (- for stdin)')
    .action(withAction(async (opts: unknown) =>
      createClient().createTenantTier(await readJsonInput((opts as { fromJson: string }).fromJson)), tierText));

  tiers
    .command('update <tierId>')
    .description('Change a plan; it applies at once to every tenant on it. Usage already counted is kept')
    .option('--from-json <file>', 'Fields to change (- for stdin). "rules" replaces the whole list')
    .option(
      '--remove-rule <rule>',
      'Drop the rules matching scope:metric:windowUnit[:windowEvery], e.g. subtenant:cost:day (repeatable)',
      (value: string, previous: string[] = []) => [...previous, value],
    )
    .action(withAction(async (tierId: unknown, opts: unknown) => {
      const { fromJson, removeRule } = opts as { fromJson?: string; removeRule?: string[] };
      if (!fromJson && !removeRule?.length) throw new Error('Give --from-json, --remove-rule or both');
      const client = createClient();
      const data: Record<string, unknown> = fromJson ? await readJsonInput(fromJson) : {};
      if (removeRule?.length) {
        if (data.rules !== undefined) throw new Error('--remove-rule cannot be combined with "rules" in --from-json');
        const tier = await client.getTenantTier(tierId as string) as { rules?: TierRule[] };
        data.rules = withoutRules(tier?.rules ?? [], removeRule.map(parseRuleSpec));
      }
      return client.updateTenantTier(tierId as string, data);
    }, tierText));

  tiers
    .command('delete <tierId>')
    .description('Delete a plan; its tenants go back to the default one, if any')
    .action(withAction(async (tierId: unknown) => createClient().deleteTenantTier(tierId as string), () => md.success('Plan deleted.')));
}
