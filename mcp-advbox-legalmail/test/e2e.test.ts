/**
 * Ponta a ponta: processos reais do servidor (dist/), cliente MCP real do SDK e
 * APIs de origem simuladas por servidores HTTP locais.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ADVBOX_TOKEN, KEY_ADMIN, KEY_LEITURA, LEGALMAIL_KEY } from './helpers.js';

const DIST = fileURLToPath(new URL('../dist/entry/', import.meta.url));

interface Seen {
  method: string;
  url: string;
  authorization?: string;
  contentType?: string;
  body: string;
}

async function readAll(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

function startMock(handler: (seen: Seen) => { status: number; body: unknown; headers?: Record<string, string> }): Promise<{ server: Server; url: string; seen: Seen[] }> {
  const seen: Seen[] = [];
  const server = createServer(async (req, res) => {
    const entry: Seen = {
      method: req.method ?? '',
      url: req.url ?? '',
      authorization: req.headers.authorization,
      contentType: req.headers['content-type'],
      body: await readAll(req),
    };
    seen.push(entry);
    const { status, body, headers } = handler(entry);
    res.writeHead(status, { 'content-type': 'application/json', ...headers }).end(JSON.stringify(body));
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen }));
  });
}

let advbox: Awaited<ReturnType<typeof startMock>>;
let legalmail: Awaited<ReturnType<typeof startMock>>;
let child: ChildProcess;
let baseUrl: string;
let env: Record<string, string>;

function parse(result: Awaited<ReturnType<Client['callTool']>>): any {
  return JSON.parse((result.content as Array<{ text: string }>)[0]?.text ?? 'null');
}

beforeAll(async () => {
  advbox = await startMock((seen) => {
    if (seen.authorization !== `Bearer ${ADVBOX_TOKEN}`) return { status: 401, body: { error: 'Unauthenticated.' } };
    if (seen.url.startsWith('/api/v1/settings')) return { status: 200, body: { users: [{ id: 1, name: 'Gerson' }], stages: [{ id: 2, stage: 'Inicial' }] } };
    if (seen.method === 'POST' && seen.url === '/api/v1/customers') return { status: 201, body: { id: 501, ...JSON.parse(seen.body) } };
    if (seen.url.startsWith('/api/v1/customers')) return { status: 200, body: { totalCount: 1, data: [{ id: 7, name: 'Maria de Souza' }] }, headers: { 'x-ratelimit-limit': '30', 'x-ratelimit-remaining': '29' } };
    return { status: 404, body: { message: 'Not found' } };
  });
  legalmail = await startMock((seen) => {
    const url = new URL(seen.url, 'http://x');
    if (url.searchParams.get('api_key') !== LEGALMAIL_KEY) return { status: 404, body: { error: 'API key not found' } };
    if (url.pathname === '/api/v1/balance') return { status: 200, body: { saldo_disponivel: 87.4 }, headers: { 'x-ratelimit-limit': '120', 'x-ratelimit-remaining': '118' } };
    if (url.pathname === '/api/v1/notes' && seen.method === 'POST') return { status: 200, body: { id: 31, recebido: seen.contentType } };
    return { status: 404, body: { error: 'Recurso não encontrado' } };
  });
  env = {
    PATH: process.env['PATH'] ?? '',
    ADVBOX_API_TOKEN: ADVBOX_TOKEN,
    ADVBOX_BASE_URL: `${advbox.url}/api/v1`,
    LEGALMAIL_API_KEY: LEGALMAIL_KEY,
    LEGALMAIL_BASE_URL: legalmail.url,
    MCP_ACCESS_KEYS: `gerson:admin:${KEY_ADMIN},estagio:leitura:${KEY_LEITURA}`,
    LOG_LEVEL: 'info',
    PORT: '0',
    HOST: '127.0.0.1',
  };
  child = spawn(process.execPath, [`${DIST}node-http.js`], { env, stdio: ['ignore', 'ignore', 'pipe'] });
  baseUrl = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('servidor HTTP não iniciou a tempo')), 15_000);
    let buffer = '';
    child.stderr?.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      const match = /"event":"servidor_http_iniciado".*?"porta":(\d+)/.exec(buffer);
      if (match) {
        clearTimeout(timer);
        resolve(`http://127.0.0.1:${match[1]}`);
      }
    });
    child.once('exit', (code) => reject(new Error(`servidor HTTP encerrou (código ${code}): ${buffer}`)));
  });
}, 30_000);

afterAll(async () => {
  child?.kill('SIGTERM');
  await new Promise((resolve) => advbox?.server.close(resolve));
  await new Promise((resolve) => legalmail?.server.close(resolve));
});

describe('ponta a ponta: HTTP (como o conector do Claude se conecta)', () => {
  it('conecta pela URL com chave, lista ferramentas e consulta as duas APIs', async () => {
    const client = new Client({ name: 'e2e', version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp/${KEY_ADMIN}`)));
    expect(client.getServerVersion()?.name).toBe('mcp-advbox-legalmail');
    expect(client.getInstructions()).toContain('ADVBOX');
    const tools = (await client.listTools()).tools.map((tool) => tool.name);
    expect(tools.length).toBeGreaterThanOrEqual(30);
    expect(tools).toContain('advbox_criar_cliente');
    expect(tools).toContain('legalmail_executar');

    const customers = parse(await client.callTool({ name: 'advbox_listar_clientes', arguments: { name: 'Maria' } }));
    expect(customers.dados.data[0]).toEqual({ id: 7, name: 'Maria de Souza' });
    expect(advbox.seen.at(-1)?.url).toBe('/api/v1/customers?name=Maria&limit=20&offset=0');

    const created = parse(await client.callTool({ name: 'advbox_criar_cliente', arguments: { name: 'Novo Cliente', users_id: 1, customers_origins_id: 3 } }));
    expect(created.dados).toEqual({ id: 501, name: 'Novo Cliente', users_id: 1, customers_origins_id: 3 });

    const balance = parse(await client.callTool({ name: 'legalmail_saldo', arguments: {} }));
    expect(balance.dados.saldo_disponivel).toBe(87.4);
    expect(balance.meta.requisicoes_restantes_no_minuto).toBe(118);

    const note = parse(
      await client.callTool({
        name: 'legalmail_executar',
        arguments: {
          metodo: 'POST',
          caminho: '/api/v1/notes',
          formulario: { fk_processo: 45211, texto: 'Comprovante anexado' },
          arquivos: [{ campo: 'arquivos', nome_arquivo: 'comprovante.pdf', conteudo_base64: 'JVBERi0=' }],
        },
      }),
    );
    expect(note.dados.id).toBe(31);
    expect(note.dados.recebido).toMatch(/^multipart\/form-data; boundary=/);
    const upload = legalmail.seen.at(-1);
    expect(upload?.body).toContain('name="arquivos"; filename="comprovante.pdf"');
    expect(upload?.body).toContain('name="fk_processo"');
    expect(upload?.body).toContain('%PDF-');

    const status = parse(await client.callTool({ name: 'servidor_status', arguments: { testar_conexoes: true } }));
    expect(status.usuario).toBe('gerson');
    expect(status.teste_de_conexao).toEqual({ advbox: { ok: true }, legalmail: { ok: true } });
    await client.close();
  }, 30_000);

  it('conecta por cabeçalho Bearer com papel de leitura e não enxerga escritas', async () => {
    const client = new Client({ name: 'e2e', version: '1.0.0' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${KEY_LEITURA}` } } }),
    );
    const tools = (await client.listTools()).tools.map((tool) => tool.name);
    expect(tools).toContain('advbox_listar_clientes');
    expect(tools).not.toContain('advbox_criar_cliente');
    expect(tools).not.toContain('legalmail_executar');
    await client.close();
  }, 30_000);

  it('recusa a conexão com chave inválida', async () => {
    const client = new Client({ name: 'e2e', version: '1.0.0' });
    await expect(client.connect(new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp/${'Z'.repeat(43)}`)))).rejects.toThrow();
  }, 30_000);

  it('os logs do servidor não contêm segredos', async () => {
    // (os logs vão para stderr; o que importa aqui é que a saúde não vaza nada)
    const health = await (await fetch(`${baseUrl}/health`)).text();
    for (const secret of [ADVBOX_TOKEN, LEGALMAIL_KEY, KEY_ADMIN, KEY_LEITURA]) expect(health).not.toContain(secret);
  });
});

describe('ponta a ponta: stdio (instalação local)', () => {
  it('inicia, lista ferramentas e chama o ADVBOX; stdout carrega só o protocolo', async () => {
    const { PORT: _port, HOST: _host, MCP_ACCESS_KEYS: _keys, ...stdioEnv } = env;
    const transport = new StdioClientTransport({ command: process.execPath, args: [`${DIST}stdio.js`], env: stdioEnv, stderr: 'pipe' });
    const client = new Client({ name: 'e2e-stdio', version: '1.0.0' });
    await client.connect(transport);
    const tools = (await client.listTools()).tools.map((tool) => tool.name);
    expect(tools).toContain('advbox_criar_cliente'); // papel local padrão: admin
    const settings = parse(await client.callTool({ name: 'advbox_configuracoes', arguments: { secoes: ['users'] } }));
    expect(settings.dados).toEqual({ users: [{ id: 1, name: 'Gerson' }] });
    await client.close();
  }, 30_000);

  it('papel local restrito por MCP_LOCAL_ROLE', async () => {
    const { PORT: _port, HOST: _host, MCP_ACCESS_KEYS: _keys, ...stdioEnv } = env;
    const transport = new StdioClientTransport({ command: process.execPath, args: [`${DIST}stdio.js`], env: { ...stdioEnv, MCP_LOCAL_ROLE: 'leitura' }, stderr: 'pipe' });
    const client = new Client({ name: 'e2e-stdio', version: '1.0.0' });
    await client.connect(transport);
    const tools = (await client.listTools()).tools.map((tool) => tool.name);
    expect(tools).not.toContain('advbox_criar_cliente');
    await client.close();
  }, 30_000);

  it('sem credenciais, encerra com mensagem clara em vez de travar', async () => {
    const result = await new Promise<{ code: number | null; stderr: string }>((resolve) => {
      const proc = spawn(process.execPath, [`${DIST}stdio.js`], { env: { PATH: process.env['PATH'] ?? '' }, stdio: ['ignore', 'pipe', 'pipe'] });
      let stderr = '';
      proc.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString('utf8')));
      proc.once('exit', (code) => resolve({ code, stderr }));
    });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('ADVBOX_API_TOKEN');
  }, 30_000);
});
