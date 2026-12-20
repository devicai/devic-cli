import { Command } from 'commander';
import { createClient, withAction } from '../helpers.js';
import { md } from '../output.js';

function onboardingText(d: unknown): string {
  const o = (d as any)?.onboarding;
  if (!o) return '_The setup has not started._ Run `devic onboarding start`.';
  return [
    `**${o.company?.name ?? 'Onboarding'}**: ${o.status}`,
    o.useCase ? `Use case: ${o.useCase.title}` : '',
    o.assistant ? `Assistant: ${o.assistant.name} (\`${o.assistant.identifier}\`)` : '',
    o.documents?.length ? `Documents: ${o.documents.map((x: any) => x.name).join(', ')}` : '',
  ]
    .filter(Boolean)
    .join('\n\n');
}

const instructionsText = (d: unknown): string => String((d as any)?.instructions ?? '');

/** The account's first copilot, built by the person's coding agent inside their own product. */
export function registerOnboardingCommands(program: Command): void {
  const onboarding = program
    .command('onboarding')
    .description("Add the account's first copilot to the product in this repository, from your coding agent");

  onboarding
    .command('status')
    .description('What has been done so far')
    .action(withAction(async () => createClient().getOnboarding(), onboardingText));

  onboarding
    .command('start')
    .description('Start the setup run by your coding agent and print its instructions')
    .option('--agent-name <name>', 'Shown in Devic, e.g. "Claude Code"')
    .action(withAction(async (opts: unknown) => {
      const { agentName } = opts as { agentName?: string };
      const client = createClient();
      await client.postOnboarding('agent', agentName ? { agentName } : {});
      return client.getOnboardingInstructions();
    }, instructionsText));

  onboarding
    .command('instructions')
    .description('What to do, step by step')
    .action(withAction(async () => createClient().getOnboardingInstructions(), instructionsText));

  onboarding
    .command('finish')
    .description('Say which assistant you left working, once you have tested it')
    .requiredOption('--assistant <identifier>', 'The assistant you created')
    .requiredOption('--use-case <title>', 'What it is for, in a few words of the product')
    .action(withAction(async (opts: unknown) => {
      const { assistant, useCase } = opts as { assistant: string; useCase: string };
      return createClient().postOnboarding('finish', { assistant, useCase });
    }, (d) => [md.success('The assistant is ready.'), onboardingText(d)].join('\n\n')));
}
