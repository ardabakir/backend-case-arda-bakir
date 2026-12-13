import Fastify, { type FastifyBaseLogger, type FastifyInstance } from 'fastify';
import type { Config } from './config.js';
import { errorHandler, notFoundHandler } from './http/errors.js';
import { registerGenerationRoutes } from './http/generations.js';
import type { AiProvider } from './provider/types.js';
import { withTimeout } from './provider/with-timeout.js';
import { GenerationService } from './service/generation-service.js';
import type { GenerationRepository, ResultCache } from './service/ports.js';

export const REQUEST_TIMEOUT_MS = 30_000;

export interface AppDeps {
  config: Config;
  /** Tests leave it out to get no logging. */
  logger?: FastifyBaseLogger;
  repo: GenerationRepository;
  cache: ResultCache;
  /** The raw provider; buildApp adds the PROVIDER_TIMEOUT_MS deadline. */
  provider: AiProvider;
}

/** Opens no connections and reads no env, so tests can build as many apps as they like. */
export function buildApp(deps: AppDeps): FastifyInstance {
  const { config } = deps;
  const app = Fastify({
    ...(deps.logger ? { loggerInstance: deps.logger } : { logger: false }),
    bodyLimit: config.bodyLimitBytes,
    // Max time to receive headers + body, so a stalled client is cut off (default: no limit).
    requestTimeout: REQUEST_TIMEOUT_MS,
    // Fastify's defaults, set explicitly because we rely on them: reject "__proto__" bodies.
    onProtoPoisoning: 'error',
    onConstructorPoisoning: 'error',
    // Pre-routing errors (e.g. a malformed URL) also get the { "error": code } shape.
    frameworkErrors: errorHandler,
    ajv: {
      customOptions: {
        // {"prompt": 123} must be a 400, not coerced to "123".
        coerceTypes: false,
        removeAdditional: false,
      },
    },
  });

  // Node's headersTimeout stays at 60 s unless set too, which delays closing a stalled request.
  app.server.headersTimeout = REQUEST_TIMEOUT_MS;

  app.setErrorHandler(errorHandler);
  app.setNotFoundHandler(notFoundHandler);
  // Fastify needs request fields declared up front; the auth hook fills it in.
  app.decorateRequest('userId', '');

  const service = new GenerationService({
    repo: deps.repo,
    cache: deps.cache,
    provider: withTimeout(deps.provider, config.providerTimeoutMs),
    promptMaxChars: config.promptMaxChars,
    historyDefaultLimit: config.historyDefaultLimit,
    historyMaxLimit: config.historyMaxLimit,
    log: app.log,
  });
  registerGenerationRoutes(app, { service, userIdMaxLength: config.userIdMaxLength });

  // Liveness only, no dependency checks. Warn level keeps healthcheck hits out of the logs.
  app.get('/health', { logLevel: 'warn' }, async () => ({ status: 'ok' }));

  return app;
}
