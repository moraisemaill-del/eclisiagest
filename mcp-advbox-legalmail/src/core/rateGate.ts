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
  /**
   * true = uma requisição por vez: a próxima só sai depois que a anterior terminou
   * (e depois de reconferir a pausa). Impede que chamadas enfileiradas continuem
   * saindo enquanto uma resposta 429 ainda está a caminho.
   */
  serialize?: boolean;
  /** Com `serialize`, quantas chamadas podem aguardar a vez antes de recusar novas. */
  maxQueued?: number;
}

export interface RateGateState {
  em_pausa: boolean;
  pausa_restante_segundos: number;
  motivo_pausa: string | null;
  requisicoes_na_janela: number;
  limite_por_janela: number;
  janela_segundos: number;
}

/** Devolve a vez. Deve ser chamada sempre (em `finally`) por quem recebeu a liberação. */
export type Release = () => void;

const noRelease: Release = () => undefined;

export class RateGate {
  private readonly grants: number[] = [];
  private cooldownUntil = 0;
  private cooldownReason: string | null = null;
  private tail: Promise<void> = Promise.resolve();
  private pending = 0;

  constructor(
    private readonly options: RateGateOptions,
    private readonly clock: Clock,
  ) {}

  /**
   * Aguarda a vez de enviar uma requisição e devolve a função que libera a vez.
   * Lança AppError (sem enviar nada) se o serviço está em pausa ou se a espera seria longa.
   */
  async acquire(signal?: AbortSignal): Promise<Release> {
    this.assertNotPaused();
    if (!this.options.serialize) {
      await this.waitForSlot(signal);
      return noRelease;
    }

    // `pending` conta quem está com a vez (em voo) mais quem aguarda: 1 + maxQueued no máximo.
    if (this.pending >= 1 + (this.options.maxQueued ?? 4)) {
      throw this.limitError(5_000, 'muitas chamadas simultâneas a este serviço; envie uma por vez');
    }
    let released = false;
    let open!: () => void;
    const mine = new Promise<void>((resolve) => {
      open = resolve;
    });
    const release: Release = () => {
      if (released) return;
      released = true;
      this.pending -= 1;
      open();
    };
    const previous = this.tail;
    this.tail = previous.then(() => mine);
    this.pending += 1;
    try {
      await previous;
      // A chamada anterior pode ter terminado em 429: reconfere antes de sair.
      this.assertNotPaused();
      await this.waitForSlot(signal);
    } catch (error) {
      release();
      throw error;
    }
    return release;
  }

  private assertNotPaused(): void {
    const now = this.clock.now();
    if (this.cooldownUntil > now) {
      throw this.limitError(this.cooldownUntil - now, this.cooldownReason ?? 'limite de requisições');
    }
  }

  /** Reserva uma vaga na janela e aguarda a hora dela. */
  private async waitForSlot(signal?: AbortSignal): Promise<void> {
    const now = this.clock.now();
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
    if (wait <= 0) return;
    const giveBack = (): void => {
      // A vaga reservada não foi usada: devolve para não penalizar as próximas chamadas.
      const index = this.grants.lastIndexOf(slot);
      if (index !== -1) this.grants.splice(index, 1);
    };
    try {
      await this.clock.sleep(wait, signal);
    } catch (error) {
      giveBack();
      throw error;
    }
    // Uma pausa pode ter sido decretada enquanto esta chamada esperava a vez.
    if (this.cooldownUntil > this.clock.now()) {
      giveBack();
      this.assertNotPaused();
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
