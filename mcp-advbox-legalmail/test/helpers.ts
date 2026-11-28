import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { loadConfig, type AppConfig, type EnvSource, type Principal, type Role } from '../src/core/config.js';
import { createLogger } from '../src/core/logger.js';
import type { Clock } from '../src/core/rateGate.js';
import { createRuntime, type Runtime } from '../src/core/runtime.js';
import { createMcpServer } from '../src/server.js';

export const ADVBOX_TOKEN = 'advbox-token-secreto-123';
export const LEGALMAIL_KEY = 'legalmail-chave-secreta-456';
export const KEY_ADMIN = 'A'.repeat(43);
export const KEY_OPERADOR = 'B'.repeat(43);
export const KEY_LEITURA = 'C'.repeat(43);

export const BASE_ENV: EnvSource = {
  ADVBOX_API_TOKEN: ADVBOX_TOKEN,
  LEGALMAIL_API_KEY: LEGALMAIL_KEY,
  MCP_ACCESS_KEYS: `gerson:admin:${KEY_ADMIN},bianca:operador:${KEY_OPERADOR},estagio:leitura:${KEY_LEITURA}`,
  LOG_LEVEL: 'silent',
};

/** Relógio virtual: `sleep` avança o tempo na hora, então nenhum teste espera de verdade. */
export class FakeClock implements Clock {
  t = 1_700_000_000_000;
  sleeps: number[] = [];
  now(): number {
    return this.t;
  }
  async sleep(ms: number): Promise<void> {
    this.sleeps.push(ms);
    this.t += ms;
  }
  advance(ms: number): void {
    this.t += ms;
  }
}

export interface RecordedCall {
  method: string;
  url: URL;
  headers: Headers;
  bodyText?: string;
  form?: FormData;
  json?: unknown;
}

export type Responder = (call: RecordedCall) => Response | Promise<Response>;

export function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
}

export class MockUpstream {
  calls: RecordedCall[] = [];
  private queue: Responder[] = [];
  private fallback: Responder = () => jsonResponse({ erro: 'sem resposta programada' }, 500);

  /** Enfileira a resposta da próxima chamada. */
  next(responder: Responder | Response): this {
    if (typeof responder === 'function') {
      this.queue.push(responder);
    } else {
      // Cada resposta enfileirada é usada uma única vez.
      this.queue.push(() => responder);
    }
    return this;
  }
  always(responder: Responder): this {
    this.fallback = responder;
    return this;
  }
  fetch: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const headers = new Headers(init?.headers);
    const call: RecordedCall = { method: init?.method ?? 'GET', url, headers };
    if (typeof init?.body === 'string') {
      call.bodyText = init.body;
      try {
        call.json = JSON.parse(init.body);
      } catch {
        // corpo não-JSON
      }
    } else if (init?.body instanceof FormData) {
      call.form = init.body;
    }
    if (init?.signal?.aborted) throw new DOMException('aborted', 'AbortError');
    this.calls.push(call);
    const responder = this.queue.shift() ?? this.fallback;
    return responder(call);
  };
  get last(): RecordedCall {
    const call = this.calls[this.calls.length - 1];
    if (!call) throw new Error('nenhuma chamada registrada');
    return call;
  }
}

export interface Harness {
  rt: Runtime;
  clock: FakeClock;
  upstream: MockUpstream;
  config: AppConfig;
}

export async function makeHarness(env: EnvSource = {}, mode: 'http' | 'stdio' = 'http'): Promise<Harness> {
  const config = await loadConfig({ ...BASE_ENV, ...env }, mode);
  const clock = new FakeClock();
  const upstream = new MockUpstream();
  const rt = createRuntime(config, { clock, fetch: upstream.fetch, log: createLogger('silent') });
  return { rt, clock, upstream, config };
}

export interface ToolCallOutcome {
  isError: boolean;
  payload: any;
  text: string;
}

export interface Session {
  client: Client;
  call(name: string, args?: Record<string, unknown>): Promise<ToolCallOutcome>;
  toolNames(): Promise<string[]>;
  close(): Promise<void>;
}

export async function connect(rt: Runtime, role: Role = 'admin', name = 'teste'): Promise<Session> {
  const principal: Principal = { name, role };
  const server = createMcpServer(rt, principal);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: 'teste', version: '1.0.0' });
  await client.connect(clientTransport);
  return {
    client,
    async call(toolName, args = {}) {
      const result = await client.callTool({ name: toolName, arguments: args });
      const content = result.content as Array<{ type: string; text?: string }>;
      const text = content[0]?.text ?? '';
      let payload: unknown = text;
      try {
        payload = JSON.parse(text);
      } catch {
        // texto simples (ex.: erro de validação do SDK)
      }
      return { isError: result.isError === true, payload, text };
    },
    async toolNames() {
      return (await client.listTools()).tools.map((tool) => tool.name);
    },
    async close() {
      await client.close();
      await server.close();
    },
  };
}
