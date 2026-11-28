#!/usr/bin/env node
/**
 * Entrada HTTP para Node (VPS, contêiner, máquina própria).
 * Variáveis: PORT (padrão 3000) e HOST (padrão 127.0.0.1; use 0.0.0.0 em contêiner).
 * Coloque sempre um proxy com TLS (https) na frente quando exposto à internet.
 */
import { lookup } from 'node:dns/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createHttpApp } from '../httpHandler.js';

const HARD_BODY_LIMIT = 34 * 1024 * 1024;

async function readBody(req: IncomingMessage): Promise<Buffer | null> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buffer = chunk as Buffer;
    total += buffer.byteLength;
    if (total > HARD_BODY_LIMIT) return null;
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

async function resolveHost(hostname: string): Promise<string[]> {
  const records = await lookup(hostname, { all: true });
  return records.map((record) => record.address);
}

const app = createHttpApp(process.env, { resolveHost });

async function onRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
  try {
    const method = req.method ?? 'GET';
    const hasBody = method !== 'GET' && method !== 'HEAD';
    const body = hasBody ? await readBody(req) : undefined;
    if (body === null) {
      res.writeHead(413, { 'Content-Type': 'application/json' }).end('{"erro":"Corpo grande demais."}');
      return;
    }
    const headers = new Headers();
    for (const [name, value] of Object.entries(req.headers)) {
      if (value === undefined) continue;
      headers.set(name, Array.isArray(value) ? value.join(', ') : value);
    }
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
    const request = new Request(url, { method, headers, body: body && body.byteLength > 0 ? new Uint8Array(body) : undefined });
    const response = await app.handle(request);
    const payload = Buffer.from(await response.arrayBuffer());
    const outHeaders: Record<string, string> = {};
    response.headers.forEach((value, name) => {
      outHeaders[name] = value;
    });
    res.writeHead(response.status, outHeaders).end(payload);
  } catch {
    if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end('{"erro":"Erro interno."}');
  }
}

const port = Number(process.env['PORT'] ?? '3000');
const host = process.env['HOST'] ?? '127.0.0.1';
if (!Number.isInteger(port) || port < 0 || port > 65535) {
  console.error('PORT inválida.');
  process.exit(1);
}

const server = createServer((req, res) => void onRequest(req, res));
server.requestTimeout = 150_000;
server.headersTimeout = 20_000;
server.listen(port, host, () => {
  const address = server.address();
  const bound = typeof address === 'object' && address ? address.port : port;
  console.error(JSON.stringify({ ts: new Date().toISOString(), level: 'info', event: 'servidor_http_iniciado', host, porta: bound }));
});

const shutdown = (): void => {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 5_000).unref();
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
