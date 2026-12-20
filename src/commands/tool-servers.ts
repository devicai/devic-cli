import { Command } from 'commander';
import {
  createClient,
  withAction,
  addListOptions,
  parseListOpts,
  readJsonInput,
  readAndValidateJson,
  addSkipValidationOption,
  resolveProjectId,
} from '../helpers.js';
import { md } from '../output.js';
import { DevicCliError } from '../errors.js';
import { assertValidPayload } from '../validation.js';
import type { ToolServerDto, ToolDefinition } from '../types.js';
import { registerToolServerEventCommands } from './tool-server-events.js';

type DevicApiClient = ReturnType<typeof createClient>;

async function renameToolInDefinition(
  client: DevicApiClient,
  toolServerId: string,
  oldName: string,
  newName: string,
): Promise<{ oldName: string; newName: string }> {
  if (!newName || typeof newName !== 'string') {
    throw new DevicCliError('A non-empty new tool name is required.', 'INVALID_TOOL_NAME');
  }
  if (oldName === newName) {
    throw new DevicCliError(
      `The new tool name is identical to the current one ("${oldName}"). Nothing to rename.`,
      'TOOL_NAME_UNCHANGED',
    );
  }
  const definition = (await client.getToolServerDefinition(toolServerId)) as {
    toolDefinitions?: ToolDefinition[];
  };
  const toolDefinitions = definition?.toolDefinitions ?? [];
  const target = toolDefinitions.find((t) => t.function?.name === oldName);
  if (!target) {
    throw new DevicCliError(
      `Tool "${oldName}" not found in tool server ${toolServerId}.`,
      'TOOL_NOT_FOUND',
    );
  }
  if (toolDefinitions.some((t) => t.function?.name === newName)) {
    throw new DevicCliError(
      `A tool named "${newName}" already exists in this tool server.`,
      'TOOL_NAME_CONFLICT',
    );
  }
  target.function.name = newName;
  await client.updateToolServerDefinition(toolServerId, { toolDefinitions });
  return { oldName, newName };
}

/**
 * What kind of server this is. Falls back to the old inference for a backend
 * that predates the `type` field, so an older deployment still reads sensibly.
 */
function serverType(ts: ToolServerDto): string {
  return ts.type ?? (ts.mcpType ? 'mcp' : 'http');
}

/** Where the server's tools come from: a URL, or the app it is connected to. */
function serverTarget(ts: ToolServerDto): string {
  if (ts.integration) {
    const { app, connected } = ts.integration;
    return `${app}${connected ? '' : ' (not connected)'}`;
  }
  return ts.url || ts.identifier || '-';
}

function formatToolServer(ts: ToolServerDto): string {
  const lines = [
    md.h(2, `Tool Server: ${ts.name}`),
    '',
    `**ID:** ${md.code(ts._id || '-')}`,
    `**Name:** ${ts.name}`,
  ];
  if (ts.description) lines.push(`**Description:** ${ts.description}`);
  lines.push(`**Type:** ${serverType(ts)}`);
  if (ts.url) lines.push(`**URL:** ${ts.url}`);
  if (ts.identifier) lines.push(`**Identifier:** ${md.code(ts.identifier)}`);
  if (ts.enabled != null) lines.push(`**Enabled:** ${ts.enabled ? 'Yes' : 'No'}`);
  if (ts.mcpType) lines.push(`**MCP Server:** Yes`);

  if (ts.integration) {
    const { app, apps, connected, enabledToolCount } = ts.integration;
    lines.push(
      '',
      md.h(3, 'Integration'),
      `**App:** ${md.code(app)}${apps?.length > 1 ? ` (+ ${apps.slice(1).join(', ')})` : ''}`,
      `**Connected:** ${connected ? 'Yes' : 'No — connect an account for this app before its tools can run'}`,
      `**Exposed tools:** ${enabledToolCount ?? 'all of the app\'s'}`,
      '',
      `_Tools come from the connected app, not from a stored definition. ` +
        `Run ${md.code(`devic tool-servers tools list ${ts._id ?? '<id>'} --available`)} ` +
        `to browse everything the app offers._`,
    );
  }

  if (ts.toolServerDefinition?.toolDefinitions?.length) {
    lines.push('', md.h(3, `Tools (${ts.toolServerDefinition.toolDefinitions.length})`));
    for (const tool of ts.toolServerDefinition.toolDefinitions) {
      lines.push(`- ${md.code(tool.function.name)} — ${tool.function.description}`);
      if (tool.endpoint) lines.push(`  Endpoint: ${md.code(`${tool.method || 'GET'} ${tool.endpoint}`)}`);
    }
  }
  return lines.join('\n');
}

function formatTool(t: ToolDefinition): string {
  const lines = [
    md.h(2, `Tool: ${t.function.name}`),
    '',
    `**Description:** ${t.function.description}`,
  ];
  if (t.endpoint) lines.push(`**Endpoint:** ${md.code(`${t.method || 'GET'} ${t.endpoint}`)}`);
  if (t.pathParametersKeys?.length) lines.push(`**Path Params:** ${t.pathParametersKeys.map(p => md.code(p)).join(', ')}`);
  if (t.queryParametersKeys?.length) lines.push(`**Query Params:** ${t.queryParametersKeys.map(p => md.code(p)).join(', ')}`);
  if (t.bodyMode) lines.push(`**Body Mode:** ${t.bodyMode}`);
  if (t.bodyJsonTemplate) lines.push(`**Body Template:** ${md.code(t.bodyJsonTemplate)}`);
  if (t.responsePostProcessingEnabled) lines.push(`**Response Processing:** ${md.code(t.responsePostProcessingTemplate || '-')}`);
  if (t.function.parameters) {
    lines.push('', md.h(3, 'Parameters'), md.codeBlock(JSON.stringify(t.function.parameters, null, 2), 'json'));
  }
  return lines.join('\n');
}

export function registerToolServerCommands(program: Command): void {
  const ts = program.command('tool-servers').description('Manage tool servers and tools');

  // tool-servers list
  addListOptions(
    ts
      .command('list')
      .description('List all tool servers')
      .option(
        '--project <project>',
        'Filter tool servers by project (_id, identifier, or name)',
      ),
  ).action(
    withAction(async (opts: unknown) => {
      const o = opts as { offset?: string; limit?: string; project?: string };
      const client = createClient();
      const projectId = o.project
        ? await resolveProjectId(client, o.project)
        : undefined;
      return client.listToolServers({
        ...parseListOpts(o),
        ...(projectId ? { projectId } : {}),
      });
    }, (d) => {
      const data = d as any;
      const items = data.toolServers ?? (Array.isArray(data) ? data : []);
      if (items.length === 0) return '_No tool servers found._';
      const lines = [
        md.h(2, 'Tool Servers'),
        '',
        md.table(items.map((s: any) => ({
          id: s._id,
          name: s.name,
          type: serverType(s),
          // One column for the three kinds: an integration has no URL, and a
          // row of dashes said nothing about what it was.
          target: serverTarget(s),
          enabled: s.enabled ?? true,
        })), { columns: ['id', 'name', 'type', 'target', 'enabled'] }),
      ];
      if (data.total != null) lines.push(md.pagination(data));
      return lines.join('\n');
    }),
  );

  // tool-servers get <id>
  ts
    .command('get <toolServerId>')
    .description('Get tool server details')
    .action(withAction(async (toolServerId: unknown) => {
      const client = createClient();
      return client.getToolServer(toolServerId as string);
    }, (d) => formatToolServer(d as ToolServerDto)));

  // tool-servers create
  addSkipValidationOption(
    ts
      .command('create')
      .description('Create a new tool server')
      .option('--name <name>', 'Tool server name')
      .option('--url <url>', 'Base URL')
      .option('--description <desc>', 'Description')
      .option('--from-json <file>', 'Read config from JSON file (- for stdin)'),
  ).action(
      withAction(async (opts: unknown) => {
        const o = opts as { name?: string; url?: string; description?: string; fromJson?: string; skipValidation?: boolean };
        const client = createClient();
        let data: Record<string, unknown>;
        if (o.fromJson) {
          data = await readAndValidateJson(o.fromJson, 'tool-server', { skip: o.skipValidation });
        } else {
          data = {};
          if (o.name) data.name = o.name;
          if (o.url) data.url = o.url;
          if (o.description) data.description = o.description;
        }
        return client.createToolServer(data);
      }, (d) => {
        const s = d as ToolServerDto;
        return [md.success(`Tool server created: ${md.b(s.name)}`), '', formatToolServer(s)].join('\n');
      }),
    );

  // tool-servers update <id>
  addSkipValidationOption(
    ts
      .command('update <toolServerId>')
      .description('Update a tool server')
      .option('--name <name>', 'Tool server name')
      .option('--url <url>', 'Base URL')
      .option('--description <desc>', 'Description')
      .option('--enabled <bool>', 'Enable/disable')
      .option('--from-json <file>', 'Read update payload from JSON file (- for stdin)'),
  ).action(
      withAction(async (toolServerId: unknown, opts: unknown) => {
        const o = opts as { name?: string; url?: string; description?: string; enabled?: string; fromJson?: string; skipValidation?: boolean };
        const client = createClient();
        let data: Record<string, unknown>;
        if (o.fromJson) {
          data = await readAndValidateJson(o.fromJson, 'tool-server', { skip: o.skipValidation });
        } else {
          data = {};
          if (o.name) data.name = o.name;
          if (o.url) data.url = o.url;
          if (o.description) data.description = o.description;
          if (o.enabled != null) data.enabled = o.enabled === 'true';
        }
        return client.updateToolServer(toolServerId as string, data);
      }, (d) => {
        const s = d as ToolServerDto;
        return [md.success(`Tool server updated: ${md.b(s.name)}`), '', formatToolServer(s)].join('\n');
      }),
    );

  // tool-servers delete <id>
  ts
    .command('delete <toolServerId>')
    .description('Delete a tool server')
    .action(
      withAction(async (toolServerId: unknown) => {
        const client = createClient();
        return client.deleteToolServer(toolServerId as string);
      }, (d) => {
        const r = d as any;
        return md.success(r.message || `Tool server ${md.code(r.deletedId || '')} deleted.`);
      }),
    );

  // tool-servers clone <id>
  ts
    .command('clone <toolServerId>')
    .description('Clone a tool server')
    .action(
      withAction(async (toolServerId: unknown) => {
        const client = createClient();
        return client.cloneToolServer(toolServerId as string);
      }, (d) => {
        const s = d as ToolServerDto;
        return [md.success(`Tool server cloned: ${md.b(s.name)}`), '', formatToolServer(s)].join('\n');
      }),
    );

  // tool-servers definition <id>
  ts
    .command('definition <toolServerId>')
    .description('Get tool server definition')
    .action(
      withAction(async (toolServerId: unknown) => {
        const client = createClient();
        return client.getToolServerDefinition(toolServerId as string);
      }, (d) => {
        const data = d as any;
        const defs = data.toolDefinitions ?? [];
        if (defs.length === 0) return '_No tool definitions._';
        const lines = [md.h(2, 'Tool Server Definition'), ''];
        for (const tool of defs) {
          lines.push(`### ${md.code(tool.function?.name ?? 'unknown')}`, '');
          lines.push(`${tool.function?.description ?? '-'}`, '');
          if (tool.endpoint) lines.push(`Endpoint: ${md.code(`${tool.method || 'GET'} ${tool.endpoint}`)}`);
          lines.push('');
        }
        return lines.join('\n');
      }),
    );

  // tool-servers update-definition <id>
  addSkipValidationOption(
    ts
      .command('update-definition <toolServerId>')
      .description('Update tool server definition')
      .requiredOption('--from-json <file>', 'Read definition from JSON file (- for stdin)'),
  ).action(
      withAction(async (toolServerId: unknown, opts: unknown) => {
        const o = opts as { fromJson: string; skipValidation?: boolean };
        const client = createClient();
        const data = await readJsonInput(o.fromJson);
        // update-definition expects { toolDefinitions: [...] } — validate as tool-server.
        assertValidPayload('tool-server', data, { skip: o.skipValidation });
        // Each tool definition itself is also validated.
        const defs = (data as { toolDefinitions?: unknown }).toolDefinitions;
        if (Array.isArray(defs)) {
          for (const def of defs) {
            if (def && typeof def === 'object') {
              assertValidPayload('tool-definition', def as Record<string, unknown>, { skip: o.skipValidation });
            }
          }
        }
        return client.updateToolServerDefinition(toolServerId as string, data);
      }, () => md.success('Tool server definition updated.')),
    );

  // ── Tools subcommand ──

  registerToolServerEventCommands(ts);

  const tools = ts.command('tools').description('Manage tools within a tool server');

  // tool-servers tools list <toolServerId>
  tools
    .command('list <toolServerId>')
    .description(
      'List the tools a server exposes. On an app integration, --available ' +
        'browses everything the connected app offers instead.',
    )
    .option(
      '--available',
      'App integrations only: list the whole catalogue of the connected app, marking which tools the server exposes',
    )
    .option('--limit <n>', 'Page size when browsing a catalogue (--available)')
    .option('--cursor <cursor>', 'Page token from a previous response')
    .action(
      withAction(async (toolServerId: unknown, opts: unknown) => {
        const o = opts as { available?: boolean; limit?: string; cursor?: string };
        const client = createClient();
        return client.listTools(toolServerId as string, {
          available: o.available,
          limit: o.limit ? Number(o.limit) : undefined,
          cursor: o.cursor,
        });
      }, (d) => {
        const data = d as any;
        const items = data.tools ?? (Array.isArray(data) ? data : []);
        if (items.length === 0) return '_No tools found._';
        // Only integrations carry `enabled`; for an HTTP or MCP server the
        // endpoint columns are what matter.
        const isIntegration = items.some((t: any) => t.enabled !== undefined);
        const lines = [
          md.h(2, 'Tools'),
          '',
          isIntegration
            ? md.table(items.map((t: any) => ({
                name: t.function?.name ?? '-',
                enabled: t.enabled ? 'yes' : 'no',
                description: (t.function?.description ?? '-').slice(0, 70),
              })), { columns: ['name', 'enabled', 'description'] })
            : md.table(items.map((t: any) => ({
                name: t.function?.name ?? '-',
                description: (t.function?.description ?? '-').slice(0, 60),
                method: t.method || 'GET',
                endpoint: t.endpoint || '-',
              })), { columns: ['name', 'description', 'method', 'endpoint'] }),
        ];
        if (data.total != null) lines.push('', md.info(`${data.total} tool(s)`));
        if (data.nextCursor) {
          lines.push(
            md.info(
              `More available — pass ${md.code(`--cursor ${data.nextCursor}`)} for the next page.`,
            ),
          );
        }
        return lines.join('\n');
      }),
    );

  // tool-servers tools get <toolServerId> <toolName>
  tools
    .command('get <toolServerId> <toolName>')
    .description('Get a specific tool definition')
    .action(withAction(async (toolServerId: unknown, toolName: unknown) => {
      const client = createClient();
      return client.getTool(toolServerId as string, toolName as string);
    }, (d) => formatTool(d as ToolDefinition)));

  // tool-servers tools add <toolServerId>
  addSkipValidationOption(
    tools
      .command('add <toolServerId>')
      .description('Add a tool to a tool server')
      .requiredOption('--from-json <file>', 'Read tool definition from JSON file (- for stdin)'),
  ).action(
      withAction(async (toolServerId: unknown, opts: unknown) => {
        const o = opts as { fromJson: string; skipValidation?: boolean };
        const client = createClient();
        const data = await readAndValidateJson(o.fromJson, 'tool-definition', { skip: o.skipValidation });
        return client.addTool(toolServerId as string, data);
      }, () => md.success('Tool added.')),
    );

  // tool-servers tools update <toolServerId> <toolName>
  addSkipValidationOption(
    tools
      .command('update <toolServerId> <toolName>')
      .description(
        'Update a tool definition. Does not support renaming (function.name is immutable here). To rename a tool, use: devic tool-servers tools rename <toolServerId> <oldName> <newName> — or pass --rename-to <newName> as a shortcut.',
      )
      .option('--from-json <file>', 'Read update payload from JSON file (- for stdin)')
      .option('--rename-to <newName>', 'Rename the tool. Runs the full update-definition flow under the hood; cannot be combined with --from-json.'),
  ).action(
      withAction(async (toolServerId: unknown, toolName: unknown, opts: unknown) => {
        const o = opts as { fromJson?: string; renameTo?: string; skipValidation?: boolean };
        const client = createClient();
        const id = toolServerId as string;
        const name = toolName as string;

        if (o.renameTo) {
          if (o.fromJson) {
            throw new DevicCliError(
              '--rename-to cannot be combined with --from-json. Rename first, then update the tool by its new name.',
              'INVALID_USAGE',
            );
          }
          const result = await renameToolInDefinition(client, id, name, o.renameTo);
          return { _action: 'renamed', ...result };
        }

        if (!o.fromJson) {
          throw new DevicCliError(
            'Either --from-json <file> or --rename-to <newName> is required.',
            'INVALID_USAGE',
          );
        }

        const data = await readAndValidateJson(o.fromJson, 'tool-definition', { skip: o.skipValidation });
        const payloadName = (data as { function?: { name?: unknown } })?.function?.name;
        if (typeof payloadName === 'string' && payloadName !== name) {
          throw new DevicCliError(
            [
              `The field "function.name" cannot be modified with this command.`,
              `  Detected name change: "${name}" -> "${payloadName}".`,
              `  To rename a tool, use one of:`,
              `    devic tool-servers tools rename ${id} ${name} ${payloadName}`,
              `    devic tool-servers tools update ${id} ${name} --rename-to ${payloadName}`,
            ].join('\n'),
            'TOOL_RENAME_NOT_SUPPORTED',
          );
        }

        return client.updateTool(id, name, data);
      }, (d) => {
        const r = d as { _action?: string; oldName?: string; newName?: string };
        if (r?._action === 'renamed') {
          return md.success(`Tool renamed: ${md.code(r.oldName!)} -> ${md.code(r.newName!)}`);
        }
        return md.success('Tool updated.');
      }),
    );

  // tool-servers tools rename <toolServerId> <oldName> <newName>
  tools
    .command('rename <toolServerId> <oldName> <newName>')
    .description('Rename a tool. Internally fetches the tool server definition, swaps function.name and PATCHes the definition back.')
    .action(
      withAction(async (toolServerId: unknown, oldName: unknown, newName: unknown) => {
        const client = createClient();
        const result = await renameToolInDefinition(
          client,
          toolServerId as string,
          oldName as string,
          newName as string,
        );
        return { _action: 'renamed', ...result };
      }, (d) => {
        const r = d as { oldName: string; newName: string };
        return md.success(`Tool renamed: ${md.code(r.oldName)} -> ${md.code(r.newName)}`);
      }),
    );

  // tool-servers tools delete <toolServerId> <toolName>
  tools
    .command('delete <toolServerId> <toolName>')
    .description('Delete a tool from a tool server')
    .action(
      withAction(async (toolServerId: unknown, toolName: unknown) => {
        const client = createClient();
        return client.deleteTool(toolServerId as string, toolName as string);
      }, () => md.success('Tool deleted.')),
    );

  // tool-servers tools test <toolServerId> <toolName>
  tools
    .command('test <toolServerId> <toolName>')
    .description('Test a tool call with parameters')
    .requiredOption('--from-json <file>', 'Read test parameters from JSON file (- for stdin)')
    .option('--metadata-from-json <file>', 'Read the conversation metadata from JSON file: the values of {{field}} in the URL, the endpoint and the authentication')
    .action(
      withAction(async (toolServerId: unknown, toolName: unknown, opts: unknown) => {
        const o = opts as { fromJson: string; metadataFromJson?: string };
        const client = createClient();
        const data = await readJsonInput(o.fromJson);
        const metadata = o.metadataFromJson ? await readJsonInput(o.metadataFromJson) : undefined;
        return client.testTool(toolServerId as string, toolName as string, data, metadata);
      }, (d) => {
        const r = d as any;
        const lines = [md.h(2, 'Tool Test Result'), ''];
        lines.push(`**Success:** ${r.success ? 'Yes' : 'No'}`);
        if (r.executionTimeMs != null) lines.push(`**Execution Time:** ${r.executionTimeMs}ms`);
        if (r.requestUrl) lines.push(`**Request:** ${md.code(`${r.requestMethod || 'GET'} ${r.requestUrl}`)}`);
        if (r.error) lines.push(`**Error:** ${r.error}`);
        if (r.data != null) {
          lines.push('', md.h(3, 'Response'), md.codeBlock(JSON.stringify(r.data, null, 2), 'json'));
        }
        return lines.join('\n');
      }),
    );
}
