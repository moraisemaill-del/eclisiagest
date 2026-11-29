/**
 * Cliente da API do ADVBOX (https://app.advbox.com.br/api/v1).
 * Autenticação: cabeçalho `Authorization: Bearer <token>`.
 */
import { AppError } from '../core/errors.js';
import type { Runtime } from '../core/runtime.js';
import { callUpstream, type HttpMethod, type UpstreamResult } from '../core/upstream.js';

export type QueryValue = string | number | boolean | null | undefined;

export interface AdvboxRequest {
  method: HttpMethod;
  /** Caminho relativo à URL base, começando com "/". */
  path: string;
  query?: Record<string, QueryValue>;
  body?: Record<string, unknown>;
  signal?: AbortSignal;
}

export interface AdvboxResponse {
  data: unknown;
  status: number;
}

const PATH_PATTERN = /^\/[A-Za-z0-9_\-/.]*$/;

export function assertSafePath(path: string): void {
  if (!PATH_PATTERN.test(path) || path.includes('..') || path.includes('//')) {
    throw new AppError('validacao', `Caminho inválido: "${path}".`, {
      service: 'advbox',
      hint: 'Informe apenas o caminho relativo à API, começando com "/" (ex.: /customers ou /lawsuits/123), sem domínio nem query string.',
    });
  }
}

function looksLikeHtml(text: string): boolean {
  const start = text.trimStart().slice(0, 100).toLowerCase();
  return start.startsWith('<!doctype') || start.startsWith('<html');
}

function upstreamDetails(result: UpstreamResult): unknown {
  if (result.body.kind === 'json') return result.body.value;
  if (result.body.kind === 'text') {
    return looksLikeHtml(result.body.value) ? '(a API devolveu uma página HTML)' : result.body.value.slice(0, 1000);
  }
  return undefined;
}

function pauseSeconds(result: UpstreamResult): number {
  const informed = result.retryAfterSeconds ?? 0;
  return informed >= 1 ? Math.ceil(informed) : 60;
}

function toError(result: UpstreamResult): AppError {
  const base = { service: 'advbox' as const, status: result.status, details: upstreamDetails(result) };
  switch (result.status) {
    case 400:
    case 422:
      return new AppError('validacao', 'O ADVBOX recusou os dados enviados.', {
        ...base,
        hint: 'Corrija os campos apontados em `detalhes`. IDs (usuário, etapa, tipo de processo, origem, categoria etc.) vêm de advbox_configuracoes.',
      });
    case 401:
      return new AppError('autenticacao', 'O ADVBOX recusou o token de API.', {
        ...base,
        hint:
          'Se o erro ocorre em todas as ferramentas, o administrador deve conferir a variável ADVBOX_API_TOKEN. A API do ADVBOX também responde 401 para ROTAS QUE NÃO EXISTEM — em advbox_consulta_avancada/advbox_escrita_avancada, confira o caminho.',
      });
    case 403:
      return new AppError('permissao', 'O ADVBOX negou acesso a este recurso.', {
        ...base,
        hint: 'Não é erro transitório: não repita. A rota pode não estar disponível para este tipo de token (ex.: edição de tarefas), ou há restrição de permissões/IPs autorizados na chave de API do ADVBOX.',
      });
    case 404:
      return new AppError('nao_encontrado', 'Registro ou rota não encontrada no ADVBOX.', {
        ...base,
        hint: 'Confira o ID informado (use as ferramentas de listagem para localizar o registro).',
      });
    case 429: {
      const seconds = pauseSeconds(result);
      return new AppError('limite_requisicoes', 'Limite de requisições do ADVBOX atingido.', {
        ...base,
        retryAfterSeconds: seconds,
        hint: 'Aguarde o prazo indicado antes de novas chamadas ao ADVBOX; reduza o volume (páginas menores, filtros mais específicos).',
      });
    }
    default:
      if (result.status >= 500) {
        return new AppError('servico_indisponivel', `O ADVBOX está com instabilidade (HTTP ${result.status}).`, {
          ...base,
          hint: 'Tente novamente em alguns minutos. Em operações de escrita, confirme antes se o registro não foi criado.',
        });
      }
      return new AppError('resposta_invalida', `Resposta inesperada do ADVBOX (HTTP ${result.status}).`, base);
  }
}

export async function advboxRequest(rt: Runtime, request: AdvboxRequest): Promise<AdvboxResponse> {
  const settings = rt.config.advbox;
  if (!settings) {
    throw new AppError('configuracao', 'A integração com o ADVBOX não está configurada neste servidor.', {
      service: 'servidor',
      hint: 'O administrador deve definir ADVBOX_API_TOKEN.',
    });
  }
  assertSafePath(request.path);
  const url = new URL(`${settings.baseUrl}${request.path}`);
  for (const [key, value] of Object.entries(request.query ?? {})) {
    if (value === undefined || value === null || value === '') continue;
    url.searchParams.set(key, String(value));
  }
  const result = await callUpstream(rt, rt.gates.advbox, {
    service: 'advbox',
    method: request.method,
    url,
    headers: { Authorization: `Bearer ${settings.token}` },
    body: request.body === undefined ? undefined : { kind: 'json', value: request.body },
    idempotent: request.method === 'GET',
    retryOn429: true,
    timeoutMs: rt.config.upstreamTimeoutMs,
    signal: request.signal,
    afterResponse: (response) => {
      if (response.status === 429) {
        rt.gates.advbox.pauseUntil(rt.clock.now() + pauseSeconds(response) * 1000, 'limite de requisições do ADVBOX');
      }
    },
  });

  if (result.status < 200 || result.status >= 300) throw toError(result);

  switch (result.body.kind) {
    case 'json':
      return { data: result.body.value, status: result.status };
    case 'empty':
      return { data: { sucesso: true }, status: result.status };
    case 'text':
      if (looksLikeHtml(result.body.value)) {
        throw new AppError('resposta_invalida', 'O ADVBOX devolveu uma página HTML em vez de dados.', {
          service: 'advbox',
          status: result.status,
          hint: 'Normalmente indica URL base incorreta ou token não aceito. Confira ADVBOX_BASE_URL e ADVBOX_API_TOKEN.',
        });
      }
      return { data: { texto: result.body.value }, status: result.status };
    case 'binary':
      throw new AppError('resposta_invalida', 'O ADVBOX devolveu um conteúdo binário inesperado.', {
        service: 'advbox',
        status: result.status,
      });
  }
}
