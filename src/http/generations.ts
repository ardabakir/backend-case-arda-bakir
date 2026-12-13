import type { FastifyInstance } from 'fastify';
import type { Generation } from '../domain/generation.js';
import type { GenerationService } from '../service/generation-service.js';
import { requireUserId } from './auth.js';

// Type only; the service checks the content, so those failures map to invalid_prompt.
const createBodySchema = {
  type: 'object',
  required: ['prompt'],
  properties: { prompt: { type: 'string' } },
} as const;

function toResponse(g: Generation) {
  return { id: g.id, prompt: g.prompt, result: g.result, cached: g.cached, createdAt: g.createdAt.toISOString() };
}

export function registerGenerationRoutes(
  app: FastifyInstance,
  deps: { service: GenerationService; userIdMaxLength: number },
): void {
  const onRequest = requireUserId(deps.userIdMaxLength);

  app.post<{ Body: { prompt: string } }>(
    '/v1/generations',
    { onRequest, schema: { body: createBodySchema } },
    async (request, reply) => {
      const generation = await deps.service.create(request.userId, request.body.prompt);
      return reply.status(201).send(toResponse(generation));
    },
  );

  // No querystring schema (it would fail as invalid_body); the service validates limit and cursor.
  app.get<{ Querystring: Record<string, unknown> }>('/v1/generations', { onRequest }, async (request) => {
    const page = await deps.service.list(request.userId, {
      limit: request.query.limit,
      cursor: request.query.cursor,
    });
    return { items: page.items.map(toResponse), nextCursor: page.nextCursor };
  });
}
