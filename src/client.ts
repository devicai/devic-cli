import type {
  AssistantSpecialization,
  ModelCatalogProvider,
  AsyncResponse,
  ProcessMessageDto,
  ChatMessage,
  RealtimeChatHistory,
  ChatHistory,
  ConversationSummary,
  ListConversationsResponse,
  ToolCallResponse,
  FeedbackSubmission,
  FeedbackEntry,
  AgentThreadDto,
  AgentDto,
  ToolServerDto,
  McpEventType,
  McpEventSourceTest,
  McpEventSchemaSuggestion,
  ToolDefinition,
  ApiError,
  IntegrationAuth,
  SkillCatalogItem,
  SkillCatalogPage,
  SkillTree,
} from './types.js';
import { DevicApiError } from './errors.js';

const ENVELOPE_KEYS = new Set(['success', 'data', 'meta', 'error']);

function isGatewayEnvelope(value: unknown): value is { data: unknown } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const obj = value as Record<string, unknown>;
  if (!('data' in obj)) return false;
  for (const key of Object.keys(obj)) {
    if (!ENVELOPE_KEYS.has(key)) return false;
  }
  return true;
}

export interface DevicApiClientConfig {
  apiKey: string;
  baseUrl: string;
  /** Optional async hook to obtain a new access token after a 401. */
  refreshToken?: () => Promise<string>;
  /** Optional hook that returns true when the token should be refreshed before sending. */
  shouldRefreshProactively?: () => boolean;
  /**
   * Person of the account to act as on the Workspaces API (userUID or email),
   * sent as `X-Devic-User`. Without it an API key acts as the account's "API"
   * integration.
   */
  actingUser?: string;
}

const WORKSPACES_BASE = '/api/v1/workspaces';

type Query = Record<string, string | number | boolean | undefined | null>;

function queryString(query?: Query): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query ?? {})) {
    if (value != null && value !== '') params.set(key, String(value));
  }
  const q = params.toString();
  return q ? `?${q}` : '';
}

function seg(value: string): string {
  return encodeURIComponent(value);
}

/**
 * "Request validation failed" says nothing about what to fix; the public API
 * sends the failing fields in `details.validationErrors`, so they go in the
 * message.
 */
function withValidationDetails(message: string, errors: unknown): string {
  if (!Array.isArray(errors) || !errors.length) return message;
  const lines: string[] = [];
  const walk = (list: any[], path: string) => {
    for (const e of list) {
      const at = path ? `${path}.${e?.property}` : String(e?.property);
      for (const text of Object.values(e?.constraints ?? {})) lines.push(String(text));
      if (Array.isArray(e?.children) && e.children.length) walk(e.children, at);
    }
  };
  walk(errors, '');
  return lines.length ? `${message}: ${lines.join('; ')}` : message;
}

export class DevicApiClient {
  private config: DevicApiClientConfig;
  private refreshing?: Promise<string>;

  constructor(config: DevicApiClientConfig) {
    this.config = config;
  }

  async getModels(): Promise<ModelCatalogProvider[]> {
    return this.request<ModelCatalogProvider[]>('/api/v1/models');
  }

  private async refresh(): Promise<string> {
    if (!this.config.refreshToken) {
      throw new Error('No refresh handler configured');
    }
    if (!this.refreshing) {
      this.refreshing = this.config.refreshToken().finally(() => {
        this.refreshing = undefined;
      });
    }
    const next = await this.refreshing;
    this.config.apiKey = next;
    return next;
  }

  private async request<T>(
    endpoint: string,
    options: RequestInit = {},
  ): Promise<T> {
    const response = await this.send(endpoint, options);

    // 204 No Content has no body to parse (e.g. recording an uninstall).
    if (response.status === 204) return undefined as T;

    const data = await response.json();
    if (isGatewayEnvelope(data)) {
      return data.data as T;
    }
    return data as T;
  }

  /**
   * Same auth, refresh and error handling as {@link request}, but hands back
   * the successful `Response` untouched — for binary downloads, where the body
   * is bytes and the headers (Content-Disposition, Content-Type) matter.
   */
  async requestRaw(endpoint: string, options: RequestInit = {}): Promise<Response> {
    return this.send(endpoint, options);
  }

  private async send(
    endpoint: string,
    options: RequestInit = {},
    isRetry = false,
  ): Promise<Response> {
    if (
      !isRetry &&
      this.config.refreshToken &&
      this.config.shouldRefreshProactively?.()
    ) {
      try {
        await this.refresh();
      } catch {
        // Fall through; the request will likely 401 and we'll surface the original error.
      }
    }

    const url = `${this.config.baseUrl}${endpoint}`;
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${this.config.apiKey}`,
      'devic-api-source': 'cli',
      // Acting as a person of the account only means something to the
      // Workspaces API; elsewhere the header is never sent.
      ...(this.config.actingUser && endpoint.startsWith(WORKSPACES_BASE)
        ? { 'X-Devic-User': this.config.actingUser }
        : {}),
      ...(options.headers as Record<string, string> | undefined),
    };

    const response = await fetch(url, { ...options, headers });

    if (!response.ok) {
      // Auto-refresh on 401 if we have a refresh hook, then retry once.
      if (response.status === 401 && this.config.refreshToken && !isRetry) {
        try {
          await this.refresh();
          return this.send(endpoint, options, true);
        } catch (err) {
          // Refresh failed — fall through to surface the original 401.
        }
      }

      let errorData: ApiError;
      try {
        const body = await response.json();
        if (body && typeof body.error === 'object' && body.error !== null) {
          errorData = body.error as ApiError;
        } else {
          errorData = {
            statusCode: typeof body?.statusCode === 'number' ? body.statusCode : response.status,
            // `hint`: what the developer can do, when `message` is written for end users.
            message: withValidationDetails(
              (typeof body?.hint === 'string' && body.hint) || (body?.message ?? response.statusText),
              body?.details?.validationErrors,
            ),
            error: typeof body?.error === 'string' ? body.error : undefined,
            // Preserve structured error details the backend may attach (e.g.
            // INVALID_SUBAGENTS) so the CLI can render an actionable hint.
            field: typeof body?.field === 'string' ? body.field : undefined,
            invalidSubagents: Array.isArray(body?.invalidSubagents)
              ? body.invalidSubagents
              : undefined,
            setupRequired:
              body?.code === 'INTEGRATION_SETUP_REQUIRED' ? body : undefined,
          };
        }
      } catch {
        errorData = { statusCode: response.status, message: response.statusText };
      }
      if (!errorData.statusCode) errorData.statusCode = response.status;
      throw new DevicApiError(errorData);
    }

    return response;
  }

  // ── Assistants ──

  async getAssistants(external = false, projectId?: string): Promise<AssistantSpecialization[]> {
    const params = new URLSearchParams();
    if (external) params.set('external', 'true');
    if (projectId) params.set('projectId', projectId);
    const q = params.toString();
    return this.request<AssistantSpecialization[]>(`/api/v1/assistants${q ? `?${q}` : ''}`);
  }

  async getAssistant(identifier: string): Promise<AssistantSpecialization> {
    return this.request<AssistantSpecialization>(`/api/v1/assistants/${identifier}`);
  }

  async createAssistant(data: Record<string, unknown>): Promise<AssistantSpecialization> {
    return this.request(`/api/v1/assistants`, { method: 'POST', body: JSON.stringify(data) });
  }

  async updateAssistant(identifier: string, data: Record<string, unknown>): Promise<AssistantSpecialization> {
    return this.request(`/api/v1/assistants/${identifier}`, { method: 'PATCH', body: JSON.stringify(data) });
  }

  async deleteAssistant(identifier: string): Promise<unknown> {
    return this.request(`/api/v1/assistants/${identifier}`, { method: 'DELETE' });
  }

  async sendMessage(assistantId: string, dto: ProcessMessageDto, signal?: AbortSignal): Promise<ChatMessage[]> {
    const qs = dto.skipSummarization ? '?skipSummarization=true' : '';
    return this.request<ChatMessage[]>(`/api/v1/assistants/${assistantId}/messages${qs}`, {
      method: 'POST',
      body: JSON.stringify(dto),
      signal,
    });
  }

  async sendMessageAsync(assistantId: string, dto: ProcessMessageDto): Promise<AsyncResponse> {
    const qs = dto.skipSummarization ? '&skipSummarization=true' : '';
    return this.request<AsyncResponse>(`/api/v1/assistants/${assistantId}/messages?async=true${qs}`, {
      method: 'POST',
      body: JSON.stringify(dto),
    });
  }

  async getRealtimeHistory(assistantId: string, chatUid: string): Promise<RealtimeChatHistory> {
    return this.request<RealtimeChatHistory>(`/api/v1/assistants/${assistantId}/chats/${chatUid}/realtime`);
  }

  async getChatHistory(assistantId: string, chatUid: string): Promise<ChatHistory> {
    return this.request<ChatHistory>(`/api/v1/assistants/${assistantId}/chats/${chatUid}`);
  }

  async listConversations(
    assistantId: string,
    opts?: { offset?: number; limit?: number; omitContent?: boolean; tenantId?: string; subtenantId?: string },
  ): Promise<unknown> {
    const params = new URLSearchParams();
    if (opts?.offset != null) params.set('offset', String(opts.offset));
    if (opts?.limit != null) params.set('limit', String(opts.limit));
    if (opts?.omitContent) params.set('omitContent', 'true');
    if (opts?.tenantId) params.set('tenantId', opts.tenantId);
    if (opts?.subtenantId) params.set('subtenantId', opts.subtenantId);
    const q = params.toString();
    return this.request(`/api/v1/assistants/${assistantId}/chats${q ? `?${q}` : ''}`);
  }

  async searchChats(
    filters: Record<string, unknown>,
    opts?: { offset?: number; limit?: number; omitContent?: boolean },
  ): Promise<unknown> {
    const params = new URLSearchParams();
    if (opts?.offset != null) params.set('offset', String(opts.offset));
    if (opts?.limit != null) params.set('limit', String(opts.limit));
    if (opts?.omitContent) params.set('omitContent', 'true');
    const q = params.toString();
    return this.request(`/api/v1/assistants/chats${q ? `?${q}` : ''}`, {
      method: 'POST',
      body: JSON.stringify(filters),
    });
  }

  async stopChat(assistantId: string, chatUid: string): Promise<{ chatUid: string; message: string }> {
    return this.request(`/api/v1/assistants/${assistantId}/chats/${chatUid}/stop`, { method: 'POST' });
  }

  async sendToolResponses(assistantId: string, chatUid: string, responses: ToolCallResponse[]): Promise<AsyncResponse> {
    return this.request(`/api/v1/assistants/${assistantId}/chats/${chatUid}/tool-response`, {
      method: 'POST',
      body: JSON.stringify({ responses }),
    });
  }

  // ── Chat Feedback ──

  async submitChatFeedback(assistantId: string, chatUid: string, data: FeedbackSubmission): Promise<FeedbackEntry> {
    return this.request(`/api/v1/assistants/${assistantId}/chats/${chatUid}/feedback`, {
      method: 'POST',
      body: JSON.stringify(data),
    });
  }

  async getChatFeedback(assistantId: string, chatUid: string): Promise<FeedbackEntry[]> {
    return this.request(`/api/v1/assistants/${assistantId}/chats/${chatUid}/feedback`);
  }

  // ── Agents ──

  async listAgents(opts?: {
    offset?: number;
    limit?: number;
    archived?: boolean;
    projectId?: string;
  }): Promise<unknown> {
    const params = new URLSearchParams();
    if (opts?.offset != null) params.set('offset', String(opts.offset));
    if (opts?.limit != null) params.set('limit', String(opts.limit));
    if (opts?.archived != null) params.set('archived', String(opts.archived));
    if (opts?.projectId) params.set('projectId', opts.projectId);
    const q = params.toString();
    return this.request(`/api/v1/agents${q ? `?${q}` : ''}`);
  }

  async getAgent(agentId: string): Promise<AgentDto> {
    return this.request(`/api/v1/agents/${agentId}`);
  }

  async createAgent(data: Record<string, unknown>): Promise<AgentDto> {
    return this.request(`/api/v1/agents`, { method: 'POST', body: JSON.stringify(data) });
  }

  async updateAgent(agentId: string, data: Record<string, unknown>): Promise<AgentDto> {
    return this.request(`/api/v1/agents/${agentId}`, { method: 'PATCH', body: JSON.stringify(data) });
  }

  async deleteAgent(agentId: string): Promise<unknown> {
    return this.request(`/api/v1/agents/${agentId}`, { method: 'DELETE' });
  }

  // ── Threads ──

  async createThread(agentId: string, data: { message: string; tags?: string[]; metadata?: Record<string, unknown> }): Promise<unknown> {
    return this.request(`/api/v1/agents/${agentId}/threads`, { method: 'POST', body: JSON.stringify(data) });
  }

  async listThreads(
    agentId: string,
    opts?: { offset?: number; limit?: number; state?: string; startDate?: string; endDate?: string; dateOrder?: string; tags?: string; omitContent?: boolean; tenantId?: string; subtenantId?: string },
  ): Promise<unknown> {
    const params = new URLSearchParams();
    if (opts?.offset != null) params.set('offset', String(opts.offset));
    if (opts?.limit != null) params.set('limit', String(opts.limit));
    if (opts?.state) params.set('state', opts.state);
    if (opts?.startDate) params.set('startDate', opts.startDate);
    if (opts?.endDate) params.set('endDate', opts.endDate);
    if (opts?.dateOrder) params.set('dateOrder', opts.dateOrder);
    if (opts?.tags) params.set('tags', opts.tags);
    if (opts?.omitContent) params.set('omitContent', 'true');
    if (opts?.tenantId) params.set('tenantId', opts.tenantId);
    if (opts?.subtenantId) params.set('subtenantId', opts.subtenantId);
    const q = params.toString();
    return this.request(`/api/v1/agents/${agentId}/threads${q ? `?${q}` : ''}`);
  }

  async getThread(threadId: string, withTasks = false): Promise<AgentThreadDto> {
    const q = withTasks ? '?withTasks=true' : '';
    return this.request(`/api/v1/agents/threads/${threadId}${q}`);
  }

  async updateThread(threadId: string, data: Record<string, unknown>): Promise<unknown> {
    return this.request(`/api/v1/agents/threads/${threadId}`, { method: 'PATCH', body: JSON.stringify(data) });
  }

  async handleApproval(threadId: string, approved: boolean, message?: string, retry?: boolean): Promise<unknown> {
    // The API decides via `action: 'approved' | 'rejected'`; any other body
    // shape is treated as a rejection.
    return this.request(`/api/v1/agents/threads/${threadId}/approval`, {
      method: 'POST',
      body: JSON.stringify({ action: approved ? 'approved' : 'rejected', message, ...(retry && { retry: true }) }),
    });
  }

  async completeThread(threadId: string, state: string): Promise<unknown> {
    return this.request(`/api/v1/agents/threads/${threadId}/complete`, {
      method: 'POST',
      body: JSON.stringify({ state }),
    });
  }

  async pauseThread(threadId: string): Promise<unknown> {
    return this.request(`/api/v1/agents/threads/${threadId}/pause`, { method: 'POST' });
  }

  async resumeThread(threadId: string): Promise<unknown> {
    return this.request(`/api/v1/agents/threads/${threadId}/resume`, { method: 'POST' });
  }

  async evaluateThread(threadId: string): Promise<unknown> {
    return this.request(`/api/v1/agents/threads/${threadId}/evaluate`, { method: 'POST' });
  }

  async getThreadEvaluation(threadId: string): Promise<unknown> {
    return this.request(`/api/v1/agents/threads/${threadId}/evaluation`);
  }

  // ── Thread Feedback ──

  async submitThreadFeedback(threadId: string, data: FeedbackSubmission): Promise<FeedbackEntry> {
    return this.request(`/api/v1/agents/threads/${threadId}/feedback`, {
      method: 'POST',
      body: JSON.stringify(data),
    });
  }

  async getThreadFeedback(threadId: string): Promise<FeedbackEntry[]> {
    return this.request(`/api/v1/agents/threads/${threadId}/feedback`);
  }

  // ── Costs ──

  async getDailyCosts(agentId: string, opts?: { startDate?: string; endDate?: string }): Promise<unknown> {
    const params = new URLSearchParams();
    if (opts?.startDate) params.set('startDate', opts.startDate);
    if (opts?.endDate) params.set('endDate', opts.endDate);
    const q = params.toString();
    return this.request(`/api/v1/agents/agents/${agentId}/costs/daily${q ? `?${q}` : ''}`);
  }

  async getMonthlyCosts(agentId: string, opts?: { startMonth?: string; endMonth?: string }): Promise<unknown> {
    const params = new URLSearchParams();
    if (opts?.startMonth) params.set('startMonth', opts.startMonth);
    if (opts?.endMonth) params.set('endMonth', opts.endMonth);
    const q = params.toString();
    return this.request(`/api/v1/agents/agents/${agentId}/costs/monthly${q ? `?${q}` : ''}`);
  }

  async getCostSummary(agentId: string): Promise<unknown> {
    return this.request(`/api/v1/agents/agents/${agentId}/costs/summary`);
  }

  // ── Tool Servers ──

  async listToolServers(opts?: {
    offset?: number;
    limit?: number;
    projectId?: string;
  }): Promise<unknown> {
    const params = new URLSearchParams();
    if (opts?.offset != null) params.set('offset', String(opts.offset));
    if (opts?.limit != null) params.set('limit', String(opts.limit));
    if (opts?.projectId) params.set('projectId', opts.projectId);
    const q = params.toString();
    return this.request(`/api/v1/tool-servers${q ? `?${q}` : ''}`);
  }

  async getToolServer(toolServerId: string): Promise<ToolServerDto> {
    return this.request(`/api/v1/tool-servers/${toolServerId}`);
  }

  async createToolServer(data: Record<string, unknown>): Promise<ToolServerDto> {
    return this.request(`/api/v1/tool-servers`, { method: 'POST', body: JSON.stringify(data) });
  }

  async updateToolServer(toolServerId: string, data: Record<string, unknown>): Promise<ToolServerDto> {
    return this.request(`/api/v1/tool-servers/${toolServerId}`, { method: 'PATCH', body: JSON.stringify(data) });
  }

  async deleteToolServer(toolServerId: string): Promise<unknown> {
    return this.request(`/api/v1/tool-servers/${toolServerId}`, { method: 'DELETE' });
  }

  async cloneToolServer(toolServerId: string): Promise<ToolServerDto> {
    return this.request(`/api/v1/tool-servers/${toolServerId}/clone`, { method: 'POST' });
  }

  // ── Tool Server Definition ──

  async getToolServerDefinition(toolServerId: string): Promise<unknown> {
    return this.request(`/api/v1/tool-servers/${toolServerId}/definition`);
  }

  async updateToolServerDefinition(toolServerId: string, data: Record<string, unknown>): Promise<unknown> {
    return this.request(`/api/v1/tool-servers/${toolServerId}/definition`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    });
  }

  // ── Tools ──

  async listTools(
    toolServerId: string,
    opts?: { available?: boolean; limit?: number; cursor?: string },
  ): Promise<unknown> {
    const params = new URLSearchParams();
    // Only sent when asked for: an app integration answers with its whole
    // catalogue instead of the tools the server exposes.
    if (opts?.available) params.set('available', 'true');
    if (opts?.limit != null) params.set('limit', String(opts.limit));
    if (opts?.cursor) params.set('cursor', opts.cursor);
    const q = params.toString();
    return this.request(
      `/api/v1/tool-servers/${toolServerId}/tools${q ? `?${q}` : ''}`,
    );
  }

  async getTool(toolServerId: string, toolName: string): Promise<ToolDefinition> {
    return this.request(`/api/v1/tool-servers/${toolServerId}/tools/${toolName}`);
  }

  async addTool(toolServerId: string, tool: Record<string, unknown>): Promise<unknown> {
    return this.request(`/api/v1/tool-servers/${toolServerId}/tools`, {
      method: 'POST',
      body: JSON.stringify({ tool }),
    });
  }

  async updateTool(toolServerId: string, toolName: string, data: Record<string, unknown>): Promise<unknown> {
    return this.request(`/api/v1/tool-servers/${toolServerId}/tools/${toolName}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    });
  }

  async deleteTool(toolServerId: string, toolName: string): Promise<unknown> {
    return this.request(`/api/v1/tool-servers/${toolServerId}/tools/${toolName}`, { method: 'DELETE' });
  }

  // The gateway owns authentication and tenant scope. Never forward a service
  // credential, clientUID header or an arbitrary API path from command input.
  async evaluation(path: string[], options: { query?: Query; method?: 'GET' | 'POST' | 'PUT' | 'DELETE'; body?: unknown } = {}): Promise<unknown> {
    for (const id of path) {
      if (!id || id === '.' || id === '..' || /[/?#%\\\x00-\x1f]/.test(id)) {
        throw new Error('Invalid evaluation resource ID');
      }
    }
    const route = path.map(seg).join('/');
    return this.request('/api/v1/evals/' + route + queryString(options.query), {
      method: options.method ?? 'GET',
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
    });
  }

  async listTenantTiers(): Promise<unknown> {
    return this.request(`/api/v1/tenant-tiers`);
  }

  async getTenantTier(tierId: string): Promise<unknown> {
    return this.request(`/api/v1/tenant-tiers/${encodeURIComponent(tierId)}`);
  }

  async createTenantTier(data: Record<string, unknown>): Promise<unknown> {
    return this.request(`/api/v1/tenant-tiers`, { method: 'POST', body: JSON.stringify(data) });
  }

  async updateTenantTier(tierId: string, data: Record<string, unknown>): Promise<unknown> {
    return this.request(`/api/v1/tenant-tiers/${encodeURIComponent(tierId)}`, { method: 'PATCH', body: JSON.stringify(data) });
  }

  async deleteTenantTier(tierId: string): Promise<unknown> {
    return this.request(`/api/v1/tenant-tiers/${encodeURIComponent(tierId)}`, { method: 'DELETE' });
  }

  async testTool(toolServerId: string, toolName: string, parameters: Record<string, unknown>, metadata?: Record<string, unknown>): Promise<unknown> {
    return this.request(`/api/v1/tool-servers/${toolServerId}/tools/${toolName}/test`, {
      method: 'POST',
      body: JSON.stringify({ parameters, ...(metadata && { metadata }) }),
    });
  }

  // ── MCP events of a tool server ──

  /** Calls an event's source (saved or not) and checks it against the events contract. */
  async testEventSource(
    toolServerId: string,
    body: { event: McpEventType; cursor?: string; arguments?: Record<string, unknown>; limit?: number },
  ): Promise<McpEventSourceTest> {
    return this.request(`/api/v1/tool-servers/${toolServerId}/events/test`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
  }

  /** Asks a model for an event's payload schema from its source's events. Saves nothing. */
  async suggestEventPayloadSchema(
    toolServerId: string,
    body: { event: McpEventType; cursor?: string; arguments?: Record<string, unknown> },
  ): Promise<McpEventSchemaSuggestion> {
    return this.request(`/api/v1/tool-servers/${toolServerId}/events/payload-schema`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
  }

  // ── Environments ──

  async listEnvironments(opts?: {
    projectId?: string;
    offset?: number;
    limit?: number;
  }): Promise<unknown> {
    const params = new URLSearchParams();
    if (opts?.projectId) params.set('projectId', opts.projectId);
    if (opts?.offset != null) params.set('offset', String(opts.offset));
    if (opts?.limit != null) params.set('limit', String(opts.limit));
    const q = params.toString();
    return this.request(`/api/v1/environments${q ? `?${q}` : ''}`);
  }

  async getEnvironment(environmentId: string): Promise<unknown> {
    return this.request(`/api/v1/environments/${environmentId}`);
  }

  async createEnvironment(data: Record<string, unknown>): Promise<unknown> {
    return this.request(`/api/v1/environments`, {
      method: 'POST',
      body: JSON.stringify(data),
    });
  }

  async updateEnvironment(
    environmentId: string,
    data: Record<string, unknown>,
  ): Promise<unknown> {
    return this.request(`/api/v1/environments/${environmentId}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    });
  }

  async deleteEnvironment(environmentId: string): Promise<unknown> {
    return this.request(`/api/v1/environments/${environmentId}`, {
      method: 'DELETE',
    });
  }

  async getEnvironmentConnections(environmentId: string): Promise<unknown> {
    return this.request(`/api/v1/environments/${environmentId}/connections`);
  }

  async connectEnvironment(
    environmentId: string,
    entityType: 'agent' | 'assistant',
    entityId: string,
    envVars?: Record<string, string>,
  ): Promise<unknown> {
    return this.request(
      `/api/v1/environments/${environmentId}/connections/${entityType}/${entityId}`,
      { method: 'PUT', body: JSON.stringify(envVars ? { envVars } : {}) },
    );
  }

  async disconnectEnvironment(
    environmentId: string,
    entityType: 'agent' | 'assistant',
    entityId: string,
  ): Promise<unknown> {
    return this.request(
      `/api/v1/environments/${environmentId}/connections/${entityType}/${entityId}`,
      { method: 'DELETE' },
    );
  }

  async initializeEnvironmentSnapshot(environmentId: string): Promise<unknown> {
    return this.request(
      `/api/v1/environments/${environmentId}/snapshot/initialize`,
      { method: 'POST', body: JSON.stringify({}) },
    );
  }

  async listEnvironmentTenantSnapshots(
    environmentId: string,
    opts?: { limit?: number; skip?: number },
  ): Promise<unknown> {
    const params = new URLSearchParams();
    if (opts?.limit != null) params.set('limit', String(opts.limit));
    if (opts?.skip != null) params.set('skip', String(opts.skip));
    const q = params.toString();
    return this.request(
      `/api/v1/environments/${environmentId}/tenant-snapshots${q ? `?${q}` : ''}`,
    );
  }

  async initializeTenantSnapshot(
    environmentId: string,
    tenantId: string,
  ): Promise<unknown> {
    return this.request(
      `/api/v1/environments/${environmentId}/tenant-snapshots/${encodeURIComponent(
        tenantId,
      )}/initialize`,
      { method: 'POST', body: JSON.stringify({}) },
    );
  }

  async deleteTenantSnapshot(
    environmentId: string,
    tenantId: string,
  ): Promise<unknown> {
    return this.request(
      `/api/v1/environments/${environmentId}/tenant-snapshots/${encodeURIComponent(
        tenantId,
      )}`,
      { method: 'DELETE' },
    );
  }

  async listEnvironmentSessions(environmentId: string): Promise<unknown> {
    return this.request(`/api/v1/environments/${environmentId}/sessions`);
  }

  async getEnvironmentSession(
    environmentId: string,
    sessionId: string,
  ): Promise<unknown> {
    return this.request(
      `/api/v1/environments/${environmentId}/sessions/${sessionId}`,
    );
  }

  async listEnvironmentClis(environmentId: string): Promise<unknown> {
    return this.request(`/api/v1/environments/${environmentId}/clis`);
  }

  // ── Sandboxes ──

  async startSandbox(
    environmentId: string,
    data: Record<string, unknown> = {},
  ): Promise<unknown> {
    return this.request(`/api/v1/environments/${environmentId}/sandbox/start`, {
      method: 'POST',
      body: JSON.stringify(data),
    });
  }

  async sandboxStatus(environmentId: string): Promise<unknown> {
    return this.request(`/api/v1/environments/${environmentId}/sandbox/status`);
  }

  async execInSandbox(
    environmentId: string,
    data: Record<string, unknown>,
  ): Promise<unknown> {
    return this.request(`/api/v1/environments/${environmentId}/sandbox/exec`, {
      method: 'POST',
      body: JSON.stringify(data),
    });
  }

  async stopSandbox(
    environmentId: string,
    data: Record<string, unknown>,
  ): Promise<unknown> {
    return this.request(`/api/v1/environments/${environmentId}/sandbox/stop`, {
      method: 'POST',
      body: JSON.stringify(data),
    });
  }

  async listSandboxFiles(
    environmentId: string,
    data: Record<string, unknown>,
  ): Promise<unknown> {
    return this.request(
      `/api/v1/environments/${environmentId}/sandbox/files/list`,
      { method: 'POST', body: JSON.stringify(data) },
    );
  }

  async readSandboxFile(
    environmentId: string,
    data: Record<string, unknown>,
  ): Promise<unknown> {
    return this.request(
      `/api/v1/environments/${environmentId}/sandbox/files/read`,
      { method: 'POST', body: JSON.stringify(data) },
    );
  }

  async writeSandboxFile(
    environmentId: string,
    data: Record<string, unknown>,
  ): Promise<unknown> {
    return this.request(
      `/api/v1/environments/${environmentId}/sandbox/files/write`,
      { method: 'POST', body: JSON.stringify(data) },
    );
  }

  // ── Projects ──

  async listProjects(opts?: {
    archived?: boolean;
    offset?: number;
    limit?: number;
  }): Promise<unknown> {
    const params = new URLSearchParams();
    if (opts?.archived != null) params.set('archived', String(opts.archived));
    if (opts?.offset != null) params.set('offset', String(opts.offset));
    if (opts?.limit != null) params.set('limit', String(opts.limit));
    const q = params.toString();
    return this.request(`/api/v1/projects${q ? `?${q}` : ''}`);
  }

  async getProject(projectId: string): Promise<unknown> {
    return this.request(`/api/v1/projects/${projectId}`);
  }

  async createProject(data: Record<string, unknown>): Promise<unknown> {
    return this.request(`/api/v1/projects`, { method: 'POST', body: JSON.stringify(data) });
  }

  async updateProject(projectId: string, data: Record<string, unknown>): Promise<unknown> {
    return this.request(`/api/v1/projects/${projectId}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    });
  }

  async archiveProject(projectId: string): Promise<unknown> {
    return this.request(`/api/v1/projects/${projectId}`, { method: 'DELETE' });
  }

  async getProjectThreads(
    projectId: string,
    opts?: { offset?: number; limit?: number },
  ): Promise<unknown> {
    const params = new URLSearchParams();
    if (opts?.offset != null) params.set('offset', String(opts.offset));
    if (opts?.limit != null) params.set('limit', String(opts.limit));
    const q = params.toString();
    return this.request(`/api/v1/projects/${projectId}/threads${q ? `?${q}` : ''}`);
  }

  async getProjectConversations(
    projectId: string,
    opts?: { offset?: number; limit?: number },
  ): Promise<unknown> {
    const params = new URLSearchParams();
    if (opts?.offset != null) params.set('offset', String(opts.offset));
    if (opts?.limit != null) params.set('limit', String(opts.limit));
    const q = params.toString();
    return this.request(`/api/v1/projects/${projectId}/conversations${q ? `?${q}` : ''}`);
  }

  async getProjectStats(projectId: string): Promise<unknown> {
    return this.request(`/api/v1/projects/${projectId}/stats`);
  }

  async getProjectDailyCosts(
    projectId: string,
    opts?: { startDate?: string; endDate?: string; tenantId?: string },
  ): Promise<unknown> {
    const params = new URLSearchParams();
    if (opts?.startDate) params.set('startDate', opts.startDate);
    if (opts?.endDate) params.set('endDate', opts.endDate);
    if (opts?.tenantId) params.set('tenantId', opts.tenantId);
    const q = params.toString();
    return this.request(`/api/v1/projects/${projectId}/costs/daily${q ? `?${q}` : ''}`);
  }

  async getProjectMonthlyCosts(
    projectId: string,
    opts?: { startMonth?: string; endMonth?: string; tenantId?: string },
  ): Promise<unknown> {
    const params = new URLSearchParams();
    if (opts?.startMonth) params.set('startMonth', opts.startMonth);
    if (opts?.endMonth) params.set('endMonth', opts.endMonth);
    if (opts?.tenantId) params.set('tenantId', opts.tenantId);
    const q = params.toString();
    return this.request(`/api/v1/projects/${projectId}/costs/monthly${q ? `?${q}` : ''}`);
  }

  // ── Documents ──

  async listDocuments(opts?: {
    projectId?: string;
    status?: string;
    fileType?: string;
    search?: string;
    folderId?: string;
    parentOnly?: boolean;
    offset?: number;
    limit?: number;
  }): Promise<unknown> {
    const params = new URLSearchParams();
    if (opts?.projectId) params.set('projectId', opts.projectId);
    if (opts?.status) params.set('status', opts.status);
    if (opts?.fileType) params.set('fileType', opts.fileType);
    if (opts?.search) params.set('search', opts.search);
    if (opts?.folderId) params.set('folderId', opts.folderId);
    if (opts?.parentOnly) params.set('parentOnly', 'true');
    if (opts?.offset != null) params.set('offset', String(opts.offset));
    if (opts?.limit != null) params.set('limit', String(opts.limit));
    const q = params.toString();
    return this.request(`/api/v1/documents${q ? `?${q}` : ''}`);
  }

  async getDocument(documentId: string): Promise<unknown> {
    return this.request(`/api/v1/documents/${documentId}`);
  }

  async createMarkdownDocument(data: {
    name: string;
    markdownContent: string;
    projectId?: string;
    parentDocumentId?: string;
    /** Files the document straight into a folder — no follow-up update needed. */
    folderId?: string;
    /** Flags the document as a skill (its SKILL.md frontmatter names it). */
    isSkill?: boolean;
    tags?: string[];
  }): Promise<unknown> {
    return this.request(`/api/v1/documents`, {
      method: 'POST',
      body: JSON.stringify(data),
    });
  }

  async updateDocument(documentId: string, data: Record<string, unknown>): Promise<unknown> {
    return this.request(`/api/v1/documents/${documentId}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    });
  }

  async deleteDocument(documentId: string): Promise<unknown> {
    return this.request(`/api/v1/documents/${documentId}`, { method: 'DELETE' });
  }

  async listDocumentVersions(documentId: string): Promise<unknown> {
    return this.request(`/api/v1/documents/${documentId}/versions`);
  }

  async getDocumentVersion(documentId: string, version: number): Promise<unknown> {
    return this.request(`/api/v1/documents/${documentId}/versions/${version}`);
  }

  async revertDocument(documentId: string, version: number): Promise<unknown> {
    return this.request(`/api/v1/documents/${documentId}/revert/${version}`, {
      method: 'POST',
    });
  }

  async getDocumentSubdocuments(documentId: string): Promise<unknown> {
    return this.request(`/api/v1/documents/${documentId}/subdocuments`);
  }

  async getDocumentUsage(documentId: string): Promise<unknown> {
    return this.request(`/api/v1/documents/${documentId}/usage`);
  }

  async attachDocument(
    documentId: string,
    targetType: 'agent' | 'assistant',
    targetId: string,
  ): Promise<unknown> {
    return this.request(`/api/v1/documents/${documentId}/attach`, {
      method: 'POST',
      body: JSON.stringify({ targetType, targetId }),
    });
  }

  async detachDocument(
    documentId: string,
    targetType: 'agent' | 'assistant',
    targetId: string,
  ): Promise<unknown> {
    return this.request(`/api/v1/documents/${documentId}/detach`, {
      method: 'POST',
      body: JSON.stringify({ targetType, targetId }),
    });
  }

  // ── Document Folders ──

  async listDocumentFolders(opts?: { projectId?: string }): Promise<unknown> {
    const params = new URLSearchParams();
    if (opts?.projectId) params.set('projectId', opts.projectId);
    const q = params.toString();
    return this.request(`/api/v1/document-folders${q ? `?${q}` : ''}`);
  }

  async createDocumentFolder(data: {
    name: string;
    projectId?: string;
    parentFolderId?: string;
    color?: string;
  }): Promise<unknown> {
    return this.request(`/api/v1/document-folders`, {
      method: 'POST',
      body: JSON.stringify(data),
    });
  }

  async updateDocumentFolder(folderId: string, data: Record<string, unknown>): Promise<unknown> {
    return this.request(`/api/v1/document-folders/${folderId}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    });
  }

  async deleteDocumentFolder(folderId: string, deleteDocuments = false): Promise<unknown> {
    const q = deleteDocuments ? '?deleteDocuments=true' : '';
    return this.request(`/api/v1/document-folders/${folderId}${q}`, {
      method: 'DELETE',
    });
  }

  // ── Skills ──

  async listSkills(opts?: {
    tags?: string[];
    search?: string;
    projectId?: string;
    page?: number;
    limit?: number;
  }): Promise<SkillCatalogItem[] | SkillCatalogPage> {
    const params = new URLSearchParams();
    if (opts?.tags?.length) params.set('tags', opts.tags.join(','));
    if (opts?.search) params.set('search', opts.search);
    if (opts?.projectId) params.set('projectId', opts.projectId);
    if (opts?.page != null) params.set('page', String(opts.page));
    if (opts?.limit != null) params.set('limit', String(opts.limit));
    const q = params.toString();
    return this.request(`/api/v1/documents/skills${q ? `?${q}` : ''}`);
  }

  /**
   * Creates a folder-skill: the folder plus its SKILL.md manifest, with the
   * name/description frontmatter already written. One call instead of the
   * folder + manifest + naming-convention dance.
   */
  async scaffoldSkill(data: {
    name: string;
    description?: string;
    projectId?: string;
    parentFolderId?: string;
    tags?: string[];
  }): Promise<{ folder: Record<string, unknown>; skillDoc: Record<string, unknown> }> {
    return this.request(`/api/v1/documents/skills/scaffold`, {
      method: 'POST',
      body: JSON.stringify(data),
    });
  }

  async listSkillTags(projectId?: string): Promise<string[]> {
    const q = projectId ? `?projectId=${encodeURIComponent(projectId)}` : '';
    return this.request(`/api/v1/documents/skills/tags${q}`);
  }

  async getSkillTree(
    id: string,
    type?: 'document' | 'folder',
  ): Promise<SkillTree> {
    const q = type ? `?type=${type}` : '';
    return this.request(`/api/v1/documents/skills/${id}/tree${q}`);
  }

  /**
   * Downloads a skill tree and records the install for the calling user. What
   * we report here (agents, scope, CLI version) is what an admin sees in the
   * skills management view.
   */
  async installSkill(
    id: string,
    type?: 'document' | 'folder',
    install?: {
      agents?: string[];
      scope?: 'project' | 'global';
      cliVersion?: string;
    },
  ): Promise<SkillTree> {
    const q = type ? `?type=${type}` : '';
    return this.request(`/api/v1/documents/skills/${id}/install${q}`, {
      method: 'POST',
      body: JSON.stringify(install ?? {}),
    });
  }

  /** Records that the skill is no longer installed on this machine. */
  async uninstallSkill(
    id: string,
    scope?: 'project' | 'global',
  ): Promise<void> {
    const q = scope ? `?scope=${scope}` : '';
    await this.request(`/api/v1/documents/skills/${id}/install${q}`, {
      method: 'DELETE',
    });
  }

  // ── Integrations (connected-app catalogue) ──

  async listIntegrations(opts?: {
    limit?: number;
    cursor?: string;
    search?: string;
  }): Promise<unknown> {
    const params = new URLSearchParams();
    if (opts?.limit != null) params.set('limit', String(opts.limit));
    if (opts?.cursor) params.set('cursor', opts.cursor);
    if (opts?.search) params.set('search', opts.search);
    const q = params.toString();
    return this.request(`/api/v1/integrations${q ? `?${q}` : ''}`);
  }

  async getIntegration(app: string): Promise<unknown> {
    return this.request(`/api/v1/integrations/${encodeURIComponent(app)}`);
  }

  async listIntegrationTriggers(
    app: string,
    opts?: { limit?: number; cursor?: string; search?: string },
  ): Promise<unknown> {
    const params = new URLSearchParams();
    if (opts?.limit != null) params.set('limit', String(opts.limit));
    if (opts?.cursor) params.set('cursor', opts.cursor);
    if (opts?.search) params.set('search', opts.search);
    const q = params.toString();
    return this.request(
      `/api/v1/integrations/${encodeURIComponent(app)}/triggers${q ? `?${q}` : ''}`,
    );
  }

  async getIntegrationTrigger(app: string, slug: string): Promise<unknown> {
    return this.request(
      `/api/v1/integrations/${encodeURIComponent(app)}/triggers/${encodeURIComponent(slug)}`,
    );
  }

  /** How an app can be connected, and what each way asks for. */
  async integrationAuth(app: string): Promise<IntegrationAuth> {
    return this.request(`/api/v1/integrations/${encodeURIComponent(app)}/auth`);
  }

  /**
   * Connects an account. `connected` is true when the app took a credential
   * and needed no browser; otherwise `authorizationUrl` must be opened.
   *
   * Throws a 400 carrying `INTEGRATION_SETUP_REQUIRED` when the app needs
   * credentials that were not sent — its `fields` say which.
   */
  async connectIntegration(
    app: string,
    body: {
      authScheme?: string;
      appCredentials?: Record<string, string>;
      accountFields?: Record<string, string>;
    } = {},
  ): Promise<{ connected: boolean; authorizationUrl?: string }> {
    return this.request(`/api/v1/integrations/${encodeURIComponent(app)}/connect`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
  }

  async integrationConnectionStatus(
    app: string,
  ): Promise<{ connected: boolean }> {
    return this.request(
      `/api/v1/integrations/${encodeURIComponent(app)}/connection-status`,
    );
  }

  async createIntegrationServer(
    app: string,
    body: { name?: string; tools?: string[] },
  ): Promise<ToolServerDto> {
    return this.request(`/api/v1/integrations/${encodeURIComponent(app)}/servers`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
  }

  async listConnectedIntegrations(): Promise<unknown> {
    return this.request(`/api/v1/integrations/connected`);
  }

  async listIntegrationTools(
    id: string,
    opts?: { available?: boolean; limit?: number; cursor?: string },
  ): Promise<unknown> {
    const params = new URLSearchParams();
    if (opts?.available) params.set('available', 'true');
    if (opts?.limit != null) params.set('limit', String(opts.limit));
    if (opts?.cursor) params.set('cursor', opts.cursor);
    const q = params.toString();
    return this.request(
      `/api/v1/integrations/servers/${id}/tools${q ? `?${q}` : ''}`,
    );
  }

  async updateIntegrationTools(
    id: string,
    body: { enable?: string[]; disable?: string[]; all?: boolean },
  ): Promise<unknown> {
    return this.request(`/api/v1/integrations/servers/${id}/tools`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    });
  }

  async testIntegrationTool(
    id: string,
    toolName: string,
    parameters?: Record<string, unknown>,
  ): Promise<unknown> {
    return this.request(
      `/api/v1/integrations/servers/${id}/tools/${encodeURIComponent(
        toolName,
      )}/test`,
      { method: 'POST', body: JSON.stringify({ parameters: parameters ?? {} }) },
    );
  }

  // ── Triggers (subscriptions) ──

  async listTriggers(opts?: {
    toolServerId?: string;
    agentId?: string;
    assistantId?: string;
    limit?: number;
    offset?: number;
  }): Promise<unknown> {
    const params = new URLSearchParams();
    if (opts?.toolServerId) params.set('toolServerId', opts.toolServerId);
    if (opts?.agentId) params.set('agentId', opts.agentId);
    if (opts?.assistantId) params.set('assistantId', opts.assistantId);
    if (opts?.limit != null) params.set('limit', String(opts.limit));
    if (opts?.offset != null) params.set('offset', String(opts.offset));
    const q = params.toString();
    return this.request(`/api/v1/triggers${q ? `?${q}` : ''}`);
  }

  async getTrigger(id: string): Promise<unknown> {
    return this.request(`/api/v1/triggers/${id}`);
  }

  async createTrigger(body: Record<string, unknown>): Promise<unknown> {
    return this.request(`/api/v1/triggers`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
  }

  async updateTrigger(
    id: string,
    body: Record<string, unknown>,
  ): Promise<unknown> {
    return this.request(`/api/v1/triggers/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    });
  }

  async deleteTrigger(id: string): Promise<unknown> {
    return this.request(`/api/v1/triggers/${id}`, { method: 'DELETE' });
  }

  async listTriggerEvents(
    id: string,
    opts?: { limit?: number; offset?: number },
  ): Promise<unknown> {
    const params = new URLSearchParams();
    if (opts?.limit != null) params.set('limit', String(opts.limit));
    if (opts?.offset != null) params.set('offset', String(opts.offset));
    const q = params.toString();
    return this.request(`/api/v1/triggers/${id}/events${q ? `?${q}` : ''}`);
  }

  // ── Code snippets ──

  async listCodeSnippets(opts?: {
    search?: string;
    language?: string;
    enabled?: 'true' | 'false' | 'all';
    tag?: string;
    projectId?: string;
    limit?: number;
    offset?: number;
  }): Promise<unknown> {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(opts ?? {})) {
      if (value != null && value !== '') params.set(key, String(value));
    }
    const q = params.toString();
    return this.request(`/api/v1/code-snippets${q ? `?${q}` : ''}`);
  }

  async getCodeSnippet(id: string): Promise<unknown> {
    return this.request(`/api/v1/code-snippets/${encodeURIComponent(id)}`);
  }

  async createCodeSnippet(body: Record<string, unknown>): Promise<unknown> {
    return this.request(`/api/v1/code-snippets`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
  }

  async updateCodeSnippet(
    id: string,
    body: Record<string, unknown>,
  ): Promise<unknown> {
    return this.request(`/api/v1/code-snippets/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    });
  }

  async deleteCodeSnippet(id: string): Promise<unknown> {
    return this.request(`/api/v1/code-snippets/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  }

  async testCodeSnippet(
    id: string,
    body: { inputs?: Record<string, unknown>[]; timeout?: number },
  ): Promise<unknown> {
    return this.request(
      `/api/v1/code-snippets/${encodeURIComponent(id)}/test`,
      { method: 'POST', body: JSON.stringify(body) },
    );
  }

  // ── Workspaces ──
  // Identity is the token's person; with an API key, `actingUser` (header
  // `X-Devic-User`) picks which person of the account the call acts as.

  private ws<T = unknown>(path: string, init: RequestInit = {}, query?: Query): Promise<T> {
    return this.request<T>(`${WORKSPACES_BASE}${path}${queryString(query)}`, init);
  }

  private wsJson<T = unknown>(method: string, path: string, body?: unknown, query?: Query): Promise<T> {
    return this.ws<T>(
      path,
      { method, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) },
      query,
    );
  }

  async getWorkspaceMe(): Promise<unknown> {
    return this.ws('/me');
  }

  async listWorkspaces(query?: Query): Promise<unknown> {
    return this.ws('', {}, query);
  }

  async createWorkspace(body: Record<string, unknown>): Promise<unknown> {
    return this.wsJson('POST', '', body);
  }

  async getWorkspaceCatalog(): Promise<unknown> {
    return this.ws('/catalog');
  }

  async getWorkspace(wid: string): Promise<unknown> {
    return this.ws(`/${seg(wid)}`);
  }

  async updateWorkspace(wid: string, body: Record<string, unknown>): Promise<unknown> {
    return this.wsJson('PATCH', `/${seg(wid)}`, body);
  }

  // Members

  async setWorkspaceMember(wid: string, uid: string, body: { role: string; revision?: number }): Promise<unknown> {
    return this.wsJson('PUT', `/${seg(wid)}/members/${seg(uid)}`, body);
  }

  async removeWorkspaceMember(wid: string, uid: string): Promise<unknown> {
    return this.wsJson('DELETE', `/${seg(wid)}/members/${seg(uid)}`);
  }

  // Assistants

  async listWorkspaceAssistants(wid: string): Promise<unknown> {
    return this.ws(`/${seg(wid)}/assistants`);
  }

  async addWorkspaceAssistant(wid: string, body: Record<string, unknown>): Promise<unknown> {
    return this.wsJson('POST', `/${seg(wid)}/assistants`, body);
  }

  async getWorkspaceAssistant(wid: string, aid: string): Promise<unknown> {
    return this.ws(`/${seg(wid)}/assistants/${seg(aid)}`);
  }

  async updateWorkspaceAssistant(wid: string, aid: string, body: Record<string, unknown>): Promise<unknown> {
    return this.wsJson('PATCH', `/${seg(wid)}/assistants/${seg(aid)}`, body);
  }

  async removeWorkspaceAssistant(wid: string, aid: string, revision?: number): Promise<unknown> {
    return this.wsJson('DELETE', `/${seg(wid)}/assistants/${seg(aid)}`, undefined, { revision });
  }

  // Resources, knowledge and skills

  async getWorkspaceResources(wid: string): Promise<unknown> {
    return this.ws(`/${seg(wid)}/resources`);
  }

  async setWorkspaceResources(wid: string, body: Record<string, unknown>): Promise<unknown> {
    return this.wsJson('PUT', `/${seg(wid)}/resources`, body);
  }

  async getWorkspaceKnowledgeCatalog(wid: string, search?: string): Promise<unknown> {
    return this.ws(`/${seg(wid)}/knowledge/catalog`, {}, { search });
  }

  async getWorkspaceSkillsCatalog(wid: string, search?: string): Promise<unknown> {
    return this.ws(`/${seg(wid)}/skills/catalog`, {}, { search });
  }

  async listWorkspaceDocuments(wid: string, query?: Query): Promise<unknown> {
    return this.ws(`/${seg(wid)}/documents`, {}, query);
  }

  // Threads

  /** Threads across every workspace the caller sees, or one with `workspaceId`. */
  async listWorkspaceThreads(query?: Query): Promise<unknown> {
    return this.ws('/threads', {}, query);
  }

  /**
   * Messages containing `query` (keywords, or a phrase with mode=phrase; case
   * and accents ignored), newest first, across every thread the caller can
   * read, or one workspace / thread. `{ items, hasMore, nextCursor, searchIncomplete }`.
   */
  async searchWorkspaceMessages(query: Query): Promise<unknown> {
    return this.ws('/messages/search', {}, query);
  }

  /**
   * Unread messages that mention the caller (or everyone), newest first, across
   * its workspaces: `{ items, nextCursor }`. Nothing is marked as read.
   */
  async getWorkspaceInbox(query?: Query): Promise<unknown> {
    return this.ws('/inbox', {}, query);
  }

  /** Private conversations of the account: `{ workspaceId, items }` (workspaceId null before the first one). */
  async listDirectMessages(): Promise<unknown> {
    return this.ws('/direct-messages');
  }

  /** The conversation with this person (by userUID or email); the same one if it exists. */
  async openDirectMessage(body: { userUID?: string; email?: string }): Promise<unknown> {
    return this.wsJson('POST', '/direct-messages', body);
  }

  async listThreadsOfWorkspace(wid: string, query?: Query): Promise<unknown> {
    return this.ws(`/${seg(wid)}/threads`, {}, query);
  }

  async createWorkspaceThread(wid: string, body: Record<string, unknown>): Promise<unknown> {
    return this.wsJson('POST', `/${seg(wid)}/threads`, body);
  }

  async getWorkspaceThread(wid: string, tid: string, query?: Query): Promise<unknown> {
    return this.ws(`/${seg(wid)}/threads/${seg(tid)}`, {}, query);
  }

  async listWorkspaceThreadMessages(wid: string, tid: string, query?: Query): Promise<unknown> {
    return this.ws(`/${seg(wid)}/threads/${seg(tid)}/messages`, {}, query);
  }

  async updateWorkspaceThread(wid: string, tid: string, body: Record<string, unknown>): Promise<unknown> {
    return this.wsJson('PATCH', `/${seg(wid)}/threads/${seg(tid)}`, body);
  }

  async postWorkspaceMessage(wid: string, tid: string, body: Record<string, unknown>): Promise<unknown> {
    return this.wsJson('POST', `/${seg(wid)}/threads/${seg(tid)}/messages`, body);
  }

  async markWorkspaceThreadRead(wid: string, tid: string, throughSeq?: number): Promise<unknown> {
    return this.wsJson(
      'POST',
      `/${seg(wid)}/threads/${seg(tid)}/read`,
      throughSeq != null ? { throughSeq } : {},
    );
  }

  async markWorkspaceThreadUnread(wid: string, tid: string): Promise<unknown> {
    return this.wsJson('POST', `/${seg(wid)}/threads/${seg(tid)}/unread`, {});
  }

  async runWorkspaceInvocationAction(
    wid: string,
    tid: string,
    rid: string,
    action: string,
    body: Record<string, unknown> = {},
  ): Promise<unknown> {
    return this.wsJson(
      'POST',
      `/${seg(wid)}/threads/${seg(tid)}/invocations/${seg(rid)}/${seg(action)}`,
      body,
    );
  }

  async listWorkspaceThreadFiles(wid: string, tid: string): Promise<unknown> {
    return this.ws(`/${seg(wid)}/threads/${seg(tid)}/files`);
  }

  /** Binary download: the raw Response, so the caller streams bytes to disk. */
  async downloadWorkspaceThreadFile(wid: string, tid: string, fid: string): Promise<Response> {
    return this.requestRaw(
      `${WORKSPACES_BASE}/${seg(wid)}/threads/${seg(tid)}/files/${seg(fid)}/download`,
    );
  }

  // Core memory of an assistant inside a workspace

  async listWorkspaceCoreMemory(wid: string, aid: string): Promise<unknown> {
    return this.ws(`/${seg(wid)}/assistants/${seg(aid)}/memory/core`);
  }

  async addWorkspaceCoreMemory(wid: string, aid: string, body: Record<string, unknown>): Promise<unknown> {
    return this.wsJson('POST', `/${seg(wid)}/assistants/${seg(aid)}/memory/core`, body);
  }

  async updateWorkspaceCoreMemory(
    wid: string,
    aid: string,
    entryId: string,
    body: Record<string, unknown>,
  ): Promise<unknown> {
    return this.wsJson('PATCH', `/${seg(wid)}/assistants/${seg(aid)}/memory/core/${seg(entryId)}`, body);
  }

  async removeWorkspaceCoreMemory(wid: string, aid: string, entryId: string): Promise<unknown> {
    return this.wsJson('DELETE', `/${seg(wid)}/assistants/${seg(aid)}/memory/core/${seg(entryId)}`);
  }

  // Rules (workspace, or one thread when `tid` is given)

  private rulesPath(wid: string, tid?: string): string {
    return tid ? `/${seg(wid)}/threads/${seg(tid)}/rules` : `/${seg(wid)}/rules`;
  }

  async getWorkspaceRules(wid: string, tid?: string): Promise<unknown> {
    return this.ws(this.rulesPath(wid, tid));
  }

  async setWorkspaceRules(
    wid: string,
    tid: string | undefined,
    body: { content: string; expectedRevision?: number },
  ): Promise<unknown> {
    return this.wsJson('PUT', this.rulesPath(wid, tid), body);
  }

  async getWorkspaceRulesHistory(wid: string, tid?: string, before?: string): Promise<unknown> {
    return this.ws(`${this.rulesPath(wid, tid)}/history`, {}, { before });
  }

  // Automations

  async listWorkspaceAutomations(wid: string): Promise<unknown> {
    return this.ws(`/${seg(wid)}/automations`);
  }

  async createWorkspaceAutomation(wid: string, body: Record<string, unknown>): Promise<unknown> {
    return this.wsJson('POST', `/${seg(wid)}/automations`, body);
  }

  async previewWorkspaceAutomationSchedule(wid: string, body: Record<string, unknown>): Promise<unknown> {
    return this.wsJson('POST', `/${seg(wid)}/automations/schedule-preview`, body);
  }

  async getWorkspaceAutomation(wid: string, id: string): Promise<unknown> {
    return this.ws(`/${seg(wid)}/automations/${seg(id)}`);
  }

  async deleteWorkspaceAutomation(wid: string, id: string): Promise<unknown> {
    return this.wsJson('DELETE', `/${seg(wid)}/automations/${seg(id)}`);
  }

  async updateWorkspaceAutomationSettings(wid: string, id: string, body: Record<string, unknown>): Promise<unknown> {
    return this.wsJson('PATCH', `/${seg(wid)}/automations/${seg(id)}/settings`, body);
  }

  /** `activate`, `invoke`, `test` or `pause`. */
  async runWorkspaceAutomationAction(
    wid: string,
    id: string,
    action: string,
    body: Record<string, unknown> = {},
  ): Promise<unknown> {
    return this.wsJson('POST', `/${seg(wid)}/automations/${seg(id)}/${seg(action)}`, body);
  }

  async listWorkspaceAutomationRuns(wid: string, query?: Query): Promise<unknown> {
    return this.ws(`/${seg(wid)}/automation-runs`, {}, query);
  }

  async getWorkspaceAutomationRun(wid: string, runId: string): Promise<unknown> {
    return this.ws(`/${seg(wid)}/automation-runs/${seg(runId)}`);
  }

  async rerunWorkspaceAutomationRun(wid: string, runId: string): Promise<unknown> {
    return this.wsJson('POST', `/${seg(wid)}/automation-runs/${seg(runId)}/rerun`, {});
  }

  // Composing a draft without the designer: the designer's own read tools.

  async getWorkspaceAutomationCapabilities(wid: string): Promise<unknown> {
    return this.ws(`/${seg(wid)}/automations/capabilities`);
  }

  async listWorkspaceAutomationDestinations(wid: string): Promise<unknown> {
    return this.ws(`/${seg(wid)}/automations/destinations`);
  }

  async listWorkspaceAutomationDestinationAssistants(wid: string, target: string): Promise<unknown> {
    return this.ws(`/${seg(wid)}/automations/destinations/${seg(target)}/assistants`);
  }

  async findWorkspaceAutomationThreads(wid: string, target: string, query?: Query): Promise<unknown> {
    return this.ws(`/${seg(wid)}/automations/destinations/${seg(target)}/threads`, {}, query);
  }

  async readWorkspaceAutomationThread(wid: string, target: string, tid: string, query?: Query): Promise<unknown> {
    return this.ws(`/${seg(wid)}/automations/destinations/${seg(target)}/threads/${seg(tid)}`, {}, query);
  }

  async listWorkspaceAutomationConnections(wid: string): Promise<unknown> {
    return this.ws(`/${seg(wid)}/automations/connections`);
  }

  async listWorkspaceAutomationConnectionTools(wid: string, cid: string): Promise<unknown> {
    return this.ws(`/${seg(wid)}/automations/connections/${seg(cid)}/tools`);
  }

  async searchWorkspaceAutomationTriggers(wid: string, query: Query): Promise<unknown> {
    return this.ws(`/${seg(wid)}/automations/triggers`, {}, query);
  }

  async getWorkspaceAutomationTrigger(wid: string, slug: string): Promise<unknown> {
    return this.ws(`/${seg(wid)}/automations/triggers/${seg(slug)}`);
  }

  /** Saves the next draft version; never activates. */
  async saveWorkspaceAutomationDraft(wid: string, id: string, body: Record<string, unknown>): Promise<unknown> {
    return this.wsJson('PUT', `/${seg(wid)}/automations/${seg(id)}/draft`, body);
  }

  // Workspace integrations (connected app accounts)

  async searchWorkspaceIntegrations(wid: string, query: Query): Promise<unknown> {
    return this.ws(`/${seg(wid)}/integrations/catalog`, {}, query);
  }

  async listWorkspaceConnections(wid: string): Promise<unknown> {
    return this.ws(`/${seg(wid)}/connections`);
  }

  /** Starts a connection; the response carries the authorization `redirectUrl`. */
  async connectWorkspaceIntegration(wid: string, body: Record<string, unknown>): Promise<unknown> {
    return this.wsJson('POST', `/${seg(wid)}/connections`, body);
  }

  async reconnectWorkspaceConnection(wid: string, cid: string, body: Record<string, unknown> = {}): Promise<unknown> {
    return this.wsJson('POST', `/${seg(wid)}/connections/${seg(cid)}/reconnect`, body);
  }

  async setWorkspaceConnectionGrant(wid: string, cid: string, enabled: boolean): Promise<unknown> {
    return this.wsJson(enabled ? 'POST' : 'DELETE', `/${seg(wid)}/connections/${seg(cid)}/grant`, enabled ? {} : undefined);
  }

  // Tools of a connection, run by a person (CLI/agent), outside any assistant

  /** Names and descriptions; `tool` (comma-separated names) adds those tools' arguments schemas. */
  async listWorkspaceConnectionTools(wid: string, cid: string, tool?: string): Promise<unknown> {
    return this.ws(`/${seg(wid)}/connections/${seg(cid)}/tools`, {}, tool ? { tool } : undefined);
  }

  /** Reads run at once; writes return `approval_required` until approved in the app. */
  async runWorkspaceConnectionTool(
    wid: string,
    cid: string,
    name: string,
    body: { arguments: Record<string, unknown>; requestId?: string },
  ): Promise<unknown> {
    return this.wsJson('POST', `/${seg(wid)}/connections/${seg(cid)}/tools/${seg(name)}/run`, body);
  }

  async getWorkspaceToolRequest(wid: string, id: string): Promise<unknown> {
    return this.ws(`/${seg(wid)}/tool-requests/${seg(id)}`);
  }

  // Guided setup of a new account, run by the person's coding agent

  async getOnboarding(): Promise<unknown> {
    return this.request('/api/v1/onboarding');
  }

  async getOnboardingInstructions(): Promise<unknown> {
    return this.request('/api/v1/onboarding/agent/instructions');
  }

  async postOnboarding(what: 'agent' | 'finish', body: Record<string, unknown>): Promise<unknown> {
    return this.request(`/api/v1/onboarding/${what}`, { method: 'POST', body: JSON.stringify(body) });
  }

  // Discovery onboarding run by the person's coding agent (agent mode)

  async getWorkspaceDiscovery(): Promise<unknown> {
    return this.ws('/onboarding/discovery');
  }

  async startWorkspaceDiscoveryAgent(body: Record<string, unknown>): Promise<unknown> {
    return this.wsJson('POST', '/onboarding/discovery/agent', body);
  }

  async getWorkspaceDiscoveryInstructions(): Promise<unknown> {
    return this.ws('/onboarding/discovery/agent/instructions');
  }

  /** `canvas`, `workspaces`, `threads`, `emails`, `steps` or `finish`. */
  async postWorkspaceDiscovery(
    what: 'canvas' | 'workspaces' | 'threads' | 'emails' | 'steps' | 'finish',
    body: Record<string, unknown> = {},
  ): Promise<unknown> {
    return this.wsJson('POST', `/onboarding/discovery/${what}`, body);
  }

  /** Create (confirm) or dismiss a workspace the discovery proposed. */
  async decideWorkspaceDiscoveryProposal(
    key: string,
    decision: 'confirm' | 'dismiss',
    body: Record<string, unknown> = {},
  ): Promise<unknown> {
    return this.wsJson('POST', `/onboarding/discovery/workspaces/${encodeURIComponent(key)}/${decision}`, body);
  }

  async getWorkspaceAutomationRunSummary(wid: string, runId: string): Promise<unknown> {
    return this.ws(`/${seg(wid)}/automation-runs/${seg(runId)}/summary`);
  }
}
