/**
 * Estado compartilhado de uma instância do servidor (processo Node ou isolate do Worker):
 * configuração, relógio, fetch, controles de ritmo e cache em memória.
 * Tudo aqui é injetável para que os testes rodem sem rede e sem esperar tempo real.
 */
import type { AppConfig } from './config.js';
import { createLogger, leveledSink, stderrSink, type Logger } from './logger.js';
import { RateGate, systemClock, type Clock } from './rateGate.js';

export const SERVER_NAME = 'mcp-advbox-legalmail';
export const SERVER_VERSION = '1.0.0';

export interface CacheEntry {
  expiresAt: number;
  value: unknown;
}

export interface Runtime {
  config: AppConfig;
  log: Logger;
  clock: Clock;
  fetch: typeof fetch;
  gates: { advbox: RateGate; legalmail: RateGate };
  cache: Map<string, CacheEntry>;
  /** Tokens de confirmação já usados nesta instância (token → vencimento em ms): uso único. */
  usedConfirmations: Map<string, number>;
  /** Resolve um hostname para IPs (disponível só no Node; usado na proteção contra SSRF). */
  resolveHost?: (hostname: string) => Promise<string[]>;
}

export interface RuntimeOverrides {
  log?: Logger;
  clock?: Clock;
  fetch?: typeof fetch;
  resolveHost?: (hostname: string) => Promise<string[]>;
}

export function createRuntime(config: AppConfig, overrides: RuntimeOverrides = {}): Runtime {
  const clock = overrides.clock ?? systemClock;
  return {
    config,
    log: overrides.log ?? createLogger(config.logLevel, config.mode === 'stdio' ? stderrSink : leveledSink),
    clock,
    fetch: overrides.fetch ?? ((input, init) => fetch(input, init)),
    gates: {
      // ADVBOX: o cabeçalho x-ratelimit-limit da API indica 30 requisições por minuto.
      advbox: new RateGate(
        {
          service: 'advbox',
          maxPerWindow: config.advboxRatePerMinute,
          windowMs: 60_000,
          minIntervalMs: 250,
          maxWaitMs: 8_000,
        },
        clock,
      ),
      // LegalMail: teto de 120/min por workspace, mas a orientação oficial para agentes
      // é no máximo 1 requisição por segundo; 3 respostas 429 em 10 min bloqueiam o workspace.
      legalmail: new RateGate(
        {
          service: 'legalmail',
          maxPerWindow: config.legalmailRatePerMinute,
          windowMs: 60_000,
          minIntervalMs: 1_000,
          maxWaitMs: 8_000,
          serialize: true,
          maxQueued: 4,
        },
        clock,
      ),
    },
    cache: new Map(),
    usedConfirmations: new Map(),
    resolveHost: overrides.resolveHost,
  };
}
