/**
 * Cliente HTTP para as APIs de origem (ADVBOX e LegalMail).
 *
 * Garante, para toda chamada:
 *  - passagem pelo controle de ritmo do serviço;
 *  - tempo limite por tentativa;
 *  - repetição automática APENAS quando é seguro (leituras idempotentes em falha de
 *    rede ou 502/503/504; 429 só quando a política do serviço permite);
 *  - leitura do corpo com teto de tamanho;
 *  - nenhuma URL com segredo em mensagens de erro ou logs.
 */
import { AppError } from './errors.js';
import type { RateGate } from './rateGate.js';
import type { Runtime } from './runtime.js';

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'DELETE';

export type UpstreamBody =
  | { kind: 'json'; value: unknown }
  | { kind: 'form'; value: FormData };

export interface UpstreamCall {
  service: 'advbox' | 'legalmail';
  method: HttpMethod;
  url: URL;
  headers?: Record<string, string>;
  body?: UpstreamBody;
  /** Leitura sem efeito colateral: pode ser repetida em falha de rede e 502/503/504. */
  idempotent: boolean;
  /** Se um 429 com Retry-After curto pode ser aguardado e repetido automaticamente. */
  retryOn429: boolean;
  timeoutMs: number;
  signal?: AbortSignal;
  /**
   * Executado com a resposta final ANTES de a vez ser liberada no controle de ritmo.
   * É aqui que o serviço decreta pausas (429, orçamento baixo): assim nenhuma chamada
   * enfileirada consegue sair entre a resposta e a pausa.
   */
  afterResponse?: (result: UpstreamResult) => void;
}

export type ParsedBody =
  | { kind: 'json'; value: unknown }
  | { kind: 'text'; value: string }
  | { kind: 'binary'; contentType: string; bytes: Uint8Array; filename?: string }
  | { kind: 'empty' };

export interface UpstreamResult {
  status: number;
  headers: Headers;
  body: ParsedBody;
  attempts: number;
  rateLimit: { limit?: number; remaining?: number };
  retryAfterSeconds?: number;
}

const MAX_ATTEMPTS = 3;
const MAX_AUTO_RETRY_AFTER_SECONDS = 10;
/** Depois deste tempo desde a primeira tentativa não há mais repetição: a resposta ao usuário não pode demorar minutos. */
const RETRY_BUDGET_MS = 20_000;
const MAX_RESPONSE_BYTES = 12 * 1024 * 1024;
const RETRYABLE_STATUS = new Set([502, 503, 504]);
const USER_AGENT = 'mcp-advbox-legalmail/1.0';

function headerNumber(headers: Headers, name: string): number | undefined {
  const raw = headers.get(name);
  if (raw === null || raw.trim() === '') return undefined;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : undefined;
}

/** Interpreta Retry-After em segundos ou data HTTP. */
export function parseRetryAfter(headers: Headers, nowMs: number): number | undefined {
  const raw = headers.get('retry-after');
  if (raw === null) return undefined;
  const trimmed = raw.trim();
  if (/^\d+$/.test(trimmed)) return Number(trimmed);
  const date = Date.parse(trimmed);
  if (Number.isNaN(date)) return undefined;
  return Math.max(0, Math.ceil((date - nowMs) / 1000));
}

/**
 * Descarta o corpo de uma resposta que não será lida, sem esperar pelo cancelamento
 * (o cancelamento de um stream pode nunca resolver; não pode travar a requisição).
 */
export function discardBody(response: Response): void {
  void response.body?.cancel().catch(() => undefined);
}

async function readLimited(response: Response, maxBytes: number): Promise<Uint8Array> {
  const declared = headerNumber(response.headers, 'content-length');
  if (declared !== undefined && declared > maxBytes) {
    discardBody(response);
    throw new AppError('resposta_invalida', 'A resposta da API é grande demais para ser processada.', {
      hint: 'Refine os filtros ou reduza o tamanho da página (limit).',
    });
  }
  if (!response.body) return new Uint8Array(0);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      void reader.cancel().catch(() => undefined);
      throw new AppError('resposta_invalida', 'A resposta da API é grande demais para ser processada.', {
        hint: 'Refine os filtros ou reduza o tamanho da página (limit).',
      });
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function filenameFromDisposition(headers: Headers): string | undefined {
  const disposition = headers.get('content-disposition');
  if (!disposition) return undefined;
  const match = /filename\*?=(?:UTF-8'')?"?([^";]+)"?/i.exec(disposition);
  if (!match || !match[1]) return undefined;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return match[1];
  }
}

function isTextual(contentType: string): boolean {
  return (
    contentType === '' ||
    contentType.startsWith('text/') ||
    contentType.includes('json') ||
    contentType.includes('xml') ||
    contentType.includes('x-www-form-urlencoded')
  );
}

export function parseBody(headers: Headers, bytes: Uint8Array): ParsedBody {
  if (bytes.byteLength === 0) return { kind: 'empty' };
  const contentType = (headers.get('content-type') ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
  if (!isTextual(contentType)) {
    return { kind: 'binary', contentType, bytes, filename: filenameFromDisposition(headers) };
  }
  const text = new TextDecoder('utf-8').decode(bytes);
  const trimmed = text.trim();
  if (trimmed === '') return { kind: 'empty' };
  // Algumas respostas JSON chegam como text/plain; tenta JSON sempre que o conteúdo parecer JSON.
  const first = trimmed[0];
  if (contentType.includes('json') || first === '{' || first === '[' || /^(-?\d|"|true$|false$|null$)/.test(trimmed)) {
    try {
      return { kind: 'json', value: JSON.parse(trimmed) };
    } catch {
      // segue como texto
    }
  }
  return { kind: 'text', value: text };
}

function describeTarget(call: UpstreamCall): string {
  // Sem query string: a api_key do LegalMail viaja nela.
  return `${call.method} ${call.url.pathname}`;
}

function isAbort(error: unknown): boolean {
  return error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError');
}

function backoffMs(attempt: number): number {
  // 500ms, 1500ms (+ até 250ms de variação) — curto, porque há no máximo 3 tentativas.
  return 500 * (attempt === 1 ? 1 : 3) + Math.floor(Math.random() * 250);
}

export async function callUpstream(rt: Runtime, gate: RateGate, call: UpstreamCall): Promise<UpstreamResult> {
  const headers: Record<string, string> = {
    Accept: 'application/json',
    'User-Agent': USER_AGENT,
    ...call.headers,
  };
  let payload: string | FormData | undefined;
  if (call.body?.kind === 'json') {
    payload = JSON.stringify(call.body.value);
    headers['Content-Type'] = 'application/json';
  } else if (call.body?.kind === 'form') {
    payload = call.body.value; // o runtime define o Content-Type com o boundary
  }

  let attempt = 0;
  const firstAttemptAt = rt.clock.now();
  const canRetry = (): boolean => attempt < MAX_ATTEMPTS && rt.clock.now() - firstAttemptAt < RETRY_BUDGET_MS;

  type Outcome = { done: true; result: UpstreamResult } | { done: false; waitMs: number };

  const attemptOnce = async (): Promise<Outcome> => {
    const timeout = AbortSignal.timeout(call.timeoutMs);
    const signal = call.signal ? AbortSignal.any([timeout, call.signal]) : timeout;
    const startedAt = rt.clock.now();
    let response: Response;
    try {
      response = await rt.fetch(call.url, { method: call.method, headers, body: payload, signal, redirect: 'manual' });
    } catch (error) {
      if (call.signal?.aborted) {
        throw new AppError('cancelado', 'Requisição cancelada pelo cliente.', {
          service: call.service,
          outcomeUnknown: !call.idempotent,
        });
      }
      const timedOut = isAbort(error);
      rt.log.warn('upstream_falha_rede', {
        servico: call.service,
        alvo: describeTarget(call),
        tentativa: attempt,
        tempo_esgotado: timedOut,
      });
      if (call.idempotent && canRetry()) return { done: false, waitMs: backoffMs(attempt) };
      throw new AppError(
        timedOut ? 'tempo_esgotado' : 'rede',
        timedOut
          ? `A API não respondeu em ${Math.round(call.timeoutMs / 1000)}s (${describeTarget(call)}).`
          : `Falha de rede ao chamar a API (${describeTarget(call)}).`,
        {
          service: call.service,
          outcomeUnknown: !call.idempotent,
          hint: call.idempotent
            ? 'Tente novamente em instantes.'
            : 'NÃO repita esta operação às cegas: ela pode ter sido processada. Consulte o estado atual com uma leitura antes de decidir.',
          cause: error,
        },
      );
    }

    const rateLimit = {
      limit: headerNumber(response.headers, 'x-ratelimit-limit'),
      remaining: headerNumber(response.headers, 'x-ratelimit-remaining'),
    };
    const retryAfterSeconds = parseRetryAfter(response.headers, rt.clock.now());

    if (response.status >= 300 && response.status < 400) {
      discardBody(response);
      throw new AppError('resposta_invalida', `A API respondeu com redirecionamento (HTTP ${response.status}).`, {
        service: call.service,
        status: response.status,
        hint: 'Verifique a URL base configurada para este serviço.',
      });
    }

    if (RETRYABLE_STATUS.has(response.status) && call.idempotent && canRetry()) {
      discardBody(response);
      rt.log.warn('upstream_indisponivel', {
        servico: call.service,
        alvo: describeTarget(call),
        status: response.status,
        tentativa: attempt,
      });
      return { done: false, waitMs: backoffMs(attempt) };
    }

    if (
      response.status === 429 &&
      call.retryOn429 &&
      canRetry() &&
      retryAfterSeconds !== undefined &&
      retryAfterSeconds <= MAX_AUTO_RETRY_AFTER_SECONDS
    ) {
      discardBody(response);
      rt.log.warn('upstream_429_aguardando', {
        servico: call.service,
        alvo: describeTarget(call),
        aguardar_s: retryAfterSeconds,
        tentativa: attempt,
      });
      // Enquanto esta chamada aguarda, nenhuma outra sai para o mesmo serviço.
      gate.pauseUntil(rt.clock.now() + retryAfterSeconds * 1000, 'limite de requisições (aguardando o prazo da API)');
      return { done: false, waitMs: retryAfterSeconds * 1000 + 250 };
    }

    let bytes: Uint8Array;
    try {
      bytes = await readLimited(response, MAX_RESPONSE_BYTES);
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw new AppError('rede', `Falha ao ler a resposta da API (${describeTarget(call)}).`, {
        service: call.service,
        status: response.status,
        outcomeUnknown: !call.idempotent && response.status < 400,
        cause: error,
      });
    }

    rt.log.info('upstream', {
      servico: call.service,
      alvo: describeTarget(call),
      status: response.status,
      tentativas: attempt,
      ms: rt.clock.now() - startedAt,
      bytes: bytes.byteLength,
      restante: rateLimit.remaining,
    });

    const result: UpstreamResult = {
      status: response.status,
      headers: response.headers,
      body: parseBody(response.headers, bytes),
      attempts: attempt,
      rateLimit,
      retryAfterSeconds,
    };
    call.afterResponse?.(result);
    return { done: true, result };
  };

  for (;;) {
    attempt += 1;
    if (call.signal?.aborted) {
      throw new AppError('cancelado', 'Requisição cancelada pelo cliente.', { service: call.service });
    }
    const release = await gate.acquire(call.signal);
    let outcome: Outcome;
    try {
      outcome = await attemptOnce();
    } finally {
      release();
    }
    if (outcome.done) return outcome.result;
    await rt.clock.sleep(outcome.waitMs, call.signal);
  }
}
