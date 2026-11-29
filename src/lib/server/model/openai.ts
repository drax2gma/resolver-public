import type { PredictionOutput } from '../../types';
import { buildPrompt } from './prompt';
import { parseModelOutput } from './output';
import type { ModelProvider, PredictionInput } from './provider';

interface OpenAIResponse {
  choices?: Array<{ message?: { content?: string } }>;
  error?: { message?: string };
}

/**
 * OpenAI-kompatibilis végpont (bitnet serve, llama-server) providere.
 * A kérés-forma szándékosan a minimális közös részhalmaz: system/user
 * messages, temperature 0, max_tokens, és a Qwen3 ChatML-hez
 * `enable_thinking: false`. A JSON-t a prompt kéri, a választ a közös
 * séma validálja, hibánál egy repair-körrel.
 */
export class OpenAIProvider implements ModelProvider {
  name = 'openai';
  model: string;
  private baseUrl: string;
  private apiKey: string;
  private timeoutMs: number;
  private numPredict: number;
  private fallbackUrl: string;
  private fallbackModel: string;
  private primaryTimeoutMs: number;

  constructor(options?: {
    baseUrl?: string;
    model?: string;
    apiKey?: string;
    timeoutMs?: number;
    numPredict?: number;
    fallbackUrl?: string;
    fallbackModel?: string;
    primaryTimeoutMs?: number;
  }) {
    const raw = options?.baseUrl ?? process.env.OPENAI_BASE_URL ?? 'http://127.0.0.1:8080/v1';
    this.baseUrl = raw.replace(/\/+$/, '');
    this.model = options?.model ?? process.env.OPENAI_MODEL ?? 'hu-ternary-4b';
    this.apiKey = options?.apiKey ?? process.env.OPENAI_API_KEY ?? '';
    this.timeoutMs = options?.timeoutMs ?? Number(process.env.MODEL_TIMEOUT_MS ?? 240_000);
    this.numPredict = options?.numPredict ?? Number(process.env.MODEL_NUM_PREDICT ?? 120);
    const fallback =
      options?.fallbackUrl ?? process.env.OPENAI_FALLBACK_URL ?? '';
    this.fallbackUrl = fallback.replace(/\/+$/, '');
    this.fallbackModel =
      options?.fallbackModel ?? process.env.OPENAI_FALLBACK_MODEL ?? this.model;
    this.primaryTimeoutMs =
      options?.primaryTimeoutMs ??
      Number(process.env.OPENAI_PRIMARY_TIMEOUT_MS ?? 15_000);
  }

  /** Az elsődleges (GPU-s) végpont rövid timeouttal, hiba esetén a fallback. */
  private async chatWithFallback(system: string, user: string): Promise<string> {
    if (!this.fallbackUrl) return this.chat(system, user, this.baseUrl, this.model, this.timeoutMs);
    try {
      return await this.chat(system, user, this.baseUrl, this.model, this.primaryTimeoutMs);
    } catch (error) {
      // A GPU-claim hideg/foglalt lehet; a CPU-s fallback mindig elérhető.
      return this.chat(system, user, this.fallbackUrl, this.fallbackModel, this.timeoutMs);
    }
  }

  private async chat(
    system: string,
    user: string,
    baseUrl: string,
    model: string,
    timeoutMs: number
  ): Promise<string> {
    const body = {
      model,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user }
      ],
      temperature: 0,
      max_tokens: this.numPredict,
      stream: false,
      chat_template_kwargs: { enable_thinking: false }
    };
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (this.apiKey) headers.authorization = `Bearer ${this.apiKey}`;

    const response = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs)
    });
    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw new Error(`OpenAI HTTP ${response.status}: ${text.slice(0, 300)}`);
    }
    const data = (await response.json()) as OpenAIResponse;
    if (data.error?.message) throw new Error(`OpenAI: ${data.error.message}`);
    const content = data.choices?.[0]?.message?.content;
    if (!content) throw new Error('OpenAI: üres válasz');
    return content;
  }

  async predict(input: PredictionInput): Promise<PredictionOutput> {
    const { system, user } = buildPrompt(
      input.ticket,
      input.candidates,
      input.examples,
      input.rules,
      input.topics
    );

    const first = await this.chatWithFallback(system, user);
    try {
      return parseModelOutput(first);
    } catch (error) {
      const repair = `${user}\n\nA korábbi válaszod nem volt érvényes JSON a sémában. Csak a JSON-t add vissza, semmi mást.`;
      const second = await this.chatWithFallback(system, repair);
      try {
        return parseModelOutput(second);
      } catch (secondError) {
        throw new Error(
          `Érvénytelen modellválasz: ${(secondError as Error).message}; első hiba: ${(error as Error).message}`
        );
      }
    }
  }

  private async healthAt(baseUrl: string, model: string): Promise<{ ok: boolean; detail: string }> {
    try {
      const response = await fetch(`${baseUrl}/models`, {
        signal: AbortSignal.timeout(5000)
      });
      if (!response.ok) return { ok: false, detail: `HTTP ${response.status}` };
      const data = (await response.json()) as { data?: Array<{ id?: string }> };
      const ids = (data.data ?? []).map((item) => item.id ?? '').filter(Boolean);
      const found = ids.some(
        (id) => id === model || id.startsWith(model) || model.startsWith(id)
      );
      return {
        ok: found,
        detail: found
          ? `modell elérhető: ${model}`
          : `modell nincs a listában (${model}); elérhető: ${ids.slice(0, 5).join(', ') || 'nincs'}`
      };
    } catch (error) {
      return { ok: false, detail: (error as Error).message };
    }
  }

  async health(): Promise<{ ok: boolean; detail: string }> {
    const primary = await this.healthAt(this.baseUrl, this.model);
    if (primary.ok || !this.fallbackUrl) return primary;
    const fallback = await this.healthAt(this.fallbackUrl, this.fallbackModel);
    if (fallback.ok) {
      return { ok: true, detail: `fallback (${fallback.detail}); primary: ${primary.detail}` };
    }
    return primary;
  }
}
