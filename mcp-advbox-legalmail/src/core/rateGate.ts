/**
 * Controle de ritmo por serviço (por instância do servidor).
 *
 * Combina três proteções:
 *  1. janela deslizante: no máximo `maxPerWindow` requisições a cada `windowMs`;
 *  2. espaçamento mínimo entre requisições (`minIntervalMs`);
 *  3. pausa forçada (cooldown) depois de um 429 ou de orçamento quase esgotado.
 *
 * Quando a espera necessária é curta, `acquire` aguarda; quando passa de
 * `maxWaitMs`, falha imediatamente com um erro que informa quantos segundos esperar —
 * nunca fica preso indefinidamente e nunca dispara rajadas.
 */
import { AppError } from './errors.js';

export interface Clock {
  now(): number;
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
}

export const systemClock: Clock = {
  now: () => Date.now(),
  sleep: (ms, signal) =>
    new Promise<void>((resolve, reject) => {
      if (signal?.aborted) {
        reject(new AppError('cancelado', 'Requisição cancelada pelo cliente.', { service: 'servidor' }));
        return;
      }
      const onAbort = (): void => {
        clearTimeout(timer);
        reject(new AppError('cancelado', 'Requisição cancelada pelo cliente.', { service: 'servidor' }));
      };
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      signal?.addEventListener('abort', onAbort, { once: true });
    }),
};

export interface RateGateOptions {
  service: 'advbox' | 'legalmail';
  maxPerWindow: number;
  windowMs: number;
  minIntervalMs: number;
  maxWaitMs: number;
}

export interface RateGateState {
  em_pausa: boolean;
  pausa_restante_segundos: number;
  motivo_pausa: string | null;
  requisicoes_na_janela: number;
  limite_por_janela: number;
  janela_segundos: number;
}

export class RateGate {
  private readonly grants: number[] = [];
  private cooldownUntil = 0;
  private cooldownReason: string | null = null;

  constructor(
    private readonly options: RateGateOptions,
    private readonly clock: Clock,
  ) {}

  /** Reserva uma vaga e aguarda a hora dela. Lança AppError se a espera for longa demais. */
  async acquire(signal?: AbortSignal): Promise<void> {
    const now = this.clock.now();
    if (this.cooldownUntil > now) {
      throw this.limitError(this.cooldownUntil - now, this.cooldownReason ?? 'limite de requisições');
    }
    const { maxPerWindow, windowMs, minIntervalMs, maxWaitMs } = this.options;
    const last = this.grants[this.grants.length - 1];
    let slot = last === undefined ? now : Math.max(now, last + minIntervalMs);
    this.prune(slot);
    if (this.grants.length >= maxPerWindow) {
      const blocking = this.grants[this.grants.length - maxPerWindow];
      if (blocking !== undefined) slot = Math.max(slot, blocking + windowMs);
    }
    const wait = slot - now;
    if (wait > maxWaitMs) {
      throw this.limitError(wait, 'ritmo seguro de requisições deste servidor');
    }
    this.grants.push(slot);
    if (wait > 0) {
      try {
        await this.clock.sleep(wait, signal);
      } catch (error) {
        // A vaga reservada não foi usada: devolve para não penalizar as próximas chamadas.
        const index = this.grants.lastIndexOf(slot);
        if (index !== -1) this.grants.splice(index, 1);
        throw error;
      }
    }
  }

  /** Bloqueia novas requisições até `untilMs` (ex.: depois de um 429 da API de origem). */
  pauseUntil(untilMs: number, reason: string): void {
    if (untilMs > this.cooldownUntil) {
      this.cooldownUntil = untilMs;
      this.cooldownReason = reason;
    }
  }

  state(): RateGateState {
    const now = this.clock.now();
    this.prune(now);
    const paused = this.cooldownUntil > now;
    return {
      em_pausa: paused,
      pausa_restante_segundos: paused ? Math.ceil((this.cooldownUntil - now) / 1000) : 0,
      motivo_pausa: paused ? this.cooldownReason : null,
      requisicoes_na_janela: this.grants.filter((grant) => grant <= now).length,
      limite_por_janela: this.options.maxPerWindow,
      janela_segundos: Math.round(this.options.windowMs / 1000),
    };
  }

  private prune(reference: number): void {
    const cutoff = reference - this.options.windowMs;
    while (this.grants.length > 0 && (this.grants[0] as number) <= cutoff) this.grants.shift();
  }

  private limitError(waitMs: number, reason: string): AppError {
    const seconds = Math.max(1, Math.ceil(waitMs / 1000));
    return new AppError(
      'limite_requisicoes',
      `Requisição não enviada: aguarde ${seconds}s (${reason}).`,
      {
        service: this.options.service,
        retryAfterSeconds: seconds,
        hint:
          'Pare o lote atual. Não tente contornar com chamadas paralelas nem repetidas; retome depois do prazo, uma requisição por vez.',
      },
    );
  }
}
