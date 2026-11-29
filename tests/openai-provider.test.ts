import { createServer, type IncomingMessage, type Server } from 'node:http';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { OpenAIProvider } from '../src/lib/server/model/openai';
import type { PredictionInput } from '../src/lib/server/model/provider';

const input: PredictionInput = {
  ticket: {
    externalId: 'T-1',
    targy: 'Nyomtató hiba',
    leiras: 'A nyomtató nem nyomtat.',
    kategoria: null,
    prioritas: null,
    bejelento: null,
    erintett: null,
    rawText: 'Tárgy: Nyomtató hiba\nLeírás: A nyomtató nem nyomtat.'
  },
  candidates: [
    {
      id: 'c01',
      nev: 'Kiss Anna',
      szervezet: 'IT',
      szervezetek: ['IT'],
      szerep: 'helpdesk',
      topicIds: ['nyomtatas'],
      temakorok: ['Nyomtatás'],
      retrievalScore: 0.9,
      affinity: 0,
      topicOverlap: 1,
      keywordHits: 2,
      isSubstitute: false
    }
  ],
  examples: [],
  rules: [],
  topics: ['nyomtatas']
};

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => resolve(body));
  });
}

describe('OpenAI provider', () => {
  let server: Server;
  let baseUrl: string;
  let replies: string[] = [];
  let requestBodies: Array<Record<string, unknown>> = [];

  beforeAll(async () => {
    server = createServer(async (req, res) => {
      if (req.url?.endsWith('/models')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: 'hu-ternary-4b' }] }));
        return;
      }
      requestBodies.push(JSON.parse(await readBody(req)) as Record<string, unknown>);
      const content = replies.shift() ?? '{}';
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content } }] }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('no test port');
    baseUrl = `http://127.0.0.1:${address.port}/v1`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  beforeEach(() => {
    replies = [];
    requestBodies = [];
  });

  it('parses a valid JSON completion and sends thinking off', async () => {
    replies = [
      '{"primary":"c01","confidence":0.82,"topics":["nyomtatas"],"missing_info":[]}'
    ];
    const provider = new OpenAIProvider({ baseUrl, model: 'hu-ternary-4b', timeoutMs: 5000 });
    const output = await provider.predict(input);
    expect(output.primary).toBe('c01');
    expect(output.confidence).toBeCloseTo(0.82);
    expect(output.missing_info).toEqual([]);
    expect(requestBodies).toHaveLength(1);
    expect(requestBodies[0].temperature).toBe(0);
    expect(requestBodies[0].max_tokens).toBe(120);
    expect(requestBodies[0].chat_template_kwargs).toEqual({ enable_thinking: false });
  });

  it('repairs one invalid answer', async () => {
    replies = ['nem json', '{"primary":"c01","confidence":0.5}'];
    const provider = new OpenAIProvider({ baseUrl, model: 'hu-ternary-4b', timeoutMs: 5000 });
    const output = await provider.predict(input);
    expect(output.primary).toBe('c01');
    expect(requestBodies).toHaveLength(2);
  });

  it('falls back to the CPU endpoint when the primary is down', async () => {
    replies = ['{"primary":"c01","confidence":0.7}'];
    const provider = new OpenAIProvider({
      baseUrl: 'http://127.0.0.1:1/v1',
      model: 'hu-ternary-4b',
      fallbackUrl: baseUrl,
      fallbackModel: 'hu-ternary-4b',
      primaryTimeoutMs: 500,
      timeoutMs: 5000
    });
    const output = await provider.predict(input);
    expect(output.primary).toBe('c01');
    expect(requestBodies).toHaveLength(1);
  });

  it('reports health from /models', async () => {
    const provider = new OpenAIProvider({ baseUrl, model: 'hu-ternary-4b', timeoutMs: 5000 });
    const health = await provider.health();
    expect(health.ok).toBe(true);
    expect(health.detail).toContain('hu-ternary-4b');
  });
});
