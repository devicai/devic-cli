import { Command } from 'commander';
import { createClient, readJsonArg, withAction } from '../helpers.js';
import { md } from '../output.js';
import { dataObject } from './workspace-shared.js';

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

/** The account's first copilot, built by the person's coding agent while they watch it in the console. */
export function registerOnboardingCommands(program: Command): void {
  const onboarding = program
    .command('onboarding')
    .description("Build the account's first copilot from your coding agent, with the progress shown in Devic");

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
    .command('canvas')
    .description('Show the company on the page: name, description and colour')
    .requiredOption('--data <json|file|->', '{"company":{"name":"…","description":"…","color":"#1f6feb"}}')
    .action(withAction(async (opts: unknown) =>
      createClient().postOnboarding('canvas', await dataObject((opts as { data: string }).data)), onboardingText));

  onboarding
    .command('use-case <title>')
    .description('What the copilot is for, in the words of the product')
    .requiredOption('--reason <text>', 'Why, in one sentence the person understands')
    .option('--uploads <kind>', 'What its users send it besides text: images or documents')
    .action(withAction(async (title: unknown, opts: unknown) =>
      createClient().postOnboarding('use-case', { title, ...(opts as { reason: string; uploads?: string }) }), onboardingText));

  onboarding
    .command('step <text>')
    .description('Tell the person what you are doing now')
    .action(withAction(async (text: unknown) => createClient().postOnboarding('steps', { text }), onboardingText));

  onboarding
    .command('finish')
    .description('Deliver the assistant, with the sample screen it is shown on')
    .requiredOption('--assistant <identifier>', 'The assistant you created')
    .requiredOption('--data <json|file|->', '{"simulation":{…}} (see `instructions`)')
    .action(withAction(async (opts: unknown) => {
      const o = opts as { assistant: string; data: string };
      const data = (await readJsonArg(o.data, '--data')) as Record<string, unknown>;
      return createClient().postOnboarding('finish', { assistant: o.assistant, simulation: data?.simulation ?? data });
    }, (d) => [md.success('The assistant is ready.'), onboardingText(d)].join('\n\n')));
}
