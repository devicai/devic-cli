import { Command } from 'commander';
import { createClient, withAction, readJsonInput } from '../helpers.js';
import { md } from '../output.js';
import { DevicCliError } from '../errors.js';
import type { McpEventType, McpEventSourceTest, McpEventSchemaSuggestion } from '../types.js';

type DevicApiClient = ReturnType<typeof createClient>;

const CONTRACT =
  'The source is a GET path on the server URL. It receives cursor, limit, maxAgeMs and the event arguments as query parameters (a list argument joined by commas), and answers { events: [{ eventId, timestamp, data }], cursor, truncated, hasMore }. Without cursor: no events, only the "from now on" cursor.';

async function currentEvents(client: DevicApiClient, toolServerId: string): Promise<McpEventType[]> {
  const server = await client.getToolServer(toolServerId);
  return server.mcpEvents ?? [];
}

function findEvent(events: McpEventType[], name: string, toolServerId: string): number {
  const index = events.findIndex((e) => e.name === name);
  if (index < 0) {
    const known = events.map((e) => e.name).join(', ') || 'none';
    throw new DevicCliError(
      `Event "${name}" not found in tool server ${toolServerId} (events: ${known}).`,
      'EVENT_NOT_FOUND',
    );
  }
  return index;
}

async function saveEvents(client: DevicApiClient, toolServerId: string, events: McpEventType[]) {
  const server = await client.updateToolServer(toolServerId, { mcpEvents: events });
  return server.mcpEvents ?? events;
}

/**
 * `--arg key=value` (repeatable) into arguments typed as the event declares
 * them; an undeclared one is guessed (numbers and booleans as such). A list
 * argument takes its values comma-separated: `--arg threadIds=a,b`.
 */
function parseArgs(values: string[] | undefined, event: McpEventType): Record<string, unknown> | undefined {
  if (!values?.length) return undefined;
  const out: Record<string, unknown> = {};
  for (const pair of values) {
    const at = pair.indexOf('=');
    if (at <= 0) throw new DevicCliError(`--arg expects key=value, got "${pair}".`, 'INVALID_USAGE');
    const key = pair.slice(0, at);
    const raw = pair.slice(at + 1);
    const schema = event.inputSchema?.properties?.[key];
    if (schema?.type === 'array') {
      const itemType = schema.items?.type;
      out[key] = raw
        .split(',')
        .map((v) => v.trim())
        .filter(Boolean)
        .map((v) => (itemType === 'number' || itemType === 'integer' ? Number(v) : itemType === 'boolean' ? v === 'true' : v));
      continue;
    }
    const declared = schema?.type;
    out[key] =
      declared === 'string'
        ? raw
        : declared === 'boolean' || raw === 'true' || raw === 'false'
          ? raw === 'true'
          : raw !== '' && !Number.isNaN(Number(raw))
            ? Number(raw)
            : raw;
  }
  return out;
}

const collect = (value: string, previous: string[] = []) => [...previous, value];

/** The event to work on: --from-json (may be unsaved) or the saved one by name. */
async function resolveEvent(
  client: DevicApiClient,
  toolServerId: string,
  name: string | undefined,
  fromJson: string | undefined,
): Promise<McpEventType> {
  if (fromJson) return (await readJsonInput(fromJson)) as unknown as McpEventType;
  if (!name) throw new DevicCliError('Give the event name or --from-json <file>.', 'INVALID_USAGE');
  const events = await currentEvents(client, toolServerId);
  return events[findEvent(events, name, toolServerId)];
}

function formatEvents(events: McpEventType[]): string {
  if (!events.length) return 'No events. Add one with `devic tool-servers events add <toolServerId> --from-json <file>`.';
  return md.table(
    events.map((e) => ({
      name: e.name,
      title: e.title ?? '',
      source: `GET ${e.source?.endpoint ?? ''}`,
      arguments: Object.keys(e.inputSchema?.properties ?? {}).join(', '),
    })),
    { columns: ['name', 'title', 'source', 'arguments'] },
  );
}

function formatEvent(e: McpEventType): string {
  return [
    md.h(2, e.title ? `${e.name} — ${e.title}` : e.name),
    '',
    e.description,
    '',
    `**Source:** ${md.code(`GET ${e.source?.endpoint}`)}`,
    '',
    md.h(3, 'Arguments (input schema)'),
    md.codeBlock(JSON.stringify(e.inputSchema ?? { type: 'object', properties: {} }, null, 2), 'json'),
    md.h(3, 'Payload schema'),
    md.codeBlock(JSON.stringify(e.payloadSchema ?? { type: 'object' }, null, 2), 'json'),
  ].join('\n');
}

function formatTest(r: McpEventSourceTest): string {
  const lines = [md.h(2, 'Event Source Test'), ''];
  lines.push(`**Follows the contract:** ${r.problems?.length ? 'No' : 'Yes'}`);
  if (r.payloadProblems) lines.push(`**Data matches the payload schema:** ${r.payloadProblems.length ? 'No' : 'Yes'}`);
  if (r.requestUrl) {
    const query = new URLSearchParams(Object.entries(r.query ?? {}).map(([k, v]) => [k, String(v)])).toString();
    lines.push(`**Request:** ${md.code(`GET ${r.requestUrl}${query ? `?${query}` : ''}`)}`);
  }
  if (r.executionTimeMs != null) lines.push(`**Execution Time:** ${r.executionTimeMs}ms`);
  if (r.problems?.length) lines.push('', md.h(3, 'Problems'), md.list(r.problems));
  if (r.payloadProblems?.length)
    lines.push('', md.h(3, 'Payload schema mismatches'), md.list(r.payloadProblems));
  if (r.page) {
    lines.push('', `**Events:** ${r.page.events?.length ?? 0} · **Next cursor:** ${md.code(String(r.page.cursor ?? null))}`);
    lines.push('', md.codeBlock(JSON.stringify(r.page, null, 2), 'json'));
  }
  return lines.join('\n');
}

export function registerToolServerEventCommands(ts: Command): void {
  const events = ts
    .command('events')
    .description(
      'MCP events of a published REST tool server: clients subscribed through the MCP (e.g. Claude Code) are told when they happen. ' +
        CONTRACT,
    );

  // tool-servers events list <toolServerId>
  events
    .command('list <toolServerId>')
    .description('List the MCP events a tool server offers')
    .action(withAction(async (toolServerId: unknown) => {
      return currentEvents(createClient(), toolServerId as string);
    }, (d) => formatEvents(d as McpEventType[])));

  // tool-servers events get <toolServerId> <name>
  events
    .command('get <toolServerId> <name>')
    .description('Show one event: description, source, arguments and payload schema')
    .action(withAction(async (toolServerId: unknown, name: unknown) => {
      const list = await currentEvents(createClient(), toolServerId as string);
      return list[findEvent(list, name as string, toolServerId as string)];
    }, (d) => formatEvent(d as McpEventType)));

  // tool-servers events add <toolServerId>
  events
    .command('add <toolServerId>')
    .description(
      'Add an event from a JSON file: { name, title?, description, source: { endpoint }, inputSchema?, payloadSchema? }',
    )
    .requiredOption('--from-json <file>', 'Event JSON file (- for stdin)')
    .action(withAction(async (toolServerId: unknown, opts: unknown) => {
      const client = createClient();
      const id = toolServerId as string;
      const event = (await readJsonInput((opts as { fromJson: string }).fromJson)) as unknown as McpEventType;
      const list = await currentEvents(client, id);
      if (list.some((e) => e.name === event?.name)) {
        throw new DevicCliError(
          `An event named "${event.name}" already exists. Use \`devic tool-servers events update ${id} ${event.name}\`.`,
          'EVENT_NAME_CONFLICT',
        );
      }
      return saveEvents(client, id, [...list, event]);
    }, (d) => [md.success('Event added.'), '', formatEvents(d as McpEventType[])].join('\n')));

  // tool-servers events update <toolServerId> <name>
  events
    .command('update <toolServerId> <name>')
    .description('Update an event: the JSON fields given replace the current ones (a new `name` renames it)')
    .requiredOption('--from-json <file>', 'Partial event JSON file (- for stdin)')
    .action(withAction(async (toolServerId: unknown, name: unknown, opts: unknown) => {
      const client = createClient();
      const id = toolServerId as string;
      const patch = (await readJsonInput((opts as { fromJson: string }).fromJson)) as Partial<McpEventType>;
      const list = await currentEvents(client, id);
      const index = findEvent(list, name as string, id);
      const next = [...list];
      next[index] = { ...list[index], ...patch };
      return saveEvents(client, id, next);
    }, (d) => [md.success('Event updated.'), '', formatEvents(d as McpEventType[])].join('\n')));

  // tool-servers events delete <toolServerId> <name>
  events
    .command('delete <toolServerId> <name>')
    .description('Remove an event')
    .action(withAction(async (toolServerId: unknown, name: unknown) => {
      const client = createClient();
      const id = toolServerId as string;
      const list = await currentEvents(client, id);
      findEvent(list, name as string, id);
      return saveEvents(client, id, list.filter((e) => e.name !== name));
    }, (d) => [md.success('Event removed.'), '', formatEvents(d as McpEventType[])].join('\n')));

  // tool-servers events set <toolServerId>
  events
    .command('set <toolServerId>')
    .description('Replace all the events with a JSON array (`[]` removes them)')
    .requiredOption('--from-json <file>', 'JSON array of events, or { mcpEvents: [...] } (- for stdin)')
    .action(withAction(async (toolServerId: unknown, opts: unknown) => {
      const input = (await readJsonInput((opts as { fromJson: string }).fromJson)) as unknown;
      const list = Array.isArray(input) ? input : (input as { mcpEvents?: unknown })?.mcpEvents;
      if (!Array.isArray(list)) throw new DevicCliError('Expected a JSON array of events.', 'INVALID_USAGE');
      return saveEvents(createClient(), toolServerId as string, list as McpEventType[]);
    }, (d) => [md.success('Events replaced.'), '', formatEvents(d as McpEventType[])].join('\n')));

  // tool-servers events test <toolServerId> [name]
  events
    .command('test <toolServerId> [name]')
    .description(
      'Call an event source as the MCP will and check it against the contract. Without --cursor it asks "from now on"; then pass the returned cursor to read what happened since.',
    )
    .option('--from-json <file>', 'Test an unsaved event from a JSON file instead of a saved one by name')
    .option('--cursor <cursor>', 'Read the events after this cursor')
    .option('--arg <key=value>', 'Event argument (repeatable)', collect)
    .option('--limit <n>', 'Events per page (1-50, default 5)')
    .action(withAction(async (toolServerId: unknown, name: unknown, opts: unknown) => {
      const o = opts as { fromJson?: string; cursor?: string; arg?: string[]; limit?: string };
      const client = createClient();
      const event = await resolveEvent(client, toolServerId as string, name as string | undefined, o.fromJson);
      return client.testEventSource(toolServerId as string, {
        event,
        cursor: o.cursor,
        arguments: parseArgs(o.arg, event),
        limit: o.limit ? Number(o.limit) : undefined,
      });
    }, (d) => formatTest(d as McpEventSourceTest)));

  // tool-servers events suggest-schema <toolServerId> [name]
  events
    .command('suggest-schema <toolServerId> [name]')
    .description(
      "Ask a model for the event's payload schema from the events its source returns (or, with none, from its description). Prints it; --apply saves it.",
    )
    .option('--from-json <file>', 'Use an unsaved event from a JSON file instead of a saved one by name')
    .option('--cursor <cursor>', 'Learn from the events after this cursor')
    .option('--arg <key=value>', 'Event argument (repeatable)', collect)
    .option('--apply', "Save the suggested schema as the saved event's payloadSchema")
    .action(withAction(async (toolServerId: unknown, name: unknown, opts: unknown) => {
      const o = opts as { fromJson?: string; cursor?: string; arg?: string[]; apply?: boolean };
      const client = createClient();
      const id = toolServerId as string;
      if (o.apply && (o.fromJson || !name)) {
        throw new DevicCliError('--apply needs a saved event by name (not --from-json).', 'INVALID_USAGE');
      }
      const event = await resolveEvent(client, id, name as string | undefined, o.fromJson);
      const suggestion = await client.suggestEventPayloadSchema(id, {
        event,
        cursor: o.cursor,
        arguments: parseArgs(o.arg, event),
      });
      let applied = false;
      if (o.apply && suggestion.payloadSchema) {
        const list = await currentEvents(client, id);
        const index = findEvent(list, event.name, id);
        const next = [...list];
        next[index] = { ...list[index], payloadSchema: suggestion.payloadSchema };
        await saveEvents(client, id, next);
        applied = true;
      }
      return { ...suggestion, applied };
    }, (d) => {
      const r = d as McpEventSchemaSuggestion & { applied: boolean };
      if (!r.payloadSchema) return md.warn(r.error || 'No suggestion came back.');
      const lines = [md.h(2, 'Suggested Payload Schema'), ''];
      lines.push(
        r.basedOn === 'events'
          ? `**Based on:** ${r.sampleCount} real event(s)`
          : `**Based on:** the description — the source returned no events${r.sourceProblems?.length ? ` (${r.sourceProblems.join('; ')})` : ''}. Trigger one and run again with the cursor from \`events test\`.`,
      );
      if (r.notes) lines.push(`**Notes:** ${r.notes}`);
      lines.push('', md.codeBlock(JSON.stringify(r.payloadSchema, null, 2), 'json'));
      lines.push(r.applied ? md.success('Saved as the payload schema.') : 'Not saved: run again with --apply to keep it.');
      return lines.join('\n');
    }));
}
