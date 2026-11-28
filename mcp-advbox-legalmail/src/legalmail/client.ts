/**
 * Cliente da API pública do LegalMail (https://api.legalmail.com.br).
 * Autenticação: parâmetro `api_key` na query string, injetado aqui e nunca exposto.
 *
 * Regras de segurança operacional seguidas (guia oficial para agentes):
 *  - no máximo ~1 requisição por segundo (controle de ritmo do runtime);
 *  - um 429 NUNCA é repetido automaticamente: três 429 em 10 minutos bloqueiam o
 *    workspace inteiro; o servidor entra em pausa pelo prazo informado;
 *  - orçamento baixo (X-RateLimit-Remaining) aciona pausa preventiva de 60s;
 *  - escritas nunca são repetidas automaticamente.
 */
import { toArrayBuffer } from '../core/config.js';
import { AppError } from '../core/errors.js';
import type { PreparedFile } from '../core/files.js';
import type { Runtime } from '../core/runtime.js';
import { callUpstream, type ParsedBody, type UpstreamBody, type UpstreamResult } from '../core/upstream.js';
import { operationId, type BodyPlan, type OperationIndex } from './catalog.js';
import { policyFor } from './policy.js';

export interface LegalmailRequest {
  op: OperationIndex;
  query: Record<string, string>;
  body: BodyPlan;
  files?: PreparedFile[];
  signal?: AbortSignal;
}

export interface LegalmailResponse {
  status: number;
  body: ParsedBody;
  rateLimit: { limit?: number; remaining?: number };
  /** true quando o corpo sinaliza erro apesar do HTTP 2xx (comportamento documentado de algumas rotas). */
  bodySignalsError: boolean;
}

const UPLOAD_TIMEOUT_MS = 120_000;
const DEFAULT_429_PAUSE_SECONDS = 65;
const LOW_BUDGET_PAUSE_MS = 60_000;

function detailsOf(result: UpstreamResult): unknown {
  if (result.body.kind === 'json') return result.body.value;
  if (result.body.kind === 'text') return result.body.value.slice(0, 1500);
  return undefined;
}

function errorText(details: unknown): string {
  if (details !== null && typeof details === 'object') {
    const value = (details as Record<string, unknown>)['error'];
    if (typeof value === 'string') return value;
  }
  return '';
}

function numberField(details: unknown, name: string): number | undefined {
  if (details !== null && typeof details === 'object') {
    const value = (details as Record<string, unknown>)[name];
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value;
  }
  return undefined;
}

/**
 * Por quanto tempo parar depois de um 429. Vale o MAIOR prazo que a API informar
 * (corpo ou cabeçalho). Sem prazo utilizável, usa um padrão seguro — nunca zero:
 * retomar cedo demais gera novas respostas 429, e três em 10 minutos bloqueiam o workspace.
 */
export function pauseSecondsFor429(result: UpstreamResult): number {
  const details = detailsOf(result);
  const informed = Math.max(numberField(details, 'retry_after_seconds') ?? 0, result.retryAfterSeconds ?? 0);
  if (informed >= 1) return Math.ceil(informed);
  // Limite próprio de /complaintsandpleadings/status: 5 segundos por petição, sem prazo no corpo.
  return /too many requests/i.test(errorText(details)) ? 5 : DEFAULT_429_PAUSE_SECONDS;
}

/** Decreta as pausas do serviço. Roda antes de a vez ser liberada no controle de ritmo. */
function applyPauses(rt: Runtime, op: OperationIndex, result: UpstreamResult): void {
  if (result.status === 429) {
    const seconds = pauseSecondsFor429(result);
    rt.gates.legalmail.pauseUntil(rt.clock.now() + seconds * 1000, 'limite de requisições do LegalMail (HTTP 429)');
    rt.log.error('legalmail_429', { operacao: operationId(op), aguardar_s: seconds });
    return;
  }
  // Pausa preventiva quando o orçamento do workspace está perto do fim.
  const { limit, remaining } = result.rateLimit;
  if (remaining === undefined) return;
  const threshold = limit !== undefined ? Math.min(30, Math.floor(limit / 4)) : 30;
  if (remaining < threshold) {
    rt.gates.legalmail.pauseUntil(rt.clock.now() + LOW_BUDGET_PAUSE_MS, 'orçamento de requisições do workspace LegalMail quase esgotado');
    rt.log.warn('legalmail_orcamento_baixo', { restante: remaining, limite: limit });
  }
}

function toError(op: OperationIndex, result: UpstreamResult): AppError {
  const details = detailsOf(result);
  const message = errorText(details);
  const base = { service: 'legalmail' as const, status: result.status, details };
  const id = operationId(op);

  if (result.status === 429) {
    const seconds = pauseSecondsFor429(result);
    return new AppError('limite_requisicoes', 'O LegalMail recusou a requisição por limite de uso (HTTP 429).', {
      ...base,
      retryAfterSeconds: seconds,
      hint:
        'PARE o fluxo agora e avise o usuário. Não repita, não paralelize e não troque de endpoint: três respostas 429 em 10 minutos bloqueiam o workspace inteiro (de 10 minutos a 7 dias). ' +
        'Siga `ai_agent_instructions` em `detalhes`, se presente. Este servidor já está em pausa pelo prazo indicado; ao retomar, faça uma requisição por vez.',
    });
  }

  switch (result.status) {
    case 400:
    case 422:
      return new AppError('validacao', 'O LegalMail recusou os dados enviados.', {
        ...base,
        hint: 'Corrija o que `detalhes` aponta (campo/regra). Não tente variações às cegas; consulte legalmail_descrever_endpoint.',
      });
    case 401:
      return new AppError('autenticacao', 'O LegalMail não reconheceu a chave de API.', {
        ...base,
        hint: 'O administrador do servidor deve conferir a variável LEGALMAIL_API_KEY (Painel da API do LegalMail).',
      });
    case 402:
      return new AppError('saldo_insuficiente', 'Saldo de créditos da API do LegalMail insuficiente; a requisição não foi executada.', {
        ...base,
        hint: 'Avise o usuário: é preciso recarregar créditos no Painel da API do LegalMail. Use legalmail_saldo para ver o saldo.',
      });
    case 403:
      return new AppError('permissao', 'O LegalMail negou acesso a este recurso.', {
        ...base,
        hint: 'Não é erro transitório: não repita. As rotas de tarefas (tasks) exigem o módulo Gestor de Tarefas ativo no workspace.',
      });
    case 404:
      if (/api key/i.test(message)) {
        return new AppError('autenticacao', 'O LegalMail não reconheceu a chave de API.', {
          ...base,
          hint: 'O administrador do servidor deve conferir a variável LEGALMAIL_API_KEY (Painel da API do LegalMail).',
        });
      }
      return new AppError('nao_encontrado', 'Recurso não encontrado no LegalMail.', {
        ...base,
        hint: 'Confira os IDs informados (idprocessos, idpeticoes etc.) com uma consulta de listagem.',
      });
    case 405:
      return new AppError('validacao', 'Método HTTP não permitido para este endpoint.', base);
    case 409:
      return new AppError('conflito', 'O LegalMail recusou a operação pelo estado atual do recurso (HTTP 409).', {
        ...base,
        hint: 'Não é erro transitório: leia `detalhes`, consulte o estado atual e informe o usuário em vez de repetir.',
      });
    default:
      if (result.status >= 500) {
        return new AppError('servico_indisponivel', `O LegalMail está com instabilidade (HTTP ${result.status}).`, {
          ...base,
          outcomeUnknown: op.m !== 'GET' && policyFor(id).classe !== 'leitura',
          hint:
            'Em leituras, tente novamente mais tarde. Em escritas, NÃO repita: consulte primeiro o estado atual (ex.: filings, status da petição). Se persistir, oriente o usuário a abrir o chat de suporte do LegalMail informando endpoint, código HTTP e IDs envolvidos.',
        });
      }
      return new AppError('resposta_invalida', `Resposta inesperada do LegalMail (HTTP ${result.status}).`, base);
  }
}

function buildBody(body: BodyPlan, files: PreparedFile[]): UpstreamBody | undefined {
  if (body.kind === 'none') return undefined;
  if (body.kind === 'json') return { kind: 'json', value: body.value };
  const form = new FormData();
  for (const [name, value] of Object.entries(body.fields)) form.append(name, value);
  const perField = new Map<string, number>();
  for (const file of files) perField.set(file.field, (perField.get(file.field) ?? 0) + 1);
  for (const file of files) {
    // Um arquivo vai no campo simples; vários do mesmo campo vão como array (campo[]).
    const fieldName = (perField.get(file.field) ?? 0) > 1 ? `${file.field}[]` : file.field;
    form.append(fieldName, new Blob([toArrayBuffer(file.bytes)], { type: file.contentType }), file.filename);
  }
  return { kind: 'form', value: form };
}

export async function legalmailRequest(rt: Runtime, request: LegalmailRequest): Promise<LegalmailResponse> {
  const settings = rt.config.legalmail;
  if (!settings) {
    throw new AppError('configuracao', 'A integração com o LegalMail não está configurada neste servidor.', {
      service: 'servidor',
      hint: 'O administrador deve definir LEGALMAIL_API_KEY.',
    });
  }
  const { op } = request;
  const id = operationId(op);
  const policy = policyFor(id);
  if (policy.classe === 'bloqueada' || op.hauth) {
    throw new AppError('bloqueado', `Operação não disponível por este servidor: ${id}.`, {
      service: 'servidor',
      hint: policy.motivo_bloqueio ?? 'Realize esta operação diretamente na plataforma LegalMail.',
    });
  }

  const url = new URL(`${settings.baseUrl}${op.p}`);
  for (const [name, value] of Object.entries(request.query)) url.searchParams.set(name, value);
  url.searchParams.set('api_key', settings.apiKey);

  const files = request.files ?? [];
  const isRead = policy.classe === 'leitura';
  const result = await callUpstream(rt, rt.gates.legalmail, {
    service: 'legalmail',
    method: op.m,
    url,
    headers: op.bin ? { Accept: '*/*' } : undefined,
    body: buildBody(request.body, files),
    // Só leituras são repetidas em falha de rede; nenhuma escrita é repetida automaticamente.
    idempotent: isRead,
    retryOn429: false,
    timeoutMs: files.length > 0 ? UPLOAD_TIMEOUT_MS : rt.config.upstreamTimeoutMs,
    signal: request.signal,
    afterResponse: (response) => applyPauses(rt, op, response),
  });

  if (result.status < 200 || result.status >= 300) throw toError(op, result);

  let bodySignalsError = false;
  if (result.body.kind === 'json' && result.body.value !== null && typeof result.body.value === 'object') {
    const status = (result.body.value as Record<string, unknown>)['status'];
    bodySignalsError = typeof status === 'string' && status.toLowerCase() === 'error';
  }
  return { status: result.status, body: result.body, rateLimit: result.rateLimit, bodySignalsError };
}
