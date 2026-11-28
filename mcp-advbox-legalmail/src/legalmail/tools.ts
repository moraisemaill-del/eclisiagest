/**
 * Ferramentas MCP do LegalMail.
 *
 * A API tem 130+ operações. Em vez de uma ferramenta por operação (que afogaria o
 * contexto do modelo), o servidor expõe:
 *   - atalhos para as consultas do dia a dia (saldo, processos, intimações, protocolos);
 *   - legalmail_buscar_endpoints / legalmail_descrever_endpoint → descobrir e ler a
 *     documentação oficial de qualquer operação;
 *   - legalmail_consultar (leituras) e legalmail_executar (escritas) → executar
 *     qualquer operação do catálogo, com validação, política de acesso e confirmação.
 */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { roleAllows, sha256 } from '../core/config.js';
import { CONFIRMATION_TTL_SECONDS, issueConfirmationToken, verifyConfirmationToken } from '../core/confirm.js';
import { AppError } from '../core/errors.js';
import { prepareFile, type FileInput, type PreparedFile } from '../core/files.js';
import { infoResult, okResult, type ToolResult } from '../core/result.js';
import { READ_ONLY, WRITE_DESTRUCTIVE, registerTool, type ToolContext, type ToolExtra } from '../core/tools.js';
import {
  CATALOG_META,
  allOperations,
  operationDetails,
  operationId,
  planBody,
  requireOperation,
  searchOperations,
  tagSummary,
  validateQuery,
  type OperationIndex,
} from './catalog.js';
import { legalmailRequest } from './client.js';
import { policyFor, type OperationPolicy } from './policy.js';

const MAX_INLINE_BINARY_BYTES = 200 * 1024;
const MAX_FILES_PER_CALL = 10;

// ---------------------------------------------------------------------------
// Execução comum
// ---------------------------------------------------------------------------

interface ExecuteInput {
  op: OperationIndex;
  consulta?: Record<string, unknown>;
  corpo?: Record<string, unknown>;
  formulario?: Record<string, unknown>;
  arquivos?: FileInput[];
  confirmacao?: string;
  incluirBinario?: boolean;
  aceitarNaoDocumentados?: boolean;
}

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function policySummary(policy: OperationPolicy): Record<string, unknown> {
  const summary: Record<string, unknown> = {
    classe: policy.classe,
    papel_minimo: policy.papel_minimo,
    exige_confirmacao: policy.exige_confirmacao,
  };
  if (policy.custo_padrao) summary['custo_padrao'] = policy.custo_padrao;
  if (policy.motivo_bloqueio) summary['motivo_bloqueio'] = policy.motivo_bloqueio;
  if (policy.avisos.length > 0) summary['avisos'] = policy.avisos;
  return summary;
}

function assertAllowed(ctx: ToolContext, op: OperationIndex, policy: OperationPolicy): void {
  const id = operationId(op);
  if (policy.classe === 'bloqueada') {
    throw new AppError('bloqueado', `Operação não disponível por este servidor: ${id}.`, {
      service: 'servidor',
      hint: policy.motivo_bloqueio,
    });
  }
  if (!roleAllows(ctx.principal.role, policy.papel_minimo)) {
    throw new AppError(
      'permissao',
      `Seu acesso ("${ctx.principal.role}") não permite ${id}; é necessário o papel "${policy.papel_minimo}".`,
      {
        service: 'servidor',
        hint: 'Informe ao usuário que esta ação precisa ser feita por alguém com esse nível de acesso, ou liberada pelo administrador do servidor.',
      },
    );
  }
}

async function execute(ctx: ToolContext, input: ExecuteInput, extra: ToolExtra): Promise<ToolResult> {
  const { rt, principal } = ctx;
  const { op } = input;
  const id = operationId(op);
  const policy = policyFor(id);
  assertAllowed(ctx, op, policy);

  const files = input.arquivos ?? [];
  if (files.length > MAX_FILES_PER_CALL) {
    throw new AppError('validacao', `No máximo ${MAX_FILES_PER_CALL} arquivos por chamada.`, { service: 'servidor' });
  }
  const query = validateQuery(op, input.consulta, { allowUndocumented: input.aceitarNaoDocumentados === true });
  const undocumented = Object.keys(query).filter((name) => !op.q.some((q) => q.n === name));
  const plan = planBody(op, { corpo: input.corpo, formulario: input.formulario, arquivos: files });

  if (policy.exige_confirmacao) {
    // Identidade dos arquivos sem baixá-los/decodificá-los: URL ou hash do conteúdo informado.
    const fileIdentities = await Promise.all(
      files.map(async (file) => ({
        campo: file.campo,
        nome_arquivo: file.nome_arquivo ?? null,
        origem: file.url
          ? `url:${file.url.trim()}`
          : `sha256:${toHex(await sha256((file.conteudo_base64 ?? '').replace(/\s+/g, '')))}`,
      })),
    );
    const descriptor = {
      operacao: id,
      usuario: principal.name,
      consulta: query,
      corpo: plan.kind === 'json' ? plan.value : plan.kind === 'multipart' ? plan.fields : null,
      arquivos: fileIdentities,
    };
    if (!input.confirmacao) {
      const { token, expiresInSeconds } = await issueConfirmationToken(rt.config.confirmKey, descriptor, rt.clock.now());
      rt.log.info('legalmail_confirmacao_solicitada', { operacao: id, usuario: principal.name });
      return infoResult({
        status: 'confirmacao_necessaria',
        nada_foi_executado: true,
        operacao: id,
        resumo: op.s,
        o_que_sera_enviado: {
          consulta: query,
          corpo: descriptor.corpo,
          arquivos: fileIdentities.map((file) => ({ campo: file.campo, nome_arquivo: file.nome_arquivo })),
        },
        ...(policy.custo_padrao ? { custo_padrao: policy.custo_padrao } : {}),
        avisos: policy.avisos,
        token_confirmacao: token,
        expira_em_segundos: expiresInSeconds,
        instrucao:
          'NÃO prossiga por conta própria. Mostre ao usuário, em linguagem clara, exatamente o que será feito (operação, dados, custo e avisos acima) e peça a aprovação explícita dele. ' +
          'Somente depois do "sim" do usuário, chame legalmail_executar de novo com os MESMOS parâmetros e `confirmacao` = token_confirmacao. Qualquer alteração nos parâmetros invalida o token, e ele vale para uma única execução.',
      });
    }
    await verifyConfirmationToken(rt.config.confirmKey, input.confirmacao, descriptor, rt.clock.now());
    // Uso único: uma aprovação humana vale para UMA execução. O token é consumido antes do
    // envio — se a chamada falhar ou o resultado ficar incerto, é preciso confirmar de novo.
    const now = rt.clock.now();
    for (const [used, expiresAt] of rt.usedConfirmations) {
      if (expiresAt <= now) rt.usedConfirmations.delete(used);
    }
    const tokenId = input.confirmacao.trim();
    if (rt.usedConfirmations.has(tokenId)) {
      throw new AppError('validacao', 'Este token de confirmação já foi utilizado.', {
        service: 'servidor',
        hint:
          'Cada aprovação vale para uma única execução. Antes de qualquer nova tentativa, CONSULTE se a operação anterior já foi aplicada (ex.: legalmail_listar_protocolos ou o status da petição). ' +
          'Só se ela não tiver sido aplicada, gere um novo resumo (chamada sem `confirmacao`) e peça nova aprovação ao usuário.',
      });
    }
    rt.usedConfirmations.set(tokenId, now + CONFIRMATION_TTL_SECONDS * 1000 + 60_000);
    rt.log.info('legalmail_confirmacao_aceita', { operacao: id, usuario: principal.name });
  } else if (input.confirmacao) {
    throw new AppError('validacao', `${id} não usa confirmação; remova o campo \`confirmacao\`.`, { service: 'servidor' });
  }

  const prepared: PreparedFile[] = [];
  for (const file of files) prepared.push(await prepareFile(rt, file, extra.signal));

  const response = await legalmailRequest(rt, { op, query, body: plan, files: prepared, signal: extra.signal });

  const meta: Record<string, unknown> = { operacao: id, status_http: response.status };
  if (policy.custo_padrao) {
    meta['custo_padrao'] = `${policy.custo_padrao} — o preço vigente do workspace está no Painel da API do LegalMail.`;
  }
  if (response.rateLimit.remaining !== undefined) meta['requisicoes_restantes_no_minuto'] = response.rateLimit.remaining;
  if (undocumented.length > 0) {
    meta['parametros_nao_documentados'] = `${undocumented.join(', ')} — enviados sem validação; confira na resposta se a API realmente os aplicou.`;
  }
  if (response.bodySignalsError) {
    meta['atencao'] = 'O corpo da resposta indica ERRO ("status":"error") apesar do HTTP 2xx. Trate como falha e leia a mensagem.';
  }
  if (policy.classe !== 'leitura') {
    rt.log.info('legalmail_escrita', { operacao: id, usuario: principal.name, status: response.status });
  }

  const max = rt.config.maxResponseChars;
  switch (response.body.kind) {
    case 'json':
      return okResult(response.body.value, max, meta);
    case 'text':
      return okResult({ texto: response.body.value }, max, meta);
    case 'empty':
      return okResult({ sucesso: true }, max, meta);
    case 'binary': {
      const { bytes, contentType, filename } = response.body;
      const file: Record<string, unknown> = {
        arquivo_binario: true,
        tipo: contentType,
        nome: filename ?? null,
        tamanho_bytes: bytes.byteLength,
      };
      if (input.incluirBinario && bytes.byteLength <= MAX_INLINE_BINARY_BYTES) {
        let binary = '';
        for (const byte of bytes) binary += String.fromCharCode(byte);
        file['conteudo_base64'] = btoa(binary);
        return { content: [{ type: 'text', text: JSON.stringify({ dados: file, meta }) }] };
      }
      file['conteudo'] = input.incluirBinario
        ? `omitido: o arquivo passa de ${MAX_INLINE_BINARY_BYTES / 1024} KB. Baixe-o diretamente pela plataforma LegalMail.`
        : 'omitido: use `incluir_binario_base64: true` para receber arquivos de até 200 KB, ou baixe pela plataforma LegalMail.';
      return okResult(file, max, meta);
    }
  }
}

// ---------------------------------------------------------------------------
// Atalhos gerados do catálogo
// ---------------------------------------------------------------------------

interface Shortcut {
  name: string;
  title: string;
  operationId: string;
  /** Texto próprio, em linguagem do dia a dia, que antecede o resumo oficial. */
  lead: string;
}

export const SHORTCUTS: readonly Shortcut[] = [
  {
    name: 'legalmail_saldo',
    title: 'LegalMail: saldo de créditos da API',
    operationId: 'GET /api/v1/balance',
    lead: 'Consulta o saldo de créditos da API do LegalMail, a validade e o consumo recente. Gratuito. Também serve para confirmar que a chave de API responde.',
  },
  {
    name: 'legalmail_listar_processos',
    title: 'LegalMail: listar processos do workspace',
    operationId: 'GET /api/v1/lawsuit/all',
    lead: 'Lista os processos cadastrados no workspace do LegalMail (paginado). Gratuito.',
  },
  {
    name: 'legalmail_buscar_processos',
    title: 'LegalMail: buscar processos com filtros',
    operationId: 'GET /api/v1/lawsuit/search',
    lead: 'Busca processos do workspace com filtros (tribunal, partes, datas, valor etc.). COBRADO por requisição — peça páginas cheias e evite repetir a mesma busca.',
  },
  {
    name: 'legalmail_detalhar_processo',
    title: 'LegalMail: dados de um processo',
    operationId: 'GET /api/v1/lawsuit/detail',
    lead: 'Devolve os dados de um processo, por `numero_processo` OU `idprocessos` (informe apenas um). COBRADO por requisição.',
  },
  {
    name: 'legalmail_listar_autos',
    title: 'LegalMail: autos (movimentações e documentos) do processo',
    operationId: 'GET /api/v1/lawsuit/case-files',
    lead: 'Lista os autos de um processo: movimentações e documentos já capturados.',
  },
  {
    name: 'legalmail_listar_intimacoes',
    title: 'LegalMail: intimações capturadas',
    operationId: 'GET /api/v1/notices',
    lead: 'Lista as intimações capturadas pelos robôs do LegalMail, com filtros por período, tribunal, prazo etc. COBRADO por requisição (por página).',
  },
  {
    name: 'legalmail_listar_protocolos',
    title: 'LegalMail: protocolos (petições enviadas)',
    operationId: 'GET /api/v1/filings',
    lead: 'Lista os protocolos do workspace (petições enviadas pelo LegalMail) e o status de cada um. Para acompanhar mudanças, prefira o filtro `atualizado_desde`.',
  },
];

function shortcutShape(op: OperationIndex): z.ZodRawShape {
  const shape: Record<string, z.ZodType> = {};
  for (const param of op.q) {
    if (param.dep) continue; // apelidos históricos continuam aceitos em legalmail_consultar
    let schema: z.ZodType =
      param.ty === 'integer'
        ? z.coerce.number().int()
        : param.ty === 'number'
          ? z.coerce.number()
          : z.string().trim().min(1).max(500);
    const parts = [param.d ?? param.n];
    if (param.f === 'date') parts.push('Formato AAAA-MM-DD.');
    if (param.e) parts.push(`Valores aceitos: ${param.e.join(' | ')}.`);
    schema = schema.describe(parts.join(' '));
    shape[param.n] = param.r ? schema : schema.optional();
  }
  return shape;
}

function shortDescription(id: string): string {
  const description = operationDetails(id)?.['description'];
  if (typeof description !== 'string') return '';
  const flat = description.replace(/\s+/g, ' ').trim();
  return flat.length <= 500 ? flat : `${flat.slice(0, 499).trimEnd()}…`;
}

interface BuiltShortcut {
  shortcut: Shortcut;
  op: OperationIndex;
  shape: z.ZodRawShape;
  description: string;
}

let builtShortcuts: BuiltShortcut[] | undefined;

function shortcuts(): BuiltShortcut[] {
  if (!builtShortcuts) {
    const byId = new Map(allOperations().map((op) => [operationId(op), op]));
    builtShortcuts = [];
    for (const shortcut of SHORTCUTS) {
      const op = byId.get(shortcut.operationId);
      if (!op) continue; // rota removida da API: o atalho some, o servidor continua de pé
      const policy = policyFor(shortcut.operationId);
      const cost = policy.custo_padrao ? ` Custo padrão: ${policy.custo_padrao}.` : '';
      const official = shortDescription(shortcut.operationId);
      builtShortcuts.push({
        shortcut,
        op,
        shape: shortcutShape(op),
        description: `${shortcut.lead}${cost}${official ? ` Documentação oficial: ${official}` : ''}`,
      });
    }
  }
  return builtShortcuts;
}

// ---------------------------------------------------------------------------
// Registro
// ---------------------------------------------------------------------------

const pathField = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .describe('Caminho do endpoint, ex.: /api/v1/lawsuit/detail (o prefixo /api/v1 é opcional). Sem domínio e sem query string.');

const queryField = z
  .record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
  .optional()
  .describe('Parâmetros de query string do endpoint (sem `api_key`, que o servidor injeta).');

const bodyField = z.record(z.string(), z.unknown()).optional().describe('Corpo JSON da requisição, conforme a documentação do endpoint.');

const undocumentedField = z
  .boolean()
  .optional()
  .describe(
    'Por padrão, parâmetros de `consulta` que não constam na documentação são recusados. Use true apenas quando a descrição oficial do endpoint citar o parâmetro mesmo sem listá-lo.',
  );

function compactOperation(op: OperationIndex): Record<string, unknown> {
  const policy = policyFor(operationId(op));
  const entry: Record<string, unknown> = {
    metodo: op.m,
    caminho: op.p,
    resumo: op.s,
    tags: op.t,
    classe: policy.classe,
  };
  const required = op.q.filter((q) => q.r).map((q) => q.n);
  if (required.length > 0) entry['consulta_obrigatoria'] = required;
  if (policy.exige_confirmacao) entry['exige_confirmacao'] = true;
  if (policy.custo_padrao) entry['custo_padrao'] = policy.custo_padrao;
  return entry;
}

export function registerLegalmailTools(server: McpServer, ctx: ToolContext): void {
  const { rt } = ctx;
  if (!rt.config.legalmail) return;
  const max = rt.config.maxResponseChars;

  for (const built of shortcuts()) {
    registerTool(server, ctx, {
      name: built.shortcut.name,
      title: built.shortcut.title,
      description: built.description,
      shape: built.shape,
      minRole: 'leitura',
      annotations: READ_ONLY,
      handler: async (args, toolCtx, extra) =>
        execute(toolCtx, { op: built.op, consulta: args as Record<string, unknown> }, extra),
    });
  }

  registerTool(server, ctx, {
    name: 'legalmail_buscar_endpoints',
    title: 'LegalMail: buscar operações da API',
    description:
      'Localiza operações da API do LegalMail por palavras-chave (em português ou pelo caminho), tag e/ou método. Sem `termo`, lista as tags disponíveis. ' +
      'Use antes de legalmail_consultar/legalmail_executar quando não souber o endpoint exato. Não consome créditos nem chama a API.',
    shape: {
      termo: z.string().trim().max(120).optional().describe('Palavras-chave, ex.: "anexos petição", "tarefas", "intimações", "partes".'),
      tag: z.string().trim().max(60).optional().describe('Filtra por tag (ex.: Lawsuits, Pleadings, Complaints, Tasks, Notes, Parties, Filings).'),
      metodo: z.enum(['GET', 'POST', 'PUT', 'DELETE']).optional().describe('Filtra por método HTTP.'),
      limite: z.coerce.number().int().min(1).max(150).optional().describe('Máximo de resultados (padrão 20).'),
    },
    minRole: 'leitura',
    annotations: { ...READ_ONLY, openWorldHint: false },
    handler: async (args) => {
      if (!args.termo && !args.tag && !args.metodo) {
        return okResult(
          {
            total_de_operacoes: allOperations().length,
            tags: tagSummary(),
            dica: 'Informe `termo` e/ou `tag` para listar as operações.',
          },
          max,
          { catalogo: { versao: CATALOG_META.spec_version, gerado_em: CATALOG_META.generated_at } },
        );
      }
      const found = searchOperations({ termo: args.termo, tag: args.tag, metodo: args.metodo, limite: args.limite ?? 20 });
      return okResult(found.map(compactOperation), max, {
        encontrados: found.length,
        proximo_passo: 'Use legalmail_descrever_endpoint (metodo + caminho) para ver parâmetros, corpo e regras antes de chamar.',
      });
    },
  });

  registerTool(server, ctx, {
    name: 'legalmail_descrever_endpoint',
    title: 'LegalMail: documentação de uma operação',
    description:
      'Devolve a documentação oficial completa de uma operação da API do LegalMail: descrição, parâmetros de consulta, corpo esperado, respostas, custo, nível de acesso e avisos. ' +
      'LEIA antes de executar qualquer operação que você ainda não usou nesta conversa — muitos fluxos (petição inicial, intermediária, importação, anexos) têm ordem e regras específicas. Não chama a API.',
    shape: {
      metodo: z.enum(['GET', 'POST', 'PUT', 'DELETE']).describe('Método HTTP da operação.'),
      caminho: pathField,
    },
    minRole: 'leitura',
    annotations: { ...READ_ONLY, openWorldHint: false },
    handler: async (args) => {
      const op = requireOperation(args.metodo, args.caminho);
      const id = operationId(op);
      const details = operationDetails(id) ?? {};
      return okResult(
        {
          operacao: id,
          resumo: op.s,
          tags: op.t,
          politica_de_acesso: policySummary(policyFor(id)),
          descricao: details['description'] ?? '',
          parametros_de_consulta: details['parameters'] ?? [],
          corpo: details['requestBody'] ?? null,
          respostas: details['responses'] ?? {},
          resposta_e_arquivo: op.bin === true,
        },
        Math.max(max, 50_000),
        { catalogo: { fonte: CATALOG_META.source, versao: CATALOG_META.spec_version, gerado_em: CATALOG_META.generated_at } },
      );
    },
  });

  registerTool(server, ctx, {
    name: 'legalmail_consultar',
    title: 'LegalMail: executar uma consulta (leitura)',
    description:
      'Executa qualquer operação de LEITURA da API do LegalMail (todos os GET e os POST que apenas consultam, como /complaintsandpleadings/status). ' +
      'Os parâmetros são validados contra a documentação oficial antes do envio. Algumas consultas são cobradas — o custo aparece em legalmail_descrever_endpoint e em `meta.custo_padrao`. ' +
      'Não use em laço para acompanhar status (polling): há limite de requisições e bloqueio progressivo do workspace.',
    shape: {
      caminho: pathField,
      metodo: z.enum(['GET', 'POST']).optional().describe('Padrão GET. Use POST só para as consultas que a documentação define como POST.'),
      consulta: queryField,
      corpo: bodyField,
      incluir_binario_base64: z
        .boolean()
        .optional()
        .describe('Para endpoints que devolvem arquivo (PDF/DOCX): true inclui o conteúdo em base64 quando tiver até 200 KB.'),
      aceitar_parametros_nao_documentados: undocumentedField,
    },
    minRole: 'leitura',
    annotations: READ_ONLY,
    handler: async (args, toolCtx, extra) => {
      const op = requireOperation(args.metodo ?? 'GET', args.caminho);
      const id = operationId(op);
      const policy = policyFor(id);
      if (policy.classe !== 'leitura' && policy.classe !== 'bloqueada') {
        throw new AppError('validacao', `${id} altera dados e não pode ser chamada por legalmail_consultar.`, {
          service: 'servidor',
          hint: 'Use legalmail_executar para operações de escrita.',
        });
      }
      return execute(
        toolCtx,
        {
          op,
          consulta: args.consulta,
          corpo: args.corpo,
          incluirBinario: args.incluir_binario_base64,
          aceitarNaoDocumentados: args.aceitar_parametros_nao_documentados,
        },
        extra,
      );
    },
  });

  registerTool(server, ctx, {
    name: 'legalmail_executar',
    title: 'LegalMail: executar uma operação de escrita',
    description:
      'Executa uma operação de ESCRITA da API do LegalMail (POST/PUT/DELETE): criar/alterar petições, partes, notas, tarefas, importar processos, enviar arquivos, protocolar etc. ' +
      'ATENÇÃO: não existe ambiente de teste — toda chamada altera o workspace de PRODUÇÃO do escritório. Leia a documentação com legalmail_descrever_endpoint antes. ' +
      'Operações sensíveis (protocolar petição, cancelar protocolo, excluir, criar usuário, operações cobradas) funcionam em DUAS ETAPAS: a primeira chamada não executa nada e devolve um resumo com `token_confirmacao`; ' +
      'mostre o resumo ao usuário e só reenvie com `confirmacao` depois da aprovação explícita dele. ' +
      'Depois de um erro de rede ou tempo esgotado, NUNCA repita a escrita sem antes consultar se ela já foi aplicada.',
    shape: {
      metodo: z.enum(['POST', 'PUT', 'DELETE']).describe('Método HTTP da operação.'),
      caminho: pathField,
      consulta: queryField,
      corpo: bodyField,
      formulario: z
        .record(z.string(), z.unknown())
        .optional()
        .describe('Campos de texto para endpoints multipart (os que recebem arquivos).'),
      arquivos: z
        .array(
          z.strictObject({
            campo: z.string().trim().min(1).max(60).describe('Nome do campo de arquivo na documentação (ex.: file, arquivos, arquivo, pjc).'),
            nome_arquivo: z.string().trim().min(1).max(200).optional().describe('Nome do arquivo com extensão (ex.: peticao.pdf). Obrigatório com base64.'),
            conteudo_base64: z.string().optional().describe('Conteúdo do arquivo em base64. Informe isto OU `url`.'),
            url: z.string().trim().max(2000).optional().describe('URL https pública de download direto do arquivo. Informe isto OU `conteudo_base64`.'),
            tipo_mime: z.string().trim().max(100).optional().describe('Tipo MIME; por padrão é deduzido da extensão.'),
          }),
        )
        .max(MAX_FILES_PER_CALL)
        .optional()
        .describe('Arquivos a enviar (somente endpoints multipart).'),
      confirmacao: z
        .string()
        .trim()
        .min(1)
        .max(200)
        .optional()
        .describe('token_confirmacao devolvido na primeira etapa, enviado somente após a aprovação explícita do usuário.'),
      aceitar_parametros_nao_documentados: undocumentedField,
    },
    minRole: 'operador',
    annotations: WRITE_DESTRUCTIVE,
    handler: async (args, toolCtx, extra) => {
      const op = requireOperation(args.metodo, args.caminho);
      const id = operationId(op);
      if (policyFor(id).classe === 'leitura') {
        throw new AppError('validacao', `${id} é uma consulta.`, {
          service: 'servidor',
          hint: 'Use legalmail_consultar para operações de leitura.',
        });
      }
      return execute(
        toolCtx,
        {
          op,
          consulta: args.consulta,
          corpo: args.corpo,
          formulario: args.formulario,
          arquivos: args.arquivos,
          confirmacao: args.confirmacao,
          aceitarNaoDocumentados: args.aceitar_parametros_nao_documentados,
        },
        extra,
      );
    },
  });
}
