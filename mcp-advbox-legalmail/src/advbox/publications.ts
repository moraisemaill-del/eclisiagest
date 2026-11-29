/**
 * Intimações e publicações do ADVBOX (rota GET /publications).
 *
 * Contrato conferido contra a API real:
 *  - resposta: { offset, limit, totalCount, data[], query }, ordenada da mais recente
 *    para a mais antiga (id e received_at decrescentes);
 *  - filtros aplicados pela API: date_start/date_end (sobre a data de RECEBIMENTO,
 *    no máximo 31 dias quando não há processo), lawsuit_id, process_number, limit, offset;
 *  - `status` ("pending" | "completed") e os demais recortes NÃO são filtrados pela API:
 *    são aplicados aqui, depois da leitura;
 *  - a API é somente leitura para publicações (não há como marcar como concluída por ela).
 *
 * O ADVBOX recebe as publicações em lote, de madrugada. Por isso "observar intimações"
 * é ler o que chegou desde a última verificação — a ferramenta advbox_novas_intimacoes
 * faz isso com um cursor (último id visto) que quem chama guarda entre uma leitura e outra.
 */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { parseDate, toIsoDate } from '../core/dates.js';
import { AppError } from '../core/errors.js';
import { fitData, fittedResult } from '../core/result.js';
import type { Runtime } from '../core/runtime.js';
import { READ_ONLY, registerTool, type ToolContext } from '../core/tools.js';
import { advboxRequest, type QueryValue } from './client.js';

const PAGE_SIZE = 100;
const MAX_WINDOW_DAYS = 31;
/** Teto de páginas por chamada: protege o limite de requisições da API. */
const MAX_PAGES = 8;
const DEFAULT_EXCERPT_CHARS = 500;

type Raw = Record<string, unknown>;

export interface PublicationPage {
  items: Raw[];
  totalCount: number | undefined;
}

// ---------------------------------------------------------------------------
// Datas
// ---------------------------------------------------------------------------

/** Data de hoje no horário de Brasília (UTC−03:00, sem horário de verão), em AAAA-MM-DD. */
export function todayInBrasilia(nowMs: number): string {
  return new Date(nowMs - 3 * 3_600_000).toISOString().slice(0, 10);
}

export function addDays(isoDate: string, days: number): string {
  const [year, month, day] = isoDate.split('-').map(Number) as [number, number, number];
  return new Date(Date.UTC(year, month - 1, day + days)).toISOString().slice(0, 10);
}

/** Quantidade de dias do período, contando as duas pontas. */
export function inclusiveDays(startIso: string, endIso: string): number {
  return Math.round((Date.parse(`${endIso}T00:00:00Z`) - Date.parse(`${startIso}T00:00:00Z`)) / 86_400_000) + 1;
}

function requireIsoDate(value: string, field: string): string {
  const parts = parseDate(value);
  if (!parts) {
    throw new AppError('validacao', `Data inválida em \`${field}\`: "${value}".`, {
      service: 'servidor',
      hint: 'Use AAAA-MM-DD (ex.: 2026-03-15).',
    });
  }
  return toIsoDate(parts);
}

/** Interpreta `desde`: data (AAAA-MM-DD) ou data e hora (AAAA-MM-DD HH:MM[:SS]). */
export function parseSince(value: string): { date: string; timestamp: string | null } {
  const text = value.trim().replace('T', ' ');
  const match = /^(\S+)(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?)?$/.exec(text);
  if (!match || !match[1]) {
    throw new AppError('validacao', `Valor inválido em \`desde\`: "${value}".`, {
      service: 'servidor',
      hint: 'Use AAAA-MM-DD ou AAAA-MM-DD HH:MM:SS (horário de Brasília).',
    });
  }
  const date = requireIsoDate(match[1], 'desde');
  if (match[2] === undefined) return { date, timestamp: null };
  const hour = Number(match[2]);
  const minute = Number(match[3]);
  const second = Number(match[4] ?? '0');
  if (hour > 23 || minute > 59 || second > 59) {
    throw new AppError('validacao', `Horário inválido em \`desde\`: "${value}".`, { service: 'servidor' });
  }
  const pad = (n: number): string => String(n).padStart(2, '0');
  return { date, timestamp: `${date} ${pad(hour)}:${pad(minute)}:${pad(second)}` };
}

// ---------------------------------------------------------------------------
// Leitura e formatação
// ---------------------------------------------------------------------------

/** Aceita o número CNJ com ou sem máscara; 20 dígitos são formatados como NNNNNNN-DD.AAAA.J.TR.OOOO. */
export function normalizeProcessNumber(value: string): string {
  const text = value.trim();
  const digits = text.replace(/\D/g, '');
  if (digits.length === 20 && /^[\d.\-\s]+$/.test(text)) {
    return `${digits.slice(0, 7)}-${digits.slice(7, 9)}.${digits.slice(9, 13)}.${digits.slice(13, 14)}.${digits.slice(14, 16)}.${digits.slice(16)}`;
  }
  return text;
}

async function fetchPage(
  rt: Runtime,
  query: Record<string, QueryValue>,
  offset: number,
  limit: number,
  signal: AbortSignal | undefined,
): Promise<PublicationPage> {
  const response = await advboxRequest(rt, { method: 'GET', path: '/publications', query: { ...query, limit, offset }, signal });
  const body = response.data;
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw new AppError('resposta_invalida', 'O ADVBOX devolveu um formato inesperado para as publicações.', { service: 'advbox' });
  }
  const record = body as Raw;
  const data = record['data'];
  if (!Array.isArray(data)) {
    throw new AppError('resposta_invalida', 'O ADVBOX devolveu um formato inesperado para as publicações.', { service: 'advbox' });
  }
  const totalCount = typeof record['totalCount'] === 'number' ? record['totalCount'] : undefined;
  return { items: data.filter((item): item is Raw => item !== null && typeof item === 'object'), totalCount };
}

function str(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value : null;
}

function idOf(raw: Raw): number {
  const value = raw['id'];
  return typeof value === 'number' && Number.isFinite(value) ? value : Number(value) || 0;
}

export type TextMode = 'nenhum' | 'completo' | number;

/** Converte a publicação da API em um registro enxuto e em português para o modelo. */
export function compactPublication(raw: Raw, textMode: TextMode): Record<string, unknown> {
  const text = typeof raw['text'] === 'string' ? raw['text'] : '';
  const users = Array.isArray(raw['users']) ? (raw['users'] as Raw[]) : [];
  const lawsuitId = typeof raw['lawsuit_id'] === 'number' ? raw['lawsuit_id'] : null;
  const item: Record<string, unknown> = {
    id: idOf(raw),
    recebida_em: str(raw['received_at']),
    data_publicacao: str(raw['date']),
    numero_processo: str(raw['process_number']),
    processo_cadastrado: lawsuitId !== null,
    lawsuit_id: lawsuitId,
    tribunal: str(raw['court']),
    clientes: str(raw['customers']),
    nome_monitorado: str(raw['term']),
    inicio_do_prazo: str(raw['deadline_start']),
    fim_do_prazo: str(raw['deadline_end']),
    situacao: raw['status'] === 'completed' ? 'concluida' : raw['status'] === 'pending' ? 'pendente' : str(raw['status']),
    responsaveis: users.map((user) => ({ user_id: user['user_id'] ?? null, nome: user['name'] ?? null, concluiu: Boolean(user['completed']) })),
    link: str(raw['publication_url']),
  };
  if (textMode === 'completo') {
    item['texto'] = text;
  } else if (textMode !== 'nenhum') {
    const flat = text.replace(/\s+/g, ' ').trim();
    item['texto'] = flat.length <= textMode ? flat : `${flat.slice(0, textMode).trimEnd()}…`;
    if (flat.length > textMode) {
      item['texto_cortado'] = true;
      item['tamanho_do_texto'] = text.length;
    }
  }
  return item;
}

function fold(text: unknown): string {
  return String(text ?? '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase();
}

function tally(items: Raw[], key: (item: Raw) => string | null): Record<string, number> {
  const counts = new Map<string, number>();
  for (const item of items) {
    const label = key(item) ?? '(não informado)';
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  return Object.fromEntries([...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 15));
}

// ---------------------------------------------------------------------------
// Ferramentas
// ---------------------------------------------------------------------------

const dateField = (what: string) => z.string().trim().min(8).max(10).describe(`${what} Formato AAAA-MM-DD.`);

export function registerPublicationTools(server: McpServer, ctx: ToolContext): void {
  const { rt } = ctx;
  const max = rt.config.maxResponseChars;

  registerTool(server, ctx, {
    name: 'advbox_novas_intimacoes',
    title: 'ADVBOX: novas intimações (monitoramento)',
    description:
      'OBSERVA as intimações/publicações judiciais que chegaram ao ADVBOX. Devolve, da mais antiga para a mais recente, as que foram recebidas depois do ponto informado, com tribunal, número do processo, início do prazo, advogado monitorado, situação e um trecho do texto. ' +
      'Como usar para monitorar: na primeira vez chame sem `apos_id` (traz os últimos 3 dias); guarde o `cursor` devolvido e passe `desde` e `apos_id` dele na próxima chamada para receber só o que é novo. ' +
      'O ADVBOX recebe as publicações em lote, de madrugada; uma verificação por dia (de manhã) já vê tudo. Não chame em laço. ' +
      'Para TRATAR uma intimação: leia o texto completo com advbox_listar_publicacoes (`ids` + `texto: "completo"`); registre o prazo com advbox_criar_tarefa (`date_deadline`) no processo (`lawsuit_id`); ' +
      'se `processo_cadastrado` for false, procure o processo com advbox_listar_processos (`process_number`) e, se não existir, proponha o cadastro com advbox_criar_processo. ' +
      'A API do ADVBOX não permite marcar a publicação como concluída: isso é feito no próprio ADVBOX. Sempre confirme com o usuário antes de criar tarefas ou processos.',
    shape: {
      desde: z
        .string()
        .trim()
        .min(8)
        .max(19)
        .optional()
        .describe('Recebidas a partir de: AAAA-MM-DD ou AAAA-MM-DD HH:MM:SS (horário de Brasília). Padrão: 3 dias atrás. Máximo de 31 dias para trás.'),
      apos_id: z.coerce.number().int().min(0).optional().describe('Cursor: devolve só as publicações com id maior que este (use o `cursor.apos_id` da chamada anterior).'),
      situacao: z.enum(['todas', 'pendentes', 'concluidas']).optional().describe('Filtra pela situação no ADVBOX. Padrão: todas.'),
      tribunal: z.string().trim().min(1).max(40).optional().describe('Filtra pelo tribunal (ex.: TJRO, TRF1).'),
      nome_monitorado: z.string().trim().min(1).max(120).optional().describe('Filtra pelo advogado/nome monitorado (parte do nome).'),
      somente_sem_processo: z.boolean().optional().describe('true devolve só as publicações cujo processo NÃO está cadastrado no ADVBOX.'),
      tamanho_texto: z.coerce.number().int().min(0).max(4000).optional().describe('Caracteres do texto de cada intimação (0 = sem texto). Padrão: 500.'),
      limite: z.coerce.number().int().min(1).max(100).optional().describe('Máximo de intimações por chamada. Padrão: 40.'),
    },
    minRole: 'leitura',
    annotations: READ_ONLY,
    handler: async (args, _ctx, extra) => {
      const today = todayInBrasilia(rt.clock.now());
      const since = args.desde ? parseSince(args.desde) : { date: addDays(today, -3), timestamp: null };
      if (since.date > today) {
        throw new AppError('validacao', '`desde` não pode ser uma data futura.', { service: 'servidor' });
      }
      if (inclusiveDays(since.date, today) > MAX_WINDOW_DAYS) {
        throw new AppError('validacao', `\`desde\` pode voltar no máximo ${MAX_WINDOW_DAYS} dias (regra da API do ADVBOX).`, {
          service: 'servidor',
          hint: 'Para períodos antigos use advbox_listar_publicacoes, em blocos de até 31 dias.',
        });
      }
      const afterId = args.apos_id ?? 0;

      // Lê as páginas (mais recentes primeiro) até cobrir a janela ou alcançar o que já foi visto.
      const collected: Raw[] = [];
      let totalCount: number | undefined;
      let complete = false;
      for (let page = 0; page < MAX_PAGES; page += 1) {
        const result = await fetchPage(rt, { date_start: since.date, date_end: today }, page * PAGE_SIZE, PAGE_SIZE, extra.signal);
        totalCount = result.totalCount ?? totalCount;
        collected.push(...result.items);
        const oldest = result.items[result.items.length - 1];
        if (
          result.items.length < PAGE_SIZE ||
          (totalCount !== undefined && collected.length >= totalCount) ||
          (oldest !== undefined && afterId > 0 && idOf(oldest) <= afterId)
        ) {
          complete = true;
          break;
        }
      }

      const wantedCourt = args.tribunal ? fold(args.tribunal) : null;
      const wantedTerm = args.nome_monitorado ? fold(args.nome_monitorado) : null;
      const matched = collected
        .filter((raw) => idOf(raw) > afterId)
        .filter((raw) => since.timestamp === null || String(raw['received_at'] ?? '') >= since.timestamp)
        .filter((raw) => {
          if (args.situacao === 'pendentes' && raw['status'] !== 'pending') return false;
          if (args.situacao === 'concluidas' && raw['status'] !== 'completed') return false;
          if (wantedCourt && fold(raw['court']) !== wantedCourt) return false;
          if (wantedTerm && !fold(raw['term']).includes(wantedTerm)) return false;
          if (args.somente_sem_processo && typeof raw['lawsuit_id'] === 'number') return false;
          return true;
        })
        .sort((a, b) => idOf(a) - idOf(b));

      const limit = args.limite ?? 40;
      const textMode = args.tamanho_texto ?? DEFAULT_EXCERPT_CHARS;
      const page = matched.slice(0, limit).map((raw) => compactPublication(raw, textMode === 0 ? 'nenhum' : textMode));
      // Reserva espaço para o resumo e o cursor; se ainda assim não couber, corta itens do fim.
      const fitted = fitData({ intimacoes: page }, Math.max(2_000, max - 2_500));
      const returned = ((fitted.dados as { intimacoes?: unknown[] }).intimacoes ?? []) as Array<Record<string, unknown>>;
      const last = returned[returned.length - 1];
      const hasMore = matched.length > returned.length || !complete;

      const payload = {
        resumo: {
          novas_no_periodo: matched.length,
          devolvidas_nesta_chamada: returned.length,
          pendentes: matched.filter((raw) => raw['status'] === 'pending').length,
          sem_processo_cadastrado: matched.filter((raw) => typeof raw['lawsuit_id'] !== 'number').length,
          por_tribunal: tally(matched, (raw) => str(raw['court'])),
          por_nome_monitorado: tally(matched, (raw) => str(raw['term'])),
        },
        intimacoes: returned,
        cursor: {
          desde: last ? String(last['recebida_em'] ?? since.date).slice(0, 10) : since.date,
          apos_id: last ? Number(last['id']) : afterId,
        },
        ha_mais: hasMore,
      };
      const meta: Record<string, unknown> = {
        periodo: { de: since.date, ate: today, fuso: 'horário de Brasília' },
        proximo_passo: hasMore
          ? 'Há mais intimações: chame de novo com `desde` e `apos_id` do cursor.'
          : 'Guarde o cursor e use-o na próxima verificação para receber só o que chegar depois.',
      };
      if (!complete) {
        meta['varredura_incompleta'] = `Foram lidas ${collected.length} publicações do período e ainda há mais; continue pelo cursor.`;
      }
      return fittedResult({ dados: payload }, meta);
    },
  });

  registerTool(server, ctx, {
    name: 'advbox_listar_publicacoes',
    title: 'ADVBOX: listar/consultar publicações e intimações',
    description:
      'Consulta as publicações/intimações do ADVBOX por processo (`lawsuit_id` ou `process_number`) ou por período de recebimento (`date_start`/`date_end`, no máximo 31 dias por consulta). ' +
      'Use `ids` com `texto: "completo"` para ler na íntegra intimações específicas. Sem nenhum filtro, traz os últimos 7 dias. Resultado da mais recente para a mais antiga, paginado por `limit`/`offset`. ' +
      'Para acompanhar o que chegou de novo, prefira advbox_novas_intimacoes.',
    shape: {
      date_start: dateField('Recebidas a partir de.').optional(),
      date_end: dateField('Recebidas até.').optional(),
      lawsuit_id: z.coerce.number().int().positive().optional().describe('ID interno do processo no ADVBOX.'),
      process_number: z.string().trim().min(5).max(40).optional().describe('Número do processo (CNJ), com ou sem pontuação.'),
      ids: z.array(z.coerce.number().int().positive()).min(1).max(50).optional().describe('Devolve só estas publicações (ids), dentro do período/processo consultado.'),
      texto: z.enum(['resumo', 'completo', 'nenhum']).optional().describe('Quanto do texto incluir: resumo (500 caracteres, padrão), completo ou nenhum.'),
      limit: z.coerce.number().int().min(1).max(PAGE_SIZE).optional().describe('Itens por página (1 a 100). Padrão: 20.'),
      offset: z.coerce.number().int().min(0).optional().describe('Quantos itens pular. Padrão: 0.'),
    },
    minRole: 'leitura',
    annotations: READ_ONLY,
    handler: async (args, _ctx, extra) => {
      const today = todayInBrasilia(rt.clock.now());
      const byLawsuit = args.lawsuit_id !== undefined || args.process_number !== undefined;
      const query: Record<string, QueryValue> = {};
      if (args.lawsuit_id !== undefined) query['lawsuit_id'] = args.lawsuit_id;
      if (args.process_number !== undefined) query['process_number'] = normalizeProcessNumber(args.process_number);

      let window: { de: string; ate: string } | null = null;
      if (args.date_start !== undefined || args.date_end !== undefined || !byLawsuit) {
        const end = args.date_end !== undefined ? requireIsoDate(args.date_end, 'date_end') : today;
        const start = args.date_start !== undefined ? requireIsoDate(args.date_start, 'date_start') : addDays(end, -6);
        if (start > end) {
          throw new AppError('validacao', '`date_start` não pode ser posterior a `date_end`.', { service: 'servidor' });
        }
        if (!byLawsuit && inclusiveDays(start, end) > MAX_WINDOW_DAYS) {
          throw new AppError('validacao', `O período pode ter no máximo ${MAX_WINDOW_DAYS} dias (regra da API do ADVBOX).`, {
            service: 'servidor',
            hint: 'Divida em blocos de até 31 dias, ou filtre por processo (`lawsuit_id`/`process_number`) para períodos maiores.',
          });
        }
        query['date_start'] = start;
        query['date_end'] = end;
        window = { de: start, ate: end };
      }

      const textMode: TextMode = args.texto === 'completo' ? 'completo' : args.texto === 'nenhum' ? 'nenhum' : DEFAULT_EXCERPT_CHARS;
      const limit = args.limit ?? 20;
      const offset = args.offset ?? 0;
      const meta: Record<string, unknown> = {};
      if (window) meta['periodo_de_recebimento'] = window;

      if (args.ids) {
        // A API não busca por id: varre o período/processo e separa as pedidas.
        const wanted = new Set(args.ids);
        const found: Raw[] = [];
        let scanned = 0;
        let exhausted = false;
        for (let page = 0; page < MAX_PAGES && found.length < wanted.size; page += 1) {
          const result = await fetchPage(rt, query, page * PAGE_SIZE, PAGE_SIZE, extra.signal);
          scanned += result.items.length;
          found.push(...result.items.filter((raw) => wanted.has(idOf(raw))));
          if (result.items.length < PAGE_SIZE || (result.totalCount !== undefined && scanned >= result.totalCount)) {
            exhausted = true;
            break;
          }
        }
        const foundIds = new Set(found.map(idOf));
        const missing = args.ids.filter((wantedId) => !foundIds.has(wantedId));
        if (missing.length > 0) {
          meta['ids_nao_encontrados'] = missing;
          meta['dica'] = exhausted
            ? 'Esses ids não estão no período/processo consultado; ajuste `date_start`/`date_end` para a data de recebimento da intimação.'
            : 'A varredura parou antes do fim do período; restrinja `date_start`/`date_end` à data de recebimento da intimação.';
        }
        const fitted = fitData(found.map((raw) => compactPublication(raw, textMode)), max);
        return fittedResult(fitted, meta);
      }

      const result = await fetchPage(rt, query, offset, limit, extra.signal);
      const fitted = fitData(result.items.map((raw) => compactPublication(raw, textMode)), max);
      const returned = Array.isArray(fitted.dados) ? fitted.dados.length : 0;
      const more = result.totalCount !== undefined ? offset + returned < result.totalCount : returned >= limit;
      meta['limit'] = limit;
      meta['offset'] = offset;
      meta['itens_nesta_pagina'] = returned;
      if (result.totalCount !== undefined) meta['total'] = result.totalCount;
      meta['pode_haver_mais'] = more;
      if (more) meta['proximo_offset'] = offset + returned;
      return fittedResult(fitted, meta);
    },
  });
}
