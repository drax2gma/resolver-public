import { z } from 'zod';
import type { PredictionOutput } from '../../types';

const outputSchema = z.object({
  primary: z.string(),
  alternatives: z.array(z.string()).default([]),
  additional_solver_ids: z.array(z.string()).default([]),
  confidence: z.coerce.number().min(0).max(1).default(0.5),
  rationale: z.string().default(''),
  topics: z.array(z.string()).default([]),
  missing_info: z.array(z.string()).default([])
});

export function stripFences(content: string): string {
  const trimmed = content.trim();
  if (!trimmed.startsWith('```')) return trimmed;
  return trimmed.replace(/^```[a-zA-Z]*\s*/, '').replace(/```$/, '').trim();
}

export function parseModelOutput(content: string): PredictionOutput {
  const raw = JSON.parse(stripFences(content)) as unknown;
  const parsed = outputSchema.parse(raw);
  return {
    primary: parsed.primary,
    alternatives: parsed.alternatives,
    additional_solver_ids: parsed.additional_solver_ids,
    confidence: parsed.confidence,
    rationale: parsed.rationale,
    topics: parsed.topics,
    missing_info: parsed.missing_info
  };
}
