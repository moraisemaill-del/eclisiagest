/**
 * Endpoint HTTP do servidor MCP (transporte Streamable HTTP, sem estado).
 *
 * Usa apenas APIs padrão da Web (Request/Response), então o mesmo código atende
 * Cloudflare Workers e Node. Cada requisição cria um servidor MCP novo, descartado
 * ao final: não há sessão em memória para perder entre instâncias.
 *
 * Rotas:
 *   POST /mcp            → protocolo MCP (chave em Authorization: Bearer)
 *   POST /mcp/<chave>    → protocolo MCP (chave na URL, para conectores do Claude)
 *   GET  /health         → verificação de saúde (sem segredos)
 *   GET  /               → identificação do serviço
 */
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { authenticate, extractPresentedKey } from './core/auth.js';
import { loadConfig, type EnvSource } from './core/config.js';
import { ConfigError } from './core/errors.js';
import { createRuntime, SERVER_NAME, SERVER_VERSION, type Runtime, type RuntimeOverrides } from './core/runtime.js';
import { createMcpServer } from './server.js';

const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type, Accept, Mcp-Protocol-Version, Mcp-Session-Id, Last-Event-ID',
  'Access-Control-Max-Age': '86400',
};

const SECURITY_HEADERS: Record<string, string> = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
};

function json(status: number, body: unknown, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...SECURITY_HEADERS, ...CORS_HEADERS, ...extraHeaders },
  });
}

function rpcError(status: number, code: number, message: string, extraHeaders: Record<string, string> = {}): Response {
  return json(status, { jsonrpc: '2.0', error: { code, message }, id: null }, extraHeaders);
}

function withHeaders(response: Response): Response {
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries({ ...SECURITY_HEADERS, ...CORS_HEADERS })) headers.set(name, value);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

type BodyResult = { ok: true; value: unknown } | { ok: false; status: number; code: number; message: string };

/** Lê o corpo JSON com teto de tamanho, sem confiar no Content-Length. */
async function readJsonBody(request: Request, maxBytes: number): Promise<BodyResult> {
  const tooLarge: BodyResult = { ok: false, status: 413, code: -32600, message: 'Corpo da requisição grande demais.' };
  const declared = Number(request.headers.get('content-length') ?? '');
  if (Number.isFinite(declared) && declared > maxBytes) return tooLarge;
  const chunks: Uint8Array[] = [];
  let total = 0;
  if (request.body) {
    const reader = request.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        void reader.cancel().catch(() => undefined);
        return tooLarge;
      }
      chunks.push(value);
    }
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return { ok: true, value: JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) };
  } catch {
    return { ok: false, status: 400, code: -32700, message: 'Corpo inválido: esperado JSON (JSON-RPC 2.0).' };
  }
}

export interface HttpApp {
  handle(request: Request): Promise<Response>;
}

/**
 * Cria o aplicativo HTTP para um conjunto de variáveis de ambiente.
 * A configuração é carregada uma única vez (na primeira requisição) e reaproveitada.
 */
export function createHttpApp(env: EnvSource, overrides: RuntimeOverrides = {}): HttpApp {
  let runtimePromise: Promise<Runtime> | undefined;
  const runtime = (): Promise<Runtime> => {
    if (!runtimePromise) {
      runtimePromise = loadConfig(env, 'http').then((config) => createRuntime(config, overrides));
      // Um erro de configuração não fica em cache: corrigiu a variável, a próxima requisição recarrega.
      runtimePromise.catch(() => {
        runtimePromise = undefined;
      });
    }
    return runtimePromise;
  };

  async function handle(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const { key, route } = extractPresentedKey(request, url);

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: { ...CORS_HEADERS, ...SECURITY_HEADERS } });
    }

    if (route === '/' && request.method === 'GET') {
      return json(200, {
        servico: SERVER_NAME,
        versao: SERVER_VERSION,
        descricao: 'Servidor MCP para ADVBOX e LegalMail.',
        endpoint_mcp: '/mcp',
        saude: '/health',
      });
    }

    if (route === '/health' && request.method === 'GET') {
      try {
        const rt = await runtime();
        return json(200, {
          status: 'ok',
          versao: SERVER_VERSION,
          integracoes: { advbox: Boolean(rt.config.advbox), legalmail: Boolean(rt.config.legalmail) },
          chaves_de_acesso: rt.config.accessKeys.length,
        });
      } catch (error) {
        if (error instanceof ConfigError) {
          return json(503, { status: 'configuracao_invalida', versao: SERVER_VERSION, problemas: error.problems });
        }
        return json(500, { status: 'erro', versao: SERVER_VERSION });
      }
    }

    if (route !== '/mcp') {
      return json(404, { erro: 'Rota inexistente. O endpoint MCP é /mcp.' });
    }

    let rt: Runtime;
    try {
      rt = await runtime();
    } catch (error) {
      if (error instanceof ConfigError) {
        // Falha fechada: sem configuração válida nada é atendido. Só nomes de variáveis são expostos.
        return rpcError(503, -32603, `Servidor sem configuração válida: ${error.problems.join(' | ')}`);
      }
      return rpcError(500, -32603, 'Falha ao iniciar o servidor.');
    }

    const principal = await authenticate(key, rt.config.accessKeys);
    if (!principal) {
      rt.log.warn('acesso_negado', { rota: route, metodo: request.method, chave_informada: key !== undefined });
      return rpcError(401, -32001, 'Chave de acesso ausente ou inválida.', { 'WWW-Authenticate': 'Bearer realm="mcp"' });
    }

    if (request.method !== 'POST') {
      // Servidor sem estado: não há stream SSE para abrir (GET) nem sessão para encerrar (DELETE).
      return rpcError(405, -32000, 'Método não permitido. Use POST.', { Allow: 'POST, OPTIONS' });
    }

    const server = createMcpServer(rt, principal);
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
      maxRequestBodySize: rt.config.maxRequestBodyBytes,
    });
    try {
      const body = await readJsonBody(request, rt.config.maxRequestBodyBytes);
      if (!body.ok) return rpcError(body.status, body.code, body.message);
      await server.connect(transport);
      const response = await transport.handleRequest(request, {
        parsedBody: body.value,
        authInfo: { token: 'redacted', clientId: principal.name, scopes: [principal.role] },
      });
      return withHeaders(response);
    } catch (error) {
      rt.log.error('falha_no_transporte', { mensagem: error instanceof Error ? error.message.slice(0, 200) : 'desconhecida' });
      return rpcError(500, -32603, 'Erro interno ao processar a requisição MCP.');
    } finally {
      // No modo JSON a resposta já está completa aqui; libera o servidor desta requisição.
      await server.close().catch(() => undefined);
    }
  }

  return {
    async handle(request: Request): Promise<Response> {
      try {
        return await handle(request);
      } catch {
        return rpcError(500, -32603, 'Erro interno.');
      }
    },
  };
}
