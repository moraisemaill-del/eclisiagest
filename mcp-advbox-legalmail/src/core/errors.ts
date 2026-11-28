/**
 * Modelo único de erro do servidor. Toda falha — validação, rede, API de origem —
 * é convertida em AppError, e todo AppError vira uma resposta de ferramenta
 * estruturada e em português, com orientação do que fazer a seguir.
 */

export type ErrorKind =
  | 'validacao'
  | 'configuracao'
  | 'autenticacao'
  | 'permissao'
  | 'nao_encontrado'
  | 'conflito'
  | 'saldo_insuficiente'
  | 'limite_requisicoes'
  | 'servico_indisponivel'
  | 'rede'
  | 'tempo_esgotado'
  | 'resposta_invalida'
  | 'bloqueado'
  | 'cancelado'
  | 'interno';

export interface AppErrorOptions {
  /** Status HTTP devolvido pela API de origem, quando houver. */
  status?: number;
  /** Corpo de erro devolvido pela API de origem (já sem segredos). */
  details?: unknown;
  /** O que o agente/usuário deve fazer a seguir. */
  hint?: string;
  retryAfterSeconds?: number;
  /** true quando não dá para saber se uma operação de escrita foi aplicada. */
  outcomeUnknown?: boolean;
  service?: 'advbox' | 'legalmail' | 'servidor';
  cause?: unknown;
}

export class AppError extends Error {
  readonly kind: ErrorKind;
  readonly status?: number;
  readonly details?: unknown;
  readonly hint?: string;
  readonly retryAfterSeconds?: number;
  readonly outcomeUnknown: boolean;
  readonly service?: 'advbox' | 'legalmail' | 'servidor';

  constructor(kind: ErrorKind, message: string, options: AppErrorOptions = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'AppError';
    this.kind = kind;
    this.status = options.status;
    this.details = options.details;
    this.hint = options.hint;
    this.retryAfterSeconds = options.retryAfterSeconds;
    this.outcomeUnknown = options.outcomeUnknown === true;
    this.service = options.service;
  }
}

export class ConfigError extends Error {
  readonly problems: readonly string[];

  constructor(problems: readonly string[]) {
    super(`Configuração inválida: ${problems.join(' | ')}`);
    this.name = 'ConfigError';
    this.problems = problems;
  }
}

export interface ErrorPayload {
  erro: {
    tipo: ErrorKind;
    mensagem: string;
    servico?: string;
    status_http?: number;
    detalhes?: unknown;
    orientacao?: string;
    tentar_novamente_em_segundos?: number;
    resultado_incerto?: true;
  };
}

/** Converte qualquer valor lançado em AppError, sem nunca deixar escapar um erro cru. */
export function toAppError(error: unknown): AppError {
  if (error instanceof AppError) return error;
  if (error instanceof ConfigError) {
    return new AppError('configuracao', error.message, {
      service: 'servidor',
      hint: 'Corrija as variáveis de ambiente do servidor e reinicie/reimplante.',
    });
  }
  const message = error instanceof Error ? error.message : String(error);
  return new AppError('interno', 'Erro interno inesperado no servidor MCP.', {
    service: 'servidor',
    details: { causa: message.slice(0, 300) },
    hint: 'Tente novamente. Se persistir, consulte os logs do servidor.',
    cause: error,
  });
}

export function errorPayload(error: AppError): ErrorPayload {
  const erro: ErrorPayload['erro'] = { tipo: error.kind, mensagem: error.message };
  if (error.service) erro.servico = error.service;
  if (error.status !== undefined) erro.status_http = error.status;
  if (error.details !== undefined) erro.detalhes = error.details;
  if (error.hint) erro.orientacao = error.hint;
  if (error.retryAfterSeconds !== undefined) {
    erro.tentar_novamente_em_segundos = error.retryAfterSeconds;
  }
  if (error.outcomeUnknown) erro.resultado_incerto = true;
  return { erro };
}
