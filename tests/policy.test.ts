import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createDb } from '../src/lib/server/db';
import { loadTicketFiles } from '../src/lib/server/data';
import { parseTicketText } from '../src/lib/parse-ticket';
import { predictText } from '../src/lib/server/predict';
import type { ModelProvider, PredictionInput } from '../src/lib/server/model/provider';
import type { PredictionOutput } from '../src/lib/types';

process.env.MODEL_PROVIDER = 'fake';

function providerWith(pick: (input: PredictionInput) => PredictionOutput): ModelProvider {
  return {
    name: 'stub',
    model: 'stub',
    health: async () => ({ ok: true, detail: 'stub' }),
    predict: async (input) => pick(input)
  };
}

function modelOutput(input: PredictionInput, primary: string): PredictionOutput {
  return {
    primary,
    alternatives: input.candidates
      .map((candidate) => candidate.id)
      .filter((id) => id !== primary)
      .slice(0, 2),
    additional_solver_ids: [],
    confidence: 0.9,
    rationale: 'stub',
    topics: input.topics,
    missing_info: []
  };
}

function demoTicket() {
  const ticket = loadTicketFiles().find((item) => item.externalId === 'DEMO-001');
  if (!ticket) throw new Error('DEMO-001 hiányzik');
  return ticket;
}

describe('routing policy', () => {
  beforeEach(() => {
    process.env.ROUTING_POLICY = 'hybrid';
    process.env.POLICY_DELTA = '0.10';
    delete process.env.MODEL_FAILURE_POLICY;
  });

  afterEach(() => {
    delete process.env.ROUTING_POLICY;
    delete process.env.POLICY_DELTA;
    delete process.env.MODEL_FAILURE_POLICY;
  });

  it('anchors a low-ranked model pick to the retrieval top', async () => {
    const db = createDb(':memory:');
    const provider = providerWith((input) => {
      const low = [...input.candidates].sort((a, b) => a.retrievalScore - b.retrievalScore)[0];
      return modelOutput(input, low.id);
    });

    const result = await predictText(db, demoTicket(), { provider });

    expect(result.policy.mode).toBe('retrieval-anchor');
    expect(result.output.primary).toBe(result.candidates[0].id);
    expect(result.output.alternatives).toContain('juhasz-andras');
  });

  it('keeps a model pick inside the retrieval window', async () => {
    const db = createDb(':memory:');
    const provider = providerWith((input) => modelOutput(input, input.candidates[0].id));

    const result = await predictText(db, demoTicket(), { provider });

    expect(result.policy.mode).toBe('model-window');
    expect(result.output.primary).toBe(result.candidates[0].id);
  });

  it('flags a ticket without a topic and caps confidence', async () => {
    const db = createDb(':memory:');
    const result = await predictText(db, parseTicketText('???'));

    expect(result.topics).toHaveLength(0);
    expect(result.output.missing_info).toContain(
      'Nincs egyértelmű témakör; add meg a rendszert és a hibát.'
    );
    expect(result.confidence).toBeLessThanOrEqual(0.3);
  });

  it('falls back to retrieval when the provider throws', async () => {
    const db = createDb(':memory:');
    const provider = providerWith(() => {
      throw new Error('boom');
    });

    const result = await predictText(db, demoTicket(), { provider });

    expect(result.policy.mode).toBe('retrieval-fallback');
    expect(result.output.primary).toBe(result.candidates[0].id);
    expect(result.policy.modelPrimary).toBeNull();
    expect(result.output.confidence).toBeGreaterThan(0);
  });

  it('rethrows provider errors in strict mode', async () => {
    process.env.MODEL_FAILURE_POLICY = 'strict';
    const db = createDb(':memory:');
    const provider = providerWith(() => {
      throw new Error('boom');
    });

    await expect(predictText(db, demoTicket(), { provider })).rejects.toThrow(/boom/);
  });

  it('always uses the retrieval top in retrieval mode', async () => {
    process.env.ROUTING_POLICY = 'retrieval';
    const db = createDb(':memory:');
    const provider = providerWith((input) => {
      const low = [...input.candidates].sort((a, b) => a.retrievalScore - b.retrievalScore)[0];
      return modelOutput(input, low.id);
    });

    const result = await predictText(db, demoTicket(), { provider });

    expect(result.policy.mode).toBe('retrieval');
    expect(result.output.primary).toBe(result.candidates[0].id);
  });

  it('keeps the old model behavior in model mode', async () => {
    process.env.ROUTING_POLICY = 'model';
    const db = createDb(':memory:');
    const provider = providerWith((input) => {
      const low = [...input.candidates].sort((a, b) => a.retrievalScore - b.retrievalScore)[0];
      return modelOutput(input, low.id);
    });

    const result = await predictText(db, demoTicket(), { provider });

    expect(result.policy.mode).toBe('model');
    expect(result.output.primary).not.toBe(result.candidates[0].id);
  });
});
