import { describe, expect, it } from 'vitest';
import { createLogger } from '../src/core/logger.js';
import { createHttpApp } from '../src/httpHandler.js';
import { ADVBOX_TOKEN, BASE_ENV, FakeClock, KEY_ADMIN, KEY_LEITURA, LEGALMAIL_KEY, MockUpstream, jsonResponse } from './helpers.js';

function makeApp(env: Record<string, unknown> = {}) {
  const upstream = new MockUpstream();
  const app = createHttpApp({ ...BASE_ENV, ...env }, { fetch: upstream.fetch, clock: new FakeClock(), log: createLogger('silent') });
  return { app, upstream };
}

const MCP_HEADERS = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };

function rpc(method: string, params: unknown = {}, id: number | null = 1): string {
  return JSON.stringify(id === null ? { jsonrpc: '2.0', method, params } : { jsonrpc: '2.0', id, method, params });
}

const INITIALIZE = rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'teste', version: '1' } });

async function post(app: { handle(request: Request): Promise<Response> }, path: string, body: string, headers: Record<string, string> = {}) {
  const response = await app.handle(new Request(`https://mcp.exemplo.dev${path}`, { method: 'POST', headers: { ...MCP_HEADERS, ...headers }, body }));
  const text = await response.text();
  let json: any;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  return { response, text, json };
}

describe('HTTP: rotas públicas', () => {
  it('GET / e /health respondem sem expor segredos', async () => {
    const { app } = makeApp();
    const root = await app.handle(new Request('https://mcp.exemplo.dev/'));
    expect(root.status).toBe(200);
    const health = await app.handle(new Request('https://mcp.exemplo.dev/health'));
    const body = await health.text();
    expect(health.status).toBe(200);
    expect(JSON.parse(body)).toMatchObject({ status: 'ok', integracoes: { advbox: true, legalmail: true }, chaves_de_acesso: 3 });
    for (const secret of [ADVBOX_TOKEN, LEGALMAIL_KEY, KEY_ADMIN, KEY_LEITURA]) expect(body).not.toContain(secret);
    expect(health.headers.get('cache-control')).toBe('no-store');
  });

  it('configuração inválida: /health explica, /mcp recusa tudo (falha fechada)', async () => {
    const { app, upstream } = makeApp({ MCP_ACCESS_KEYS: '' });
    const health = await app.handle(new Request('https://mcp.exemplo.dev/health'));
    expect(health.status).toBe(503);
    const body = await health.text();
    expect(body).toContain('MCP_ACCESS_KEYS');
    expect(body).not.toContain(ADVBOX_TOKEN);
    const mcp = await post(app, `/mcp/${KEY_ADMIN}`, INITIALIZE);
    expect(mcp.response.status).toBe(503);
    expect(upstream.calls.length).toBe(0);
  });

  it('rotas desconhecidas devolvem 404 e OPTIONS responde ao preflight', async () => {
    const { app } = makeApp();
    for (const path of ['/admin', '/mcp/a/b', '/.well-known/oauth-authorization-server', '/sse']) {
      expect((await app.handle(new Request(`https://mcp.exemplo.dev${path}`))).status, path).toBe(404);
    }
    const preflight = await app.handle(new Request('https://mcp.exemplo.dev/mcp', { method: 'OPTIONS' }));
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('access-control-allow-headers')).toContain('Authorization');
  });
});

describe('HTTP: autenticação', () => {
  it('sem chave, chave errada ou chave quase certa: 401, sem chamar nada', async () => {
    const { app, upstream } = makeApp();
    const attempts: Array<[string, Record<string, string>]> = [
      ['/mcp', {}],
      ['/mcp', { authorization: 'Bearer errada' }],
      ['/mcp', { authorization: KEY_ADMIN }],
      [`/mcp/${KEY_ADMIN}x`, {}],
      [`/mcp/${KEY_ADMIN.slice(0, -1)}`, {}],
      [`/mcp/${KEY_ADMIN.toLowerCase()}`, {}],
    ];
    for (const [path, headers] of attempts) {
      const result = await post(app, path, INITIALIZE, headers);
      expect(result.response.status, path).toBe(401);
      expect(result.response.headers.get('www-authenticate')).toContain('Bearer');
      expect(result.json.error.code).toBe(-32001);
      expect(result.text).not.toContain(KEY_ADMIN);
    }
    expect(upstream.calls.length).toBe(0);
  });

  it('GET/DELETE em /mcp com chave válida: 405 (servidor sem estado)', async () => {
    const { app } = makeApp();
    for (const method of ['GET', 'DELETE']) {
      const response = await app.handle(new Request(`https://mcp.exemplo.dev/mcp/${KEY_ADMIN}`, { method, headers: { accept: 'text/event-stream' } }));
      expect(response.status, method).toBe(405);
      expect(response.headers.get('allow')).toContain('POST');
    }
    // Sem chave, o GET nem revela que a rota existe para aquele método.
    expect((await app.handle(new Request('https://mcp.exemplo.dev/mcp'))).status).toBe(401);
  });
});

describe('HTTP: protocolo MCP', () => {
  it('initialize pela URL com chave devolve JSON, instruções e nenhum ID de sessão', async () => {
    const { app } = makeApp();
    const { response, json } = await post(app, `/mcp/${KEY_ADMIN}`, INITIALIZE);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('application/json');
    expect(response.headers.get('mcp-session-id')).toBeNull();
    expect(json.result.serverInfo.name).toBe('mcp-advbox-legalmail');
    expect(json.result.capabilities.tools).toBeDefined();
    expect(json.result.instructions).toContain('gerson');
    expect(json.result.instructions).toContain('admin');
  });

  it('cada requisição é independente: tools/list funciona sem initialize prévio', async () => {
    const { app } = makeApp();
    const admin = await post(app, '/mcp', rpc('tools/list'), { authorization: `Bearer ${KEY_ADMIN}` });
    const reader = await post(app, '/mcp', rpc('tools/list'), { authorization: `Bearer ${KEY_LEITURA}` });
    const adminTools: string[] = admin.json.result.tools.map((tool: { name: string }) => tool.name);
    const readerTools: string[] = reader.json.result.tools.map((tool: { name: string }) => tool.name);
    expect(adminTools).toContain('legalmail_executar');
    expect(adminTools).toContain('advbox_criar_cliente');
    expect(readerTools).not.toContain('legalmail_executar');
    expect(readerTools).not.toContain('advbox_criar_cliente');
    expect(readerTools).toContain('advbox_listar_clientes');
    // Todo esquema de entrada é um objeto fechado e toda ferramenta declara anotações.
    for (const tool of admin.json.result.tools) {
      expect(tool.inputSchema.type, tool.name).toBe('object');
      expect(tool.inputSchema.additionalProperties, tool.name).toBe(false);
      expect(typeof tool.annotations.readOnlyHint, tool.name).toBe('boolean');
      expect(tool.description.length, tool.name).toBeGreaterThan(20);
      expect(tool.name).toMatch(/^[a-z0-9_]{1,64}$/);
    }
    expect(new Set(adminTools).size).toBe(adminTools.length);
  });

  it('tools/call chega à API de origem e o estado de ritmo persiste entre requisições', async () => {
    const { app, upstream } = makeApp({ ADVBOX_RATE_LIMIT_PER_MINUTE: '2' });
    upstream.always(() => jsonResponse({ data: [{ id: 1 }] }));
    const call = () => post(app, `/mcp/${KEY_LEITURA}`, rpc('tools/call', { name: 'advbox_listar_clientes', arguments: { name: 'Ana' } }));
    const first = await call();
    expect(first.response.status).toBe(200);
    expect(JSON.parse(first.json.result.content[0].text).dados.data[0].id).toBe(1);
    expect(upstream.last.headers.get('authorization')).toBe(`Bearer ${ADVBOX_TOKEN}`);
    await call();
    const third = await call();
    expect(third.json.result.isError).toBe(true);
    expect(JSON.parse(third.json.result.content[0].text).erro.tipo).toBe('limite_requisicoes');
    expect(upstream.calls.length).toBe(2);
  });

  it('ferramenta fora do papel é recusada mesmo se chamada diretamente', async () => {
    const { app, upstream } = makeApp();
    const result = await post(app, `/mcp/${KEY_LEITURA}`, rpc('tools/call', { name: 'advbox_criar_cliente', arguments: { name: 'X', users_id: 1, customers_origins_id: 1 } }));
    expect(result.json.result?.isError === true || result.json.error !== undefined).toBe(true);
    expect(upstream.calls.length).toBe(0);
  });

  it('notificações recebem 202; JSON inválido 400; corpo grande 413; método desconhecido erro JSON-RPC', async () => {
    const { app } = makeApp({ MCP_MAX_BODY_BYTES: '65536' });
    const notification = await post(app, `/mcp/${KEY_ADMIN}`, rpc('notifications/initialized', {}, null));
    expect(notification.response.status).toBe(202);
    const invalid = await post(app, `/mcp/${KEY_ADMIN}`, '{isto não é json');
    expect(invalid.response.status).toBe(400);
    expect(invalid.json.error.code).toBe(-32700);
    const huge = await post(app, `/mcp/${KEY_ADMIN}`, rpc('tools/call', { name: 'servidor_status', arguments: { x: 'a'.repeat(70_000) } }));
    expect(huge.response.status).toBe(413);
    const unknown = await post(app, `/mcp/${KEY_ADMIN}`, rpc('metodo/inexistente'));
    expect(unknown.json.error.code).toBe(-32601);
  });

  it('aguenta requisições simultâneas de pessoas diferentes sem misturar identidades', async () => {
    const { app } = makeApp();
    const results = await Promise.all(
      Array.from({ length: 12 }, (_, i) => post(app, `/mcp/${i % 2 === 0 ? KEY_ADMIN : KEY_LEITURA}`, rpc('tools/call', { name: 'servidor_status', arguments: {} }, i + 1))),
    );
    results.forEach((result, i) => {
      expect(result.json.id).toBe(i + 1);
      const status = JSON.parse(result.json.result.content[0].text);
      expect(status.usuario).toBe(i % 2 === 0 ? 'gerson' : 'estagio');
      expect(status.nivel_de_acesso).toBe(i % 2 === 0 ? 'admin' : 'leitura');
    });
  });
});
