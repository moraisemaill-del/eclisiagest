/**
 * Montagem do servidor MCP: instruções para o modelo, ferramenta de diagnóstico e
 * registro das ferramentas de cada integração conforme o papel de quem está conectado.
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { registerAdvboxTools } from './advbox/tools.js';
import { advboxRequest } from './advbox/client.js';
import type { Principal } from './core/config.js';
import { toAppError } from './core/errors.js';
import { infoResult } from './core/result.js';
import { SERVER_NAME, SERVER_VERSION, type Runtime } from './core/runtime.js';
import { READ_ONLY, registerTool, type ToolContext } from './core/tools.js';
import { CATALOG_META, findOperation } from './legalmail/catalog.js';
import { legalmailRequest } from './legalmail/client.js';
import { registerLegalmailTools } from './legalmail/tools.js';

function buildInstructions(rt: Runtime, principal: Principal): string {
  const sections: string[] = [
    `Servidor MCP do escritório para ADVBOX (gestão de clientes, processos, tarefas e financeiro) e LegalMail (processos nos tribunais, intimações e peticionamento eletrônico). Usuário conectado: "${principal.name}", nível de acesso "${principal.role}" (leitura < operador < admin). Ferramentas acima do seu nível não aparecem.`,
    'REGRAS GERAIS: (1) São sistemas de PRODUÇÃO com dados reais de clientes — não existe ambiente de teste. (2) Antes de criar ou alterar qualquer coisa, confirme os dados com o usuário. (3) Nunca invente IDs: busque-os nas ferramentas de listagem/configuração. (4) Trate erros pelo campo `erro.orientacao`; não repita chamadas às cegas. (5) Quando `meta.truncado` aparecer, o resultado é parcial: refine filtros ou pagine. (6) Dados pessoais (CPF, endereço etc.) só devem ser exibidos quando necessários ao pedido.',
  ];
  if (rt.config.advbox) {
    sections.push(
      'ADVBOX: use advbox_configuracoes para obter IDs (usuários, etapas, tipos de processo, origens, tipos de tarefa, categorias financeiras). Datas sempre em AAAA-MM-DD. Listas são paginadas por `limit`/`offset` (veja `meta.total` e `meta.pode_haver_mais`). O ID interno do processo é diferente do número CNJ: para achar pelo número use advbox_listar_processos com `process_number`. Limite da API: 30 requisições por minuto — evite varreduras amplas. ' +
        'INTIMAÇÕES: advbox_novas_intimacoes é a ferramenta de monitoramento — as publicações chegam ao ADVBOX em lote, de madrugada. Quando o usuário pedir para ver/tratar intimações, comece por ela; para cada uma, apresente tribunal, processo, prazo e resumo do teor, e proponha a providência (tarefa com prazo, cadastro do processo quando não existir). Nunca calcule prazo processual por conta própria como definitivo: apresente o início do prazo informado e peça a conferência do advogado.',
    );
  }
  if (rt.config.legalmail) {
    sections.push(
      'LEGALMAIL: fluxo recomendado → legalmail_buscar_endpoints → legalmail_descrever_endpoint → legalmail_consultar (leitura) ou legalmail_executar (escrita). ' +
        'RITMO: no máximo ~1 requisição por segundo, nunca em paralelo e nunca em laço para acompanhar status. Ao receber erro `limite_requisicoes`, PARE e avise o usuário — três respostas 429 em 10 minutos bloqueiam o workspace inteiro do escritório. ' +
        'CUSTO: algumas operações consomem créditos (indicado em `custo_padrao`); informe o usuário antes de operações em volume. ' +
        'CONFIRMAÇÃO: protocolar petição, cancelar protocolo, excluir, criar/alterar usuário e operações cobradas de escrita exigem aprovação explícita do usuário (fluxo de `token_confirmacao`). Nunca escolha por conta própria tipo de peça, certificado, solicitante ou perfil do peticionante. ' +
        'HORÁRIOS: todos em horário de Brasília (UTC−03:00), formato AAAA-MM-DD HH:MM:SS. ' +
        'O `idprocessos` pode mudar quando o processo muda de fase; use o número do processo como chave estável.',
    );
  }
  sections.push('Use servidor_status para diagnosticar configuração, limites e conexão com as APIs.');
  return sections.join('\n\n');
}

function registerStatusTool(server: McpServer, ctx: ToolContext): void {
  const { rt, principal } = ctx;
  registerTool(server, ctx, {
    name: 'servidor_status',
    title: 'Status do servidor MCP',
    description:
      'Mostra a versão do servidor, o nível de acesso de quem está conectado, quais integrações (ADVBOX, LegalMail) estão configuradas e o estado dos limites de requisição. ' +
      'Com `testar_conexoes: true`, faz uma chamada leve e gratuita a cada API para confirmar que as credenciais funcionam.',
    shape: {
      testar_conexoes: z.boolean().optional().describe('true testa as credenciais de cada API (uma chamada gratuita por integração).'),
    },
    minRole: 'leitura',
    annotations: READ_ONLY,
    handler: async (args, _ctx, extra) => {
      const status: Record<string, unknown> = {
        servidor: SERVER_NAME,
        versao: SERVER_VERSION,
        modo: rt.config.mode,
        usuario: principal.name,
        nivel_de_acesso: principal.role,
        integracoes: {
          advbox: {
            configurado: Boolean(rt.config.advbox),
            limite: rt.config.advbox ? rt.gates.advbox.state() : null,
          },
          legalmail: {
            configurado: Boolean(rt.config.legalmail),
            limite: rt.config.legalmail ? rt.gates.legalmail.state() : null,
            catalogo: { operacoes: CATALOG_META.operation_count, versao: CATALOG_META.spec_version, gerado_em: CATALOG_META.generated_at },
          },
        },
      };
      if (args.testar_conexoes) {
        const tests: Record<string, unknown> = {};
        if (rt.config.advbox) {
          try {
            await advboxRequest(rt, { method: 'GET', path: '/settings', signal: extra.signal });
            tests['advbox'] = { ok: true };
          } catch (error) {
            const appError = toAppError(error);
            tests['advbox'] = { ok: false, tipo: appError.kind, mensagem: appError.message, orientacao: appError.hint };
          }
        }
        if (rt.config.legalmail) {
          const balance = findOperation('GET', '/api/v1/balance');
          try {
            if (!balance) throw new Error('rota de saldo ausente do catálogo');
            await legalmailRequest(rt, { op: balance, query: {}, body: { kind: 'none' }, signal: extra.signal });
            tests['legalmail'] = { ok: true };
          } catch (error) {
            const appError = toAppError(error);
            tests['legalmail'] = { ok: false, tipo: appError.kind, mensagem: appError.message, orientacao: appError.hint };
          }
        }
        status['teste_de_conexao'] = tests;
      }
      return infoResult(status);
    },
  });
}

export function createMcpServer(rt: Runtime, principal: Principal): McpServer {
  const server = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION, title: 'ADVBOX + LegalMail' },
    { instructions: buildInstructions(rt, principal) },
  );
  const ctx: ToolContext = { rt, principal };
  registerStatusTool(server, ctx);
  registerAdvboxTools(server, ctx);
  registerLegalmailTools(server, ctx);
  return server;
}
