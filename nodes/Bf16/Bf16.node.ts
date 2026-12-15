import type {
  IExecuteFunctions,
  ILoadOptionsFunctions,
  INodeExecutionData,
  INodePropertyOptions,
  INodeType,
  INodeTypeDescription,
} from 'n8n-workflow';

const FALLBACK_MODEL_OPTIONS: INodePropertyOptions[] = [
  {
    name: 'DeepSeek V4.1 Flash 1214 (1M, Vision, $0.24/$0.90)',
    value: 'deepseek/deepseek-v4.1-flash-uncensored',
  },
  {
    name: 'DeepSeek V4.1 Flash Fast (1M, Vision, $0.28/$1.12)',
    value: 'deepseek/deepseek-v4.1-flash-uncensored-fast',
  },
  {
    name: 'DeepSeek V4.1 Flash 1017 EXL3 2.5bpw (1M, Vision, $0.2548/$0.98)',
    value: 'bf16/deepseek-v4.1-flash-1017-exl3-2.5bpw',
  },
  {
    name: 'Qwen4 35B-A3B (1M, Vision, $0.058/$0.34)',
    value: 'qwen/qwen4-35b-a3b-uncensored',
  },
  {
    name: 'GLM-5.3 Flash Vision (1M, Vision, $0.30/$1.12)',
    value: 'zai-org/glm-5.3-flash-uncensored',
  },
  {
    name: 'GLM-5.3 Flagship (1M, $1.35/$4.20)',
    value: 'zai-org/glm-5.3-uncensored',
  },
  {
    name: 'Kimi K3.1 Pro (1M, Vision, $1.95/$6.90)',
    value: 'moonshotai/kimi-k3.1-pro-uncensored',
  },
  {
    name: 'bf16/auto (Smart Router — Balanced)',
    value: 'bf16/auto',
  },
  {
    name: 'bf16/auto:fast (Smart Router — Fast)',
    value: 'bf16/auto:fast',
  },
  {
    name: 'bf16/auto:coding (Smart Router — Coding)',
    value: 'bf16/auto:coding',
  },
  {
    name: 'bf16/auto:reasoning (Smart Router — Reasoning)',
    value: 'bf16/auto:reasoning',
  },
];

interface LiveModelItem {
  id?: string;
  name?: string;
  context_length?: number;
  max_output_tokens?: number;
  bf16?: {
    display_name?: string;
    pricing_usd_per_1m?: {
      input?: string;
      output?: string;
    };
  };
}

interface CliManifestModelItem {
  id?: string;
  name?: string;
  is_router?: boolean;
  context_window?: number;
  max_output_tokens?: number;
  pricing_per_million?: {
    input?: number;
    cached_input?: number;
    output?: number;
  } | null;
}

interface CliManifestPayload {
  schema_version?: number;
  models?: CliManifestModelItem[];
}

const MANIFEST_CACHE_TTL_MS = 5 * 60 * 1000;
const manifestOptionsCache = new Map<
  string,
  { options: INodePropertyOptions[]; fetchedAt: number }
>();

function formatContextTag(tokens?: number): string {
  if (!tokens || !Number.isFinite(tokens)) return '';
  if (tokens >= 1_000_000) {
    const m = tokens / 1_048_576;
    return Number.isInteger(m) ? `${m}M` : `${(tokens / 1_000_000).toFixed(1)}M`;
  }
  return `${Math.round(tokens / 1024)}K`;
}

export function formatManifestModelOptions(
  manifest: CliManifestPayload | null | undefined
): INodePropertyOptions[] {
  const items = Array.isArray(manifest?.models) ? manifest.models : [];
  if (items.length === 0) return [];
  const concrete = items.filter(
    (m) => m.id && !m.is_router && !m.id.startsWith('bf16/auto')
  );
  const routers = items.filter(
    (m) => m.id && (m.is_router || m.id.startsWith('bf16/auto'))
  );
  return [...concrete, ...routers].map((m) => {
    const id = String(m.id);
    const display = m.name || id;
    const parts: string[] = [];
    const ctxTag = formatContextTag(m.context_window);
    if (ctxTag) parts.push(ctxTag);
    if (m.max_output_tokens) {
      parts.push(`${Math.round(m.max_output_tokens / 1024)}K out`);
    }
    const p = m.pricing_per_million;
    if (p && typeof p.input === 'number' && typeof p.output === 'number') {
      parts.push(`$${p.input}/$${p.output}`);
    }
    return {
      name: parts.length > 0 ? `${display} (${parts.join(', ')})` : display,
      value: id,
    };
  });
}

export class Bf16 implements INodeType {
  description: INodeTypeDescription = {
    displayName: 'bf16.ai',
    name: 'bf16',
    icon: 'file:bf16.svg',
    group: ['transform'],
    version: 1,
    subtitle: '={{$parameter["operation"] + ": " + $parameter["model"]}}',
    description:
      'Run 1M-context uncensored open-weight LLMs via bf16.ai with strict Zero Data Retention',
    defaults: {
      name: 'bf16.ai',
    },
    inputs: ['main'],
    outputs: ['main'],
    credentials: [
      {
        name: 'bf16Api',
        required: true,
      },
    ],
    properties: [
      {
        displayName: 'Operation',
        name: 'operation',
        type: 'options',
        noDataExpression: true,
        options: [
          {
            name: 'Chat Completion',
            value: 'chatCompletion',
            action: 'Create a chat completion',
          },
          {
            name: 'List Models',
            value: 'listModels',
            action: 'List active models and live pricing',
          },
        ],
        default: 'chatCompletion',
      },
      {
        displayName: 'Model Name or ID',
        name: 'model',
        type: 'options',
        description:
          'Choose from the live /v1/cli-manifest.json catalog, or specify a model ID using an expression',
        typeOptions: {
          loadOptionsMethod: 'getModels',
        },
        displayOptions: {
          show: { operation: ['chatCompletion'] },
        },
        default: 'deepseek/deepseek-v4.1-flash-uncensored',
      },
      {
        displayName: 'System Prompt',
        name: 'systemPrompt',
        type: 'string',
        typeOptions: { rows: 3 },
        displayOptions: {
          show: { operation: ['chatCompletion'] },
        },
        default: '',
      },
      {
        displayName: 'User Prompt',
        name: 'prompt',
        type: 'string',
        typeOptions: { rows: 5 },
        required: true,
        displayOptions: {
          show: { operation: ['chatCompletion'] },
        },
        default: '',
      },
      {
        displayName: 'Options',
        name: 'options',
        type: 'collection',
        placeholder: 'Add Option',
        default: {},
        displayOptions: {
          show: { operation: ['chatCompletion'] },
        },
        options: [
          {
            displayName: 'Temperature',
            name: 'temperature',
            type: 'number',
            typeOptions: { minValue: 0, maxValue: 2, numberPrecision: 2 },
            default: 0.2,
          },
          {
            displayName: 'Max Tokens',
            name: 'maxTokens',
            type: 'number',
            default: 4096,
          },
          {
            displayName: 'JSON Output Mode',
            name: 'jsonMode',
            type: 'boolean',
            default: false,
          },
        ],
      },
    ],
  };

  methods = {
    loadOptions: {
      async getModels(
        this: ILoadOptionsFunctions
      ): Promise<INodePropertyOptions[]> {
        try {
          const credentials = await this.getCredentials('bf16Api').catch(
            () => null
          );
          const baseUrl = String(
            credentials?.baseUrl || 'https://api.bf16.ai/v1'
          ).replace(/\/$/, '');

          const cached = manifestOptionsCache.get(baseUrl);
          if (cached && Date.now() - cached.fetchedAt < MANIFEST_CACHE_TTL_MS) {
            return cached.options;
          }

          // 1. Primary: fetch edge-cached /v1/cli-manifest.json (3s timeout)
          try {
            const manifest = (await this.helpers.httpRequest({
              method: 'GET',
              url: `${baseUrl}/cli-manifest.json`,
              timeout: 3000,
              json: true,
            })) as CliManifestPayload;
            const manifestOpts = formatManifestModelOptions(manifest);
            if (manifestOpts.length > 0) {
              manifestOptionsCache.set(baseUrl, {
                options: manifestOpts,
                fetchedAt: Date.now(),
              });
              return manifestOpts;
            }
          } catch {
            // Silent fallback to /v1/models below
          }

          // 2. Fallback: fetch /v1/models (3s timeout)
          const res = (await this.helpers.httpRequest({
            method: 'GET',
            url: `${baseUrl}/models`,
            timeout: 3000,
            json: true,
          })) as { data?: LiveModelItem[] };
          const items = Array.isArray(res?.data) ? res.data : [];
          if (items.length === 0) return FALLBACK_MODEL_OPTIONS;
          const concrete = items.filter(
            (m) => m.id && !m.id.startsWith('bf16/auto')
          );
          const routers = items.filter(
            (m) => m.id && m.id.startsWith('bf16/auto')
          );
          const options = [...concrete, ...routers].map((m) => {
            const id = String(m.id);
            const display = m.bf16?.display_name || m.name || id;
            const p = m.bf16?.pricing_usd_per_1m;
            const priceTag =
              p?.input && p?.output ? ` ($${p.input}/$${p.output})` : '';
            return {
              name: `${display}${priceTag}`,
              value: id,
            };
          });
          manifestOptionsCache.set(baseUrl, {
            options,
            fetchedAt: Date.now(),
          });
          return options;
        } catch {
          return FALLBACK_MODEL_OPTIONS;
        }
      },
    },
  };

  async execute(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
    const items = this.getInputData();
    const returnData: INodeExecutionData[] = [];
    const credentials = await this.getCredentials('bf16Api');
    const baseUrl = String(
      credentials.baseUrl || 'https://api.bf16.ai/v1'
    ).replace(/\/$/, '');

    for (let i = 0; i < items.length; i++) {
      const operation = this.getNodeParameter('operation', i) as string;

      if (operation === 'listModels') {
        const res = await this.helpers.httpRequestWithAuthentication.call(
          this,
          'bf16Api',
          { method: 'GET', url: `${baseUrl}/models`, json: true }
        );
        returnData.push({ json: res });
        continue;
      }

      const model = this.getNodeParameter('model', i) as string;
      const systemPrompt = this.getNodeParameter('systemPrompt', i) as string;
      const prompt = this.getNodeParameter('prompt', i) as string;
      const options = this.getNodeParameter('options', i) as {
        temperature?: number;
        maxTokens?: number;
        jsonMode?: boolean;
      };

      const messages: Array<{ role: string; content: string }> = [];
      if (systemPrompt.trim()) {
        messages.push({ role: 'system', content: systemPrompt });
      }
      messages.push({ role: 'user', content: prompt });

      const body: Record<string, unknown> = {
        model,
        messages,
      };
      if (options.temperature !== undefined) body.temperature = options.temperature;
      if (options.maxTokens !== undefined) body.max_tokens = options.maxTokens;
      if (options.jsonMode) body.response_format = { type: 'json_object' };

      const response = await this.helpers.httpRequestWithAuthentication.call(
        this,
        'bf16Api',
        {
          method: 'POST',
          url: `${baseUrl}/chat/completions`,
          body,
          json: true,
        }
      );

      const content = response?.choices?.[0]?.message?.content ?? '';
      returnData.push({
        json: {
          content,
          model: response?.model ?? model,
          usage: response?.usage ?? null,
          raw: response,
        },
      });
    }

    return [returnData];
  }
}
