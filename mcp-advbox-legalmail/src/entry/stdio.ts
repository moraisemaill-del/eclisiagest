#!/usr/bin/env node
/**
 * Entrada local (stdio) para Claude Desktop e Claude Code na máquina do usuário.
 * Não há chave de acesso: quem roda o processo é o dono das credenciais.
 * O nível de acesso vem de MCP_LOCAL_ROLE (padrão: admin).
 */
import { lookup } from 'node:dns/promises';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { loadConfig } from '../core/config.js';
import { ConfigError } from '../core/errors.js';
import { createRuntime } from '../core/runtime.js';
import { createMcpServer } from '../server.js';

async function resolveHost(hostname: string): Promise<string[]> {
  const records = await lookup(hostname, { all: true });
  return records.map((record) => record.address);
}

async function main(): Promise<void> {
  const config = await loadConfig(process.env, 'stdio');
  const rt = createRuntime(config, { resolveHost });
  const server = createMcpServer(rt, { name: 'local', role: config.localRole });
  await server.connect(new StdioServerTransport());
  rt.log.info('servidor_stdio_iniciado', { advbox: Boolean(config.advbox), legalmail: Boolean(config.legalmail), papel: config.localRole });
}

main().catch((error: unknown) => {
  if (error instanceof ConfigError) {
    console.error(`[mcp-advbox-legalmail] Configuração inválida:\n- ${error.problems.join('\n- ')}`);
  } else {
    console.error(`[mcp-advbox-legalmail] Falha ao iniciar: ${error instanceof Error ? error.message : String(error)}`);
  }
  process.exit(1);
});
