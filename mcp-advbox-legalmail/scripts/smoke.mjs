#!/usr/bin/env node
/**
 * Teste de fumaça de um servidor já publicado (somente leitura, sem custo).
 *
 * Uso:
 *   npm run smoke -- https://SEU-SERVIDOR/mcp/SUA_CHAVE
 *   npm run smoke -- https://SEU-SERVIDOR/mcp SUA_CHAVE     (chave por cabeçalho Bearer)
 *
 * Conecta como um cliente MCP de verdade, lista as ferramentas e chama
 * `servidor_status` com teste de conexão às APIs (ADVBOX: /settings; LegalMail: /balance).
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const [rawUrl, bearer] = process.argv.slice(2);
if (!rawUrl) {
  console.error('Informe a URL do servidor. Ex.: npm run smoke -- https://meu-servidor.workers.dev/mcp/MINHA_CHAVE');
  process.exit(1);
}

let url;
try {
  url = new URL(rawUrl);
} catch {
  console.error('URL inválida.');
  process.exit(1);
}

const transport = new StreamableHTTPClientTransport(
  url,
  bearer ? { requestInit: { headers: { Authorization: `Bearer ${bearer}` } } } : undefined,
);
const client = new Client({ name: 'smoke', version: '1.0.0' });

try {
  await client.connect(transport);
  const info = client.getServerVersion();
  console.log(`✔ Conectado a ${info?.name} v${info?.version}`);
  const tools = (await client.listTools()).tools;
  const count = (prefix) => tools.filter((tool) => tool.name.startsWith(prefix)).length;
  console.log(`✔ ${tools.length} ferramentas visíveis (ADVBOX: ${count('advbox_')}, LegalMail: ${count('legalmail_')})`);
  const result = await client.callTool({ name: 'servidor_status', arguments: { testar_conexoes: true } });
  const status = JSON.parse(result.content[0].text);
  console.log(`✔ Usuário "${status.usuario}" com nível de acesso "${status.nivel_de_acesso}"`);
  let failed = false;
  for (const [service, outcome] of Object.entries(status.teste_de_conexao ?? {})) {
    if (outcome.ok) {
      console.log(`✔ ${service}: credenciais aceitas pela API`);
    } else {
      failed = true;
      console.log(`✘ ${service}: ${outcome.mensagem} — ${outcome.orientacao ?? ''}`);
    }
  }
  for (const [service, details] of Object.entries(status.integracoes)) {
    if (!details.configurado) console.log(`• ${service}: não configurado neste servidor`);
  }
  await client.close();
  process.exit(failed ? 2 : 0);
} catch (error) {
  console.error(`✘ Falha: ${error instanceof Error ? error.message : String(error)}`);
  console.error('  Verifique a URL, a chave de acesso e se o servidor está no ar (GET /health).');
  process.exit(1);
}
