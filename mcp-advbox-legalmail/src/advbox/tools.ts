/**
 * Ferramentas MCP do ADVBOX.
 *
 * Os nomes dos campos são os mesmos da API do ADVBOX (ex.: process_number, users_id),
 * para que não exista camada de tradução onde um campo possa se perder.
 * Datas entram como AAAA-MM-DD e são convertidas para o formato que cada rota exige.
 */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { normalizeCompetence, normalizeDate, normalizeTime } from '../core/dates.js';
import { AppError } from '../core/errors.js';
import { fitData, fittedResult, okResult } from '../core/result.js';
import type { Runtime } from '../core/runtime.js';
import { READ_ONLY, WRITE_ADDITIVE, registerTool, type ToolContext } from '../core/tools.js';
import { advboxRequest, type QueryValue } from './client.js';
import { registerPublicationTools } from './publications.js';

const SETTINGS_CACHE_KEY = 'advbox:settings';
const SETTINGS_TTL_MS = 5 * 60_000;

// ---------------------------------------------------------------------------
// Blocos de esquema reutilizados
// ---------------------------------------------------------------------------

const id = (what: string) => z.coerce.number().int().positive().describe(what);
const text = (what: string, max = 500) => z.string().trim().min(1).max(max).describe(what);
const dateIn = (what: string) =>
  z.string().trim().min(8).max(10).describe(`${what} Formato AAAA-MM-DD (DD/MM/AAAA também é aceito).`);

const limitField = (max: number) =>
  z.coerce
    .number()
    .int()
    .min(1)
    .max(max)
    .optional()
    .describe(`Quantidade de itens por página (1 a ${max}). Padrão: 20.`);
const offsetField = z.coerce
  .number()
  .int()
  .min(0)
  .optional()
  .describe('Quantos itens pular (paginação). Padrão: 0.');

const extras = z
  .record(z.string(), z.unknown())
  .optional()
  .describe(
    'Campos adicionais aceitos pela API do ADVBOX que não têm parâmetro próprio aqui. São enviados como estão; os parâmetros nomeados têm precedência.',
  );

const DEFAULT_LIMIT = 20;

// ---------------------------------------------------------------------------
// Utilidades
// ---------------------------------------------------------------------------

function listOf(data: unknown): unknown[] | undefined {
  if (Array.isArray(data)) return data;
  if (data !== null && typeof data === 'object') {
    const inner = (data as Record<string, unknown>)['data'];
    if (Array.isArray(inner)) return inner;
  }
  return undefined;
}

/**
 * Metadados de paginação calculados sobre o que foi REALMENTE devolvido: se a resposta
 * foi cortada por tamanho, o próximo offset continua do último item entregue, para
 * nenhum registro ser pulado.
 */
function pageMeta(returned: unknown, limit: number, offset: number, truncated: boolean): Record<string, unknown> {
  const meta: Record<string, unknown> = { limit, offset };
  const items = listOf(returned);
  if (items) {
    // A API informa o total de registros do filtro em `totalCount`.
    const total =
      returned !== null && typeof returned === 'object' && !Array.isArray(returned)
        ? (returned as Record<string, unknown>)['totalCount']
        : undefined;
    const more = typeof total === 'number' ? offset + items.length < total : truncated || items.length >= limit;
    meta['itens_nesta_pagina'] = items.length;
    if (typeof total === 'number') meta['total'] = total;
    meta['pode_haver_mais'] = more;
    if (more) meta['proximo_offset'] = offset + items.length;
  }
  return meta;
}

const FORBIDDEN_KEYS = /^_method$/i;

/** Recusa chaves que mudariam o método HTTP da requisição no servidor de destino. */
function assertNoOverride(record: Record<string, unknown> | undefined, where: string): void {
  for (const key of Object.keys(record ?? {})) {
    if (FORBIDDEN_KEYS.test(key.trim())) {
      throw new AppError('validacao', `A chave \`${key}\` não é permitida em \`${where}\`.`, {
        service: 'servidor',
        hint: 'O método HTTP é definido pela ferramenta e não pode ser sobrescrito.',
      });
    }
  }
}

/** Corpo final: campos adicionais primeiro, parâmetros nomeados (quando informados) por cima. */
function mergeBody(extra: Record<string, unknown> | undefined, named: Record<string, unknown>): Record<string, unknown> {
  assertNoOverride(extra, 'campos_adicionais');
  return { ...(extra ?? {}), ...compact(named) };
}

/** Remove chaves sem valor para não enviar filtros vazios. */
function compact<T extends Record<string, unknown>>(record: T): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    if (value !== undefined) out[key] = value;
  }
  return out;
}

function optionalDate(value: string | undefined, field: string, format: 'iso' | 'br'): string | undefined {
  return value === undefined ? undefined : normalizeDate(value, field, format);
}

/** Intervalos de data que a API exige em par (início e fim juntos). */
function requirePair(start: string | undefined, end: string | undefined, startName: string, endName: string): void {
  if ((start === undefined) !== (end === undefined)) {
    throw new AppError('validacao', `\`${startName}\` e \`${endName}\` devem ser informados juntos.`, {
      service: 'servidor',
    });
  }
}

async function list(
  rt: Runtime,
  path: string,
  query: Record<string, QueryValue>,
  limit: number | undefined,
  offset: number | undefined,
  signal: AbortSignal | undefined,
) {
  const effectiveLimit = limit ?? DEFAULT_LIMIT;
  const effectiveOffset = offset ?? 0;
  const response = await advboxRequest(rt, {
    method: 'GET',
    path,
    query: { ...query, limit: effectiveLimit, offset: effectiveOffset },
    signal,
  });
  const fitted = fitData(response.data, rt.config.maxResponseChars);
  return fittedResult(fitted, pageMeta(fitted.dados, effectiveLimit, effectiveOffset, fitted.truncado !== undefined));
}

// ---------------------------------------------------------------------------
// Registro
// ---------------------------------------------------------------------------

export function registerAdvboxTools(server: McpServer, ctx: ToolContext): void {
  const { rt } = ctx;
  if (!rt.config.advbox) return;
  const max = rt.config.maxResponseChars;

  // --- Configurações -------------------------------------------------------
  registerTool(server, ctx, {
    name: 'advbox_configuracoes',
    title: 'ADVBOX: configurações e IDs da conta',
    description:
      'Devolve as configurações da conta ADVBOX: usuários (users), origens de clientes (origins), tipos de tarefa (tasks), etapas/fases (stages), tipos de processo (lawsuit_types) e dados financeiros (financial: banks, categories, cost_centers, departments). ' +
      'USE PRIMEIRO sempre que precisar de um ID para criar ou filtrar algo (users_id, stages_id, type_lawsuits_id, customers_origins_id, tasks_id, categories_id, debit_account, cost_centers_id). ' +
      'O resultado fica em cache por 5 minutos; use `secoes` para trazer só as partes necessárias.',
    shape: {
      secoes: z
        .array(z.string().trim().min(1).max(60))
        .max(20)
        .optional()
        .describe('Chaves de primeiro nível a devolver (ex.: ["users","stages"]). Sem isso, devolve tudo.'),
      atualizar: z.boolean().optional().describe('true ignora o cache e consulta o ADVBOX novamente.'),
    },
    minRole: 'leitura',
    annotations: READ_ONLY,
    handler: async (args, _ctx, extra) => {
      const now = rt.clock.now();
      const cached = rt.cache.get(SETTINGS_CACHE_KEY);
      let data: unknown;
      let fromCache = false;
      if (!args.atualizar && cached && cached.expiresAt > now) {
        data = cached.value;
        fromCache = true;
      } else {
        data = (await advboxRequest(rt, { method: 'GET', path: '/settings', signal: extra.signal })).data;
        rt.cache.set(SETTINGS_CACHE_KEY, { value: data, expiresAt: now + SETTINGS_TTL_MS });
      }
      const meta: Record<string, unknown> = { origem: fromCache ? 'cache' : 'advbox' };
      if (args.secoes && data !== null && typeof data === 'object' && !Array.isArray(data)) {
        const record = data as Record<string, unknown>;
        const available = Object.keys(record);
        const missing = args.secoes.filter((section) => !(section in record));
        if (missing.length > 0) {
          throw new AppError('validacao', `Seção inexistente nas configurações: ${missing.join(', ')}.`, {
            service: 'servidor',
            details: { secoes_disponiveis: available },
          });
        }
        data = Object.fromEntries(args.secoes.map((section) => [section, record[section]]));
        meta['secoes_disponiveis'] = available;
      }
      return okResult(data, max, meta);
    },
  });

  // --- Clientes ------------------------------------------------------------
  registerTool(server, ctx, {
    name: 'advbox_listar_clientes',
    title: 'ADVBOX: listar/buscar clientes',
    description:
      'Lista clientes (contatos) do ADVBOX com filtros opcionais. Busque por `name` (nome ou parte dele), `identification` (CPF/CNPJ), `phone`, `email` etc. Resultado paginado por `limit`/`offset`.',
    shape: {
      name: text('Nome ou parte do nome do cliente.', 200).optional(),
      identification: text('CPF ou CNPJ do cliente.', 30).optional(),
      document: text('Número do documento de registro (RG etc.).', 40).optional(),
      phone: text('Telefone (ex.: 48991234567).', 30).optional(),
      email: text('E-mail do cliente.', 200).optional(),
      city: text('Cidade.', 120).optional(),
      state: text('Estado (UF).', 40).optional(),
      occupation: text('Profissão.', 120).optional(),
      birthdays: z.boolean().optional().describe('true filtra aniversariantes do mês atual.'),
      created_start: dateIn('Criados a partir desta data.').optional(),
      created_end: dateIn('Criados até esta data.').optional(),
      limit: limitField(1000),
      offset: offsetField,
    },
    minRole: 'leitura',
    annotations: READ_ONLY,
    handler: async (args, _ctx, extra) =>
      list(
        rt,
        '/customers',
        {
          name: args.name,
          identification: args.identification,
          document: args.document,
          phone: args.phone,
          email: args.email,
          city: args.city,
          state: args.state,
          occupation: args.occupation,
          birthdays: args.birthdays === true ? true : undefined,
          created_start: optionalDate(args.created_start, 'created_start', 'iso'),
          created_end: optionalDate(args.created_end, 'created_end', 'iso'),
        },
        args.limit,
        args.offset,
        extra.signal,
      ),
  });

  registerTool(server, ctx, {
    name: 'advbox_obter_cliente',
    title: 'ADVBOX: obter cliente por ID',
    description: 'Devolve os dados completos de um cliente do ADVBOX pelo ID.',
    shape: { id: id('ID do cliente no ADVBOX.') },
    minRole: 'leitura',
    annotations: READ_ONLY,
    handler: async (args, _ctx, extra) =>
      okResult((await advboxRequest(rt, { method: 'GET', path: `/customers/${args.id}`, signal: extra.signal })).data, max),
  });

  registerTool(server, ctx, {
    name: 'advbox_listar_aniversariantes',
    title: 'ADVBOX: aniversariantes do mês',
    description: 'Lista os clientes que fazem aniversário no mês atual.',
    shape: { limit: limitField(100), offset: offsetField },
    minRole: 'leitura',
    annotations: READ_ONLY,
    handler: async (args, _ctx, extra) => list(rt, '/customers/birthdays', {}, args.limit, args.offset, extra.signal),
  });

  registerTool(server, ctx, {
    name: 'advbox_criar_cliente',
    title: 'ADVBOX: criar cliente',
    description:
      'Cadastra um novo cliente no ADVBOX. Obrigatórios: `name`, `users_id` (responsável) e `customers_origins_id` (origem) — obtenha os IDs em advbox_configuracoes (users e origins). ' +
      'Antes de criar, busque com advbox_listar_clientes (por CPF/CNPJ ou nome) para não duplicar o cadastro.',
    shape: {
      name: text('Nome completo do cliente.', 200),
      users_id: id('ID do usuário responsável (advbox_configuracoes → users).'),
      customers_origins_id: id('ID da origem do cliente (advbox_configuracoes → origins).'),
      identification: text('CPF ou CNPJ.', 30).optional(),
      document: text('Documento de registro (RG etc.).', 40).optional(),
      email: z.string().trim().email().max(200).optional().describe('E-mail.'),
      phone: text('Telefone fixo.', 30).optional(),
      cellphone: text('Celular.', 30).optional(),
      birthdate: dateIn('Data de nascimento.').optional(),
      occupation: text('Profissão.', 120).optional(),
      postalcode: text('CEP (ex.: 99999-999).', 12).optional(),
      city: text('Cidade.', 120).optional(),
      state: text('Estado (UF).', 40).optional(),
      notes: text('Observações.', 5000).optional(),
      campos_adicionais: extras,
    },
    minRole: 'operador',
    annotations: WRITE_ADDITIVE,
    handler: async (args, _ctx, extra) => {
      const body = mergeBody(args.campos_adicionais, {
        name: args.name,
        users_id: args.users_id,
        customers_origins_id: args.customers_origins_id,
        identification: args.identification,
        document: args.document,
        email: args.email,
        phone: args.phone,
        cellphone: args.cellphone,
        birthdate: optionalDate(args.birthdate, 'birthdate', 'iso'),
        occupation: args.occupation,
        postalcode: args.postalcode,
        city: args.city,
        state: args.state,
        notes: args.notes,
      });
      return okResult((await advboxRequest(rt, { method: 'POST', path: '/customers', body, signal: extra.signal })).data, max);
    },
  });

  registerTool(server, ctx, {
    name: 'advbox_atualizar_cliente',
    title: 'ADVBOX: atualizar cliente',
    description:
      'Atualiza dados de um cliente existente no ADVBOX. Envie apenas os campos que devem mudar. Confirme as alterações com o usuário antes de enviar.',
    shape: {
      id: id('ID do cliente a atualizar.'),
      name: text('Nome completo.', 200).optional(),
      identification: text('CPF ou CNPJ.', 30).optional(),
      document: text('Documento de registro (RG etc.).', 40).optional(),
      email: z.string().trim().email().max(200).optional().describe('E-mail.'),
      phone: text('Telefone fixo.', 30).optional(),
      cellphone: text('Celular.', 30).optional(),
      birthdate: dateIn('Data de nascimento.').optional(),
      occupation: text('Profissão.', 120).optional(),
      postalcode: text('CEP.', 12).optional(),
      city: text('Cidade.', 120).optional(),
      state: text('Estado (UF).', 40).optional(),
      notes: text('Observações.', 5000).optional(),
      campos_adicionais: extras,
    },
    minRole: 'operador',
    annotations: { ...WRITE_ADDITIVE, idempotentHint: true },
    handler: async (args, _ctx, extra) => {
      const body = mergeBody(args.campos_adicionais, {
        name: args.name,
        identification: args.identification,
        document: args.document,
        email: args.email,
        phone: args.phone,
        cellphone: args.cellphone,
        birthdate: optionalDate(args.birthdate, 'birthdate', 'iso'),
        occupation: args.occupation,
        postalcode: args.postalcode,
        city: args.city,
        state: args.state,
        notes: args.notes,
      });
      if (Object.keys(body).length === 0) {
        throw new AppError('validacao', 'Informe ao menos um campo para atualizar.', { service: 'servidor' });
      }
      return okResult(
        (await advboxRequest(rt, { method: 'PUT', path: `/customers/${args.id}`, body, signal: extra.signal })).data,
        max,
      );
    },
  });

  // --- Processos -----------------------------------------------------------
  registerTool(server, ctx, {
    name: 'advbox_listar_processos',
    title: 'ADVBOX: listar/buscar processos',
    description:
      'Lista processos do ADVBOX com filtros opcionais: `process_number` (número do processo), `protocol_number`, `name` (nome/parte), `customer_id`, `group`, `type`, `responsible`, `stage` e `step`. Resultado paginado por `limit`/`offset`.',
    shape: {
      name: text('Nome do processo/cliente ou parte dele.', 200).optional(),
      process_number: text('Número do processo.', 60).optional(),
      protocol_number: text('Número de protocolo.', 60).optional(),
      customer_id: id('ID do cliente vinculado.').optional(),
      group: text('Grupo de processo (valor de `group` em lawsuit_types de advbox_configuracoes).', 120).optional(),
      type: text('Tipo de processo (nome ou ID, conforme advbox_configuracoes → lawsuit_types).', 120).optional(),
      responsible: text('Responsável (nome ou ID de usuário).', 120).optional(),
      stage: text('Etapa/fase (nome ou ID, conforme advbox_configuracoes → stages).', 120).optional(),
      step: text('Passo do funil (ex.: MARKETING, NEGOCIACAO, CONSULTORIA).', 60).optional(),
      limit: limitField(100),
      offset: offsetField,
    },
    minRole: 'leitura',
    annotations: READ_ONLY,
    handler: async (args, _ctx, extra) =>
      list(
        rt,
        '/lawsuits',
        {
          name: args.name,
          process_number: args.process_number,
          protocol_number: args.protocol_number,
          customer_id: args.customer_id,
          group: args.group,
          type: args.type,
          responsible: args.responsible,
          stage: args.stage,
          step: args.step,
        },
        args.limit,
        args.offset,
        extra.signal,
      ),
  });

  registerTool(server, ctx, {
    name: 'advbox_obter_processo',
    title: 'ADVBOX: obter processo por ID',
    description: 'Devolve os dados completos de um processo do ADVBOX pelo ID interno (não é o número CNJ; para buscar pelo número use advbox_listar_processos com `process_number`).',
    shape: { id: id('ID interno do processo no ADVBOX.') },
    minRole: 'leitura',
    annotations: READ_ONLY,
    handler: async (args, _ctx, extra) =>
      okResult((await advboxRequest(rt, { method: 'GET', path: `/lawsuits/${args.id}`, signal: extra.signal })).data, max),
  });

  registerTool(server, ctx, {
    name: 'advbox_criar_processo',
    title: 'ADVBOX: criar processo',
    description:
      'Cria um processo no ADVBOX. Obrigatórios: `users_id` (responsável), `customers_id` (lista de IDs de clientes), `stages_id` (etapa) e `type_lawsuits_id` (tipo) — IDs em advbox_configuracoes. ' +
      'Antes de criar, verifique com advbox_listar_processos se o número já não está cadastrado.',
    shape: {
      users_id: id('ID do usuário responsável.'),
      customers_id: z.array(id('ID de cliente.')).min(1).max(50).describe('IDs dos clientes vinculados ao processo.'),
      stages_id: id('ID da etapa/fase (advbox_configuracoes → stages).'),
      type_lawsuits_id: id('ID do tipo de processo (advbox_configuracoes → lawsuit_types).'),
      process_number: text('Número do processo.', 60).optional(),
      protocol_number: text('Número de protocolo.', 60).optional(),
      folder: text('Pasta.', 120).optional(),
      date: dateIn('Data do processo.').optional(),
      notes: text('Observações.', 5000).optional(),
      campos_adicionais: extras,
    },
    minRole: 'operador',
    annotations: WRITE_ADDITIVE,
    handler: async (args, _ctx, extra) => {
      const body = mergeBody(args.campos_adicionais, {
        users_id: args.users_id,
        customers_id: args.customers_id,
        stages_id: args.stages_id,
        type_lawsuits_id: args.type_lawsuits_id,
        process_number: args.process_number,
        protocol_number: args.protocol_number,
        folder: args.folder,
        date: optionalDate(args.date, 'date', 'br'),
        notes: args.notes,
      });
      return okResult((await advboxRequest(rt, { method: 'POST', path: '/lawsuits', body, signal: extra.signal })).data, max);
    },
  });

  registerTool(server, ctx, {
    name: 'advbox_atualizar_processo',
    title: 'ADVBOX: atualizar processo',
    description:
      'Atualiza campos de um processo existente no ADVBOX (ex.: mudar a etapa com `stages_id` ou o responsável com `users_id`). Envie apenas os campos que devem mudar.',
    shape: {
      id: id('ID interno do processo a atualizar.'),
      users_id: id('Novo usuário responsável.').optional(),
      stages_id: id('Nova etapa/fase.').optional(),
      type_lawsuits_id: id('Novo tipo de processo.').optional(),
      process_number: text('Número do processo.', 60).optional(),
      protocol_number: text('Número de protocolo.', 60).optional(),
      folder: text('Pasta.', 120).optional(),
      date: dateIn('Data do processo.').optional(),
      notes: text('Observações.', 5000).optional(),
      campos_adicionais: extras,
    },
    minRole: 'operador',
    annotations: { ...WRITE_ADDITIVE, idempotentHint: true },
    handler: async (args, _ctx, extra) => {
      const body = mergeBody(args.campos_adicionais, {
        users_id: args.users_id,
        stages_id: args.stages_id,
        type_lawsuits_id: args.type_lawsuits_id,
        process_number: args.process_number,
        protocol_number: args.protocol_number,
        folder: args.folder,
        date: optionalDate(args.date, 'date', 'br'),
        notes: args.notes,
      });
      if (Object.keys(body).length === 0) {
        throw new AppError('validacao', 'Informe ao menos um campo para atualizar.', { service: 'servidor' });
      }
      return okResult(
        (await advboxRequest(rt, { method: 'PUT', path: `/lawsuits/${args.id}`, body, signal: extra.signal })).data,
        max,
      );
    },
  });

  // --- Movimentações, publicações e histórico -------------------------------
  registerTool(server, ctx, {
    name: 'advbox_ultimas_movimentacoes',
    title: 'ADVBOX: últimas movimentações',
    description:
      'Lista as movimentações mais recentes dos processos da conta (visão geral do que andou). Aceita `filtros` como lawsuit_id e process_number. Para as movimentações de um processo específico use advbox_movimentacoes_processo; para intimações use advbox_novas_intimacoes.',
    shape: {
      limit: limitField(100),
      offset: offsetField,
      filtros: z
        .record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
        .optional()
        .describe('Filtros adicionais aceitos pela rota /last_movements do ADVBOX (enviados como query string).'),
    },
    minRole: 'leitura',
    annotations: READ_ONLY,
    handler: async (args, _ctx, extra) => {
      assertNoOverride(args.filtros, 'filtros');
      return list(rt, '/last_movements', { ...args.filtros }, args.limit, args.offset, extra.signal);
    },
  });

  registerTool(server, ctx, {
    name: 'advbox_movimentacoes_processo',
    title: 'ADVBOX: movimentações de um processo',
    description: 'Lista as movimentações (andamentos) de um processo do ADVBOX. `origin` filtra por origem: "tribunal" ou "manual".',
    shape: {
      lawsuit_id: id('ID interno do processo.'),
      origin: z.enum(['tribunal', 'manual']).optional().describe('Origem da movimentação.'),
    },
    minRole: 'leitura',
    annotations: READ_ONLY,
    handler: async (args, _ctx, extra) =>
      okResult(
        (
          await advboxRequest(rt, {
            method: 'GET',
            path: `/movements/${args.lawsuit_id}`,
            query: { origin: args.origin },
            signal: extra.signal,
          })
        ).data,
        max,
      ),
  });

  registerPublicationTools(server, ctx);

  registerTool(server, ctx, {
    name: 'advbox_historico_tarefas_processo',
    title: 'ADVBOX: histórico de tarefas de um processo',
    description: 'Devolve o histórico de tarefas de um processo do ADVBOX. `status` filtra: "all" (todas), "pending" (pendentes) ou "completed" (concluídas).',
    shape: {
      lawsuit_id: id('ID interno do processo.'),
      status: z.enum(['all', 'pending', 'completed']).optional().describe('Situação das tarefas.'),
    },
    minRole: 'leitura',
    annotations: READ_ONLY,
    handler: async (args, _ctx, extra) =>
      okResult(
        (
          await advboxRequest(rt, {
            method: 'GET',
            path: `/history/${args.lawsuit_id}`,
            query: { status: args.status },
            signal: extra.signal,
          })
        ).data,
        max,
      ),
  });

  registerTool(server, ctx, {
    name: 'advbox_criar_movimentacao',
    title: 'ADVBOX: registrar movimentação manual',
    description: 'Registra uma movimentação manual (andamento) em um processo do ADVBOX.',
    shape: {
      lawsuit_id: id('ID interno do processo.'),
      date: dateIn('Data da movimentação.'),
      description: text('Descrição da movimentação.', 5000),
    },
    minRole: 'operador',
    annotations: WRITE_ADDITIVE,
    handler: async (args, _ctx, extra) =>
      okResult(
        (
          await advboxRequest(rt, {
            method: 'POST',
            path: '/lawsuits/movement',
            body: {
              lawsuit_id: args.lawsuit_id,
              date: normalizeDate(args.date, 'date', 'br'),
              description: args.description,
            },
            signal: extra.signal,
          })
        ).data,
        max,
      ),
  });

  // --- Tarefas ---------------------------------------------------------------
  registerTool(server, ctx, {
    name: 'advbox_listar_tarefas',
    title: 'ADVBOX: listar tarefas',
    description:
      'Lista tarefas (compromissos/prazos) do ADVBOX. Filtros por período: data do compromisso (`date_start`/`date_end`), criação (`created_*`), prazo fatal (`deadline_*`) e conclusão (`completed_*`) — os pares created/deadline/completed devem vir juntos (início e fim). Também filtra por usuário, tipo de tarefa e processo.',
    shape: {
      date_start: dateIn('Compromissos a partir desta data.').optional(),
      date_end: dateIn('Compromissos até esta data.').optional(),
      created_start: dateIn('Criadas a partir de (use junto com created_end).').optional(),
      created_end: dateIn('Criadas até (use junto com created_start).').optional(),
      deadline_start: dateIn('Prazo fatal a partir de (use junto com deadline_end).').optional(),
      deadline_end: dateIn('Prazo fatal até (use junto com deadline_start).').optional(),
      completed_start: dateIn('Concluídas a partir de (use junto com completed_end).').optional(),
      completed_end: dateIn('Concluídas até (use junto com completed_start).').optional(),
      user_id: id('ID do usuário responsável pela tarefa.').optional(),
      user_name: text('Nome do usuário.', 120).optional(),
      task_id: id('ID do tipo de tarefa (advbox_configuracoes → tasks).').optional(),
      id: id('ID de uma tarefa específica.').optional(),
      lawsuit_id: id('ID interno do processo.').optional(),
      limit: limitField(100),
      offset: offsetField,
    },
    minRole: 'leitura',
    annotations: READ_ONLY,
    handler: async (args, _ctx, extra) => {
      requirePair(args.created_start, args.created_end, 'created_start', 'created_end');
      requirePair(args.deadline_start, args.deadline_end, 'deadline_start', 'deadline_end');
      requirePair(args.completed_start, args.completed_end, 'completed_start', 'completed_end');
      return list(
        rt,
        '/posts',
        {
          date_start: optionalDate(args.date_start, 'date_start', 'iso'),
          date_end: optionalDate(args.date_end, 'date_end', 'iso'),
          created_start: optionalDate(args.created_start, 'created_start', 'iso'),
          created_end: optionalDate(args.created_end, 'created_end', 'iso'),
          deadline_start: optionalDate(args.deadline_start, 'deadline_start', 'iso'),
          deadline_end: optionalDate(args.deadline_end, 'deadline_end', 'iso'),
          completed_start: optionalDate(args.completed_start, 'completed_start', 'iso'),
          completed_end: optionalDate(args.completed_end, 'completed_end', 'iso'),
          user_id: args.user_id,
          user_name: args.user_name,
          task_id: args.task_id,
          id: args.id,
          lawsuit_id: args.lawsuit_id,
        },
        args.limit,
        args.offset,
        extra.signal,
      );
    },
  });

  registerTool(server, ctx, {
    name: 'advbox_criar_tarefa',
    title: 'ADVBOX: criar tarefa',
    description:
      'Cria uma tarefa (compromisso/prazo) em um processo do ADVBOX. Obrigatórios: `from` (ID de quem cria), `guests` (IDs dos usuários responsáveis/convidados), `tasks_id` (tipo de tarefa), `lawsuits_id` (processo) e `start_date`. IDs de usuários e tipos de tarefa vêm de advbox_configuracoes (users e tasks). ' +
      'Para prazos processuais, preencha `date_deadline` (prazo fatal).',
    shape: {
      from: id('ID do usuário que está criando a tarefa.'),
      guests: z.array(id('ID de usuário.')).min(1).max(50).describe('IDs dos usuários responsáveis/convidados.'),
      tasks_id: id('ID do tipo de tarefa (advbox_configuracoes → tasks).'),
      lawsuits_id: id('ID interno do processo.'),
      start_date: dateIn('Data de início.'),
      start_time: z.string().trim().max(5).optional().describe('Hora de início, HH:MM (24h).'),
      end_date: dateIn('Data de término.').optional(),
      end_time: z.string().trim().max(5).optional().describe('Hora de término, HH:MM (24h).'),
      date_deadline: dateIn('Prazo fatal.').optional(),
      comments: text('Comentários/descrição da tarefa.', 5000).optional(),
      local: text('Local.', 300).optional(),
      urgent: z.boolean().optional().describe('Marcar como urgente.'),
      important: z.boolean().optional().describe('Marcar como importante.'),
      display_schedule: z.boolean().optional().describe('Exibir na agenda.'),
    },
    minRole: 'operador',
    annotations: WRITE_ADDITIVE,
    handler: async (args, _ctx, extra) => {
      const body = compact({
        from: args.from,
        guests: args.guests,
        tasks_id: args.tasks_id,
        lawsuits_id: args.lawsuits_id,
        start_date: normalizeDate(args.start_date, 'start_date', 'br'),
        start_time: args.start_time === undefined ? undefined : normalizeTime(args.start_time, 'start_time'),
        end_date: optionalDate(args.end_date, 'end_date', 'br'),
        end_time: args.end_time === undefined ? undefined : normalizeTime(args.end_time, 'end_time'),
        date_deadline: optionalDate(args.date_deadline, 'date_deadline', 'br'),
        comments: args.comments,
        local: args.local,
        // A API trata estes campos como marcadores: só são enviados quando verdadeiros.
        urgent: args.urgent === true ? true : undefined,
        important: args.important === true ? true : undefined,
        display_schedule: args.display_schedule === true ? true : undefined,
      });
      return okResult((await advboxRequest(rt, { method: 'POST', path: '/posts', body, signal: extra.signal })).data, max);
    },
  });

  // --- Financeiro --------------------------------------------------------------
  registerTool(server, ctx, {
    name: 'advbox_listar_transacoes',
    title: 'ADVBOX: listar lançamentos financeiros',
    description:
      'Lista lançamentos financeiros (receitas e despesas) do ADVBOX com filtros por processo, cliente, responsável, categoria, centro de custo e períodos (competência, criação, vencimento e pagamento). Resultado paginado por `limit`/`offset`.',
    shape: {
      process_number: text('Número do processo.', 60).optional(),
      protocol_number: text('Número de protocolo.', 60).optional(),
      lawsuit_id: id('ID interno do processo.').optional(),
      customer_name: text('Nome do cliente.', 200).optional(),
      customer_identification: text('CPF/CNPJ do cliente.', 30).optional(),
      responsible: text('Responsável (nome ou ID).', 120).optional(),
      category: text('Categoria financeira.', 120).optional(),
      cost_center: text('Centro de custo.', 120).optional(),
      debit_bank: text('Banco/conta de débito.', 120).optional(),
      description: text('Texto na descrição do lançamento.', 200).optional(),
      competence_start: dateIn('Competência a partir de.').optional(),
      competence_end: dateIn('Competência até.').optional(),
      created_start: dateIn('Criados a partir de.').optional(),
      created_end: dateIn('Criados até.').optional(),
      date_due_start: dateIn('Vencimento a partir de.').optional(),
      date_due_end: dateIn('Vencimento até.').optional(),
      date_payment_start: dateIn('Pagamento a partir de.').optional(),
      date_payment_end: dateIn('Pagamento até.').optional(),
      limit: limitField(100),
      offset: offsetField,
    },
    minRole: 'leitura',
    annotations: READ_ONLY,
    handler: async (args, _ctx, extra) =>
      list(
        rt,
        '/transactions',
        {
          process_number: args.process_number,
          protocol_number: args.protocol_number,
          lawsuit_id: args.lawsuit_id,
          customer_name: args.customer_name,
          customer_identification: args.customer_identification,
          responsible: args.responsible,
          category: args.category,
          cost_center: args.cost_center,
          debit_bank: args.debit_bank,
          description: args.description,
          competence_start: optionalDate(args.competence_start, 'competence_start', 'iso'),
          competence_end: optionalDate(args.competence_end, 'competence_end', 'iso'),
          created_start: optionalDate(args.created_start, 'created_start', 'iso'),
          created_end: optionalDate(args.created_end, 'created_end', 'iso'),
          date_due_start: optionalDate(args.date_due_start, 'date_due_start', 'iso'),
          date_due_end: optionalDate(args.date_due_end, 'date_due_end', 'iso'),
          date_payment_start: optionalDate(args.date_payment_start, 'date_payment_start', 'iso'),
          date_payment_end: optionalDate(args.date_payment_end, 'date_payment_end', 'iso'),
        },
        args.limit,
        args.offset,
        extra.signal,
      ),
  });

  registerTool(server, ctx, {
    name: 'advbox_obter_transacao',
    title: 'ADVBOX: obter lançamento financeiro por ID',
    description: 'Devolve os dados de um lançamento financeiro do ADVBOX pelo ID.',
    shape: { id: id('ID do lançamento.') },
    minRole: 'leitura',
    annotations: READ_ONLY,
    handler: async (args, _ctx, extra) =>
      okResult((await advboxRequest(rt, { method: 'GET', path: `/transactions/${args.id}`, signal: extra.signal })).data, max),
  });

  registerTool(server, ctx, {
    name: 'advbox_criar_transacao',
    title: 'ADVBOX: criar lançamento financeiro',
    description:
      'Cria um lançamento financeiro no ADVBOX. Obrigatórios: `entry_type` ("income" = receita, "expense" = despesa), `amount` (valor em reais, maior que zero), `date_due` (vencimento), `users_id`, `debit_account` (conta bancária), `categories_id` (categoria compatível com o tipo) e `cost_centers_id` — IDs em advbox_configuracoes (seção financeira). ' +
      'CONFIRME valor, tipo e vencimento com o usuário antes de lançar. `lawsuits_id` exige `customers_id`.',
    shape: {
      entry_type: z.enum(['income', 'expense']).describe('"income" = receita; "expense" = despesa.'),
      amount: z.coerce.number().positive().max(1_000_000_000).describe('Valor em reais (ex.: 1234.90).'),
      date_due: dateIn('Data de vencimento.'),
      users_id: id('ID do usuário responsável.'),
      debit_account: id('ID da conta bancária (advbox_configuracoes → financial.banks).'),
      categories_id: id('ID da categoria financeira (deve ser do mesmo tipo de entry_type).'),
      cost_centers_id: id('ID do centro de custo.'),
      customers_id: id('ID do cliente.').optional(),
      lawsuits_id: id('ID interno do processo (exige customers_id).').optional(),
      sectors_id: id('ID do setor/departamento.').optional(),
      description: text('Descrição do lançamento.', 500).optional(),
      date_payment: dateIn('Data de pagamento (não pode ser futura). Omitir deixa o lançamento pendente.').optional(),
    },
    minRole: 'operador',
    annotations: WRITE_ADDITIVE,
    handler: async (args, _ctx, extra) => {
      if (args.lawsuits_id !== undefined && args.customers_id === undefined) {
        throw new AppError('validacao', '`lawsuits_id` exige que `customers_id` também seja informado.', {
          service: 'servidor',
        });
      }
      const body = compact({
        entry_type: args.entry_type,
        amount: args.amount,
        date_due: normalizeDate(args.date_due, 'date_due', 'iso'),
        users_id: args.users_id,
        debit_account: args.debit_account,
        categories_id: args.categories_id,
        cost_centers_id: args.cost_centers_id,
        customers_id: args.customers_id,
        lawsuits_id: args.lawsuits_id,
        sectors_id: args.sectors_id,
        description: args.description,
        date_payment: optionalDate(args.date_payment, 'date_payment', 'iso'),
      });
      return okResult((await advboxRequest(rt, { method: 'POST', path: '/transactions', body, signal: extra.signal })).data, max);
    },
  });

  registerTool(server, ctx, {
    name: 'advbox_atualizar_transacao',
    title: 'ADVBOX: atualizar lançamento financeiro',
    description:
      'Atualiza um lançamento financeiro existente no ADVBOX. Envie apenas o que deve mudar. Para dar baixa, informe `date_payment`; para voltar a pendente, envie `date_payment: null`. Ao trocar `categories_id`, envie também `entry_type`. CONFIRME as alterações de valor com o usuário.',
    shape: {
      id: id('ID do lançamento a atualizar.'),
      entry_type: z.enum(['income', 'expense']).optional().describe('"income" = receita; "expense" = despesa.'),
      categories_id: id('Nova categoria (envie entry_type junto).').optional(),
      amount: z.coerce.number().positive().max(1_000_000_000).optional().describe('Novo valor em reais.'),
      date_due: dateIn('Novo vencimento.').optional(),
      date_payment: z
        .union([z.string().trim().min(8).max(10), z.null()])
        .optional()
        .describe('Data de pagamento (AAAA-MM-DD) ou null para marcar como pendente.'),
      description: text('Nova descrição.', 500).optional(),
      competence: z.string().trim().max(7).optional().describe('Competência, MM/AAAA (ex.: 05/2026).'),
    },
    minRole: 'operador',
    annotations: { ...WRITE_ADDITIVE, idempotentHint: true },
    handler: async (args, _ctx, extra) => {
      if (args.categories_id !== undefined && args.entry_type === undefined) {
        throw new AppError('validacao', 'Ao alterar `categories_id`, informe também `entry_type`.', { service: 'servidor' });
      }
      const body = compact({
        entry_type: args.entry_type,
        categories_id: args.categories_id,
        amount: args.amount,
        date_due: optionalDate(args.date_due, 'date_due', 'iso'),
        description: args.description,
        competence: args.competence === undefined ? undefined : normalizeCompetence(args.competence, 'competence'),
      });
      if (args.date_payment !== undefined) {
        body['date_payment'] = args.date_payment === null ? null : normalizeDate(args.date_payment, 'date_payment', 'iso');
      }
      if (Object.keys(body).length === 0) {
        throw new AppError('validacao', 'Informe ao menos um campo para atualizar.', { service: 'servidor' });
      }
      return okResult(
        (await advboxRequest(rt, { method: 'PUT', path: `/transactions/${args.id}`, body, signal: extra.signal })).data,
        max,
      );
    },
  });

  // --- Acesso genérico ---------------------------------------------------------
  const genericShape = {
    caminho: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .describe('Caminho relativo à API, começando com "/" (ex.: /transactions/123). Sem domínio e sem query string.'),
    consulta: z
      .record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
      .optional()
      .describe('Parâmetros de query string.'),
  };

  registerTool(server, ctx, {
    name: 'advbox_consulta_avancada',
    title: 'ADVBOX: consulta avançada (GET)',
    description:
      'Faz uma leitura (GET) em qualquer rota da API do ADVBOX que ainda não tenha ferramenta própria. Use somente quando as ferramentas específicas não atenderem.',
    shape: genericShape,
    minRole: 'leitura',
    annotations: READ_ONLY,
    handler: async (args, _ctx, extra) => {
      assertNoOverride(args.consulta, 'consulta');
      return okResult(
        (await advboxRequest(rt, { method: 'GET', path: args.caminho, query: args.consulta, signal: extra.signal })).data,
        max,
      );
    },
  });

  registerTool(server, ctx, {
    name: 'advbox_escrita_avancada',
    title: 'ADVBOX: escrita avançada (POST/PUT)',
    description:
      'Envia um POST ou PUT para qualquer rota da API do ADVBOX que ainda não tenha ferramenta própria. Use somente quando as ferramentas específicas não atenderem e depois de confirmar os dados com o usuário.',
    shape: {
      metodo: z.enum(['POST', 'PUT']).describe('Método HTTP.'),
      ...genericShape,
      corpo: z.record(z.string(), z.unknown()).optional().describe('Corpo JSON da requisição.'),
    },
    minRole: 'operador',
    annotations: WRITE_ADDITIVE,
    handler: async (args, _ctx, extra) => {
      assertNoOverride(args.consulta, 'consulta');
      assertNoOverride(args.corpo, 'corpo');
      return okResult(
        (
          await advboxRequest(rt, {
            method: args.metodo,
            path: args.caminho,
            query: args.consulta,
            body: args.corpo ?? {},
            signal: extra.signal,
          })
        ).data,
        max,
      );
    },
  });
}
