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
    .description('Change a plan; it applies at once to every tenant on it')
    .requiredOption('--from-json <file>', 'Fields to change (- for stdin)')
    .action(withAction(async (tierId: unknown, opts: unknown) =>
      createClient().updateTenantTier(tierId as string, await readJsonInput((opts as { fromJson: string }).fromJson)), tierText));

  tiers
    .command('delete <tierId>')
    .description('Delete a plan; its tenants go back to the default one, if any')
    .action(withAction(async (tierId: unknown) => createClient().deleteTenantTier(tierId as string), () => md.success('Plan deleted.')));
}
