/**
 * Intimações/publicações do ADVBOX. Os formatos de resposta usados aqui reproduzem o
 * contrato real da API (GET /publications), com dados fictícios.
 */
import { describe, expect, it } from 'vitest';
import { addDays, inclusiveDays, normalizeProcessNumber, parseSince, todayInBrasilia } from '../src/advbox/publications.js';
import { AppError } from '../src/core/errors.js';
import { connect, jsonResponse, makeHarness, type MockUpstream, type RecordedCall } from './helpers.js';

// O relógio de teste marca 2023-11-14 19:13 em Brasília.
const TODAY = '2023-11-14';

interface Pub {
  id: number;
  lawsuit_id: number | null;
  process_number: string;
  protocol_number: null;
  court: string | null;
  customers: string | null;
  received_at: string;
  date: string;
  type: string;
  term: string;
  deadline_start: string;
  deadline_end: null;
  publication_url: string;
  text: string;
  status: 'pending' | 'completed';
  users: Array<{ user_id: number; name: string; completed: number | null; important: number; urgent: number }>;
}

function pub(id: number, overrides: Partial<Pub> = {}): Pub {
  return {
    id,
    lawsuit_id: id % 2 === 0 ? 5000 + id : null,
    process_number: `000${String(id).padStart(4, '0')}-11.2023.8.22.0005`,
    protocol_number: null,
    court: id % 3 === 0 ? 'TRF1' : 'TJRO',
    customers: id % 2 === 0 ? 'FULANO DE TAL' : null,
    received_at: '2023-11-14 01:10:00',
    date: '2023-11-15',
    type: 'Catcher',
    term: id % 2 === 0 ? 'ADVOGADA UM' : 'ADVOGADO DOIS',
    deadline_start: '2023-11-16',
    deadline_end: null,
    publication_url: `https://comunicaapi.pje.jus.br/api/v1/comunicacao/${id}`,
    text: `Intimação ${id}. `.padEnd(1200, 'x'),
    status: 'pending',
    users: [{ user_id: 7, name: 'Responsável', completed: null, important: 0, urgent: 0 }],
    ...overrides,
  };
}

/** Simula a API: mais recentes primeiro, com limit/offset e totalCount. */
function serve(upstream: MockUpstream, all: Pub[]): void {
  const sorted = [...all].sort((a, b) => b.id - a.id);
  upstream.always((call: RecordedCall) => {
    const limit = Number(call.url.searchParams.get('limit') ?? '20');
    const offset = Number(call.url.searchParams.get('offset') ?? '0');
    const start = call.url.searchParams.get('date_start');
    const end = call.url.searchParams.get('date_end');
    const lawsuit = call.url.searchParams.get('lawsuit_id');
    const filtered = sorted.filter(
      (p) => (!start || p.received_at.slice(0, 10) >= start) && (!end || p.received_at.slice(0, 10) <= end) && (!lawsuit || String(p.lawsuit_id) === lawsuit),
    );
    return jsonResponse({ offset, limit, totalCount: filtered.length, data: filtered.slice(offset, offset + limit), query: Object.fromEntries(call.url.searchParams) });
  });
}

describe('utilidades de data e número de processo', () => {
  it('hoje em Brasília, soma de dias e contagem de período', () => {
    expect(todayInBrasilia(Date.parse('2026-11-29T02:30:00Z'))).toBe('2026-11-28');
    expect(todayInBrasilia(Date.parse('2026-11-29T03:00:00Z'))).toBe('2026-11-29');
    expect(addDays('2024-03-01', -1)).toBe('2024-02-29');
    expect(addDays('2026-12-30', 3)).toBe('2027-01-02');
    expect(inclusiveDays('2026-11-01', '2026-11-29')).toBe(29);
    expect(inclusiveDays('2026-11-01', '2026-12-01')).toBe(31);
  });

  it('interpreta `desde` com e sem horário', () => {
    expect(parseSince('2026-11-27')).toEqual({ date: '2026-11-27', timestamp: null });
    expect(parseSince('27/11/2026')).toEqual({ date: '2026-11-27', timestamp: null });
    expect(parseSince('2026-11-27 1:05')).toEqual({ date: '2026-11-27', timestamp: '2026-11-27 01:05:00' });
    expect(parseSince('2026-11-27T01:40:37')).toEqual({ date: '2026-11-27', timestamp: '2026-11-27 01:40:37' });
    for (const bad of ['ontem', '2026-02-30', '2026-11-27 25:00', '2026-11-27 10:99']) {
      expect(() => parseSince(bad), bad).toThrow(AppError);
    }
  });

  it('formata o número CNJ só quando são 20 dígitos', () => {
    expect(normalizeProcessNumber('10012729620208260100')).toBe('1001272-96.2020.8.26.0100');
    expect(normalizeProcessNumber(' 1001272-96.2020.8.26.0100 ')).toBe('1001272-96.2020.8.26.0100');
    expect(normalizeProcessNumber('1001272 96 2020 8 26 0100')).toBe('1001272-96.2020.8.26.0100');
    expect(normalizeProcessNumber('ABC-123')).toBe('ABC-123');
  });
});

describe('advbox_novas_intimacoes', () => {
  it('primeira verificação: últimos 3 dias, da mais antiga para a mais recente, com resumo e cursor', async () => {
    const { rt, upstream } = await makeHarness();
    const session = await connect(rt, 'leitura');
    serve(upstream, [pub(101), pub(102), pub(103, { status: 'completed' }), pub(104)]);
    const result = await session.call('advbox_novas_intimacoes', {});
    expect(result.isError).toBe(false);
    const call = upstream.last;
    expect(call.url.pathname).toBe('/api/v1/publications');
    expect(Object.fromEntries(call.url.searchParams)).toEqual({ date_start: '2023-11-11', date_end: TODAY, limit: '100', offset: '0' });
    const { dados, meta } = result.payload;
    expect(dados.intimacoes.map((item: { id: number }) => item.id)).toEqual([101, 102, 103, 104]);
    expect(dados.resumo).toMatchObject({
      novas_no_periodo: 4,
      devolvidas_nesta_chamada: 4,
      pendentes: 3,
      sem_processo_cadastrado: 2,
      por_tribunal: { TJRO: 3, TRF1: 1 },
      por_nome_monitorado: { 'ADVOGADA UM': 2, 'ADVOGADO DOIS': 2 },
    });
    expect(dados.cursor).toEqual({ desde: '2023-11-14', apos_id: 104 });
    expect(dados.ha_mais).toBe(false);
    expect(meta.periodo).toMatchObject({ de: '2023-11-11', ate: TODAY });
    expect(dados.intimacoes[0]).toMatchObject({
      id: 101,
      recebida_em: '2023-11-14 01:10:00',
      data_publicacao: '2023-11-15',
      numero_processo: '0000101-11.2023.8.22.0005',
      processo_cadastrado: false,
      lawsuit_id: null,
      tribunal: 'TJRO',
      nome_monitorado: 'ADVOGADO DOIS',
      inicio_do_prazo: '2023-11-16',
      fim_do_prazo: null,
      situacao: 'pendente',
      texto_cortado: true,
      tamanho_do_texto: 1200,
    });
    expect(dados.intimacoes[0].texto.length).toBeLessThanOrEqual(501);
    expect(dados.intimacoes[2].situacao).toBe('concluida');
    expect(dados.intimacoes[1].responsaveis).toEqual([{ user_id: 7, nome: 'Responsável', concluiu: false }]);
  });

  it('verificações seguintes pelo cursor trazem só o que é novo, sem repetir nem pular', async () => {
    const { rt, upstream } = await makeHarness();
    const session = await connect(rt, 'leitura');
    // 95 publicações com o MESMO horário de recebimento (lote da madrugada).
    const all = Array.from({ length: 95 }, (_, i) => pub(1000 + i));
    serve(upstream, all);
    const seen: number[] = [];
    let cursor: { desde?: string; apos_id?: number } = {};
    for (let round = 0; round < 5; round += 1) {
      const result = await session.call('advbox_novas_intimacoes', { ...cursor, limite: 40, tamanho_texto: 0 });
      const { dados } = result.payload;
      seen.push(...dados.intimacoes.map((item: { id: number }) => item.id));
      cursor = dados.cursor;
      if (!dados.ha_mais) break;
    }
    expect(seen).toEqual(all.map((p) => p.id));
    // Nada novo: a próxima verificação volta vazia e mantém o cursor.
    const idle = await session.call('advbox_novas_intimacoes', cursor);
    expect(idle.payload.dados.intimacoes).toEqual([]);
    expect(idle.payload.dados.cursor).toEqual({ desde: '2023-11-14', apos_id: 1094 });
    // Chega um lote novo: só ele é devolvido.
    serve(upstream, [...all, pub(2000), pub(2001)]);
    const fresh = await session.call('advbox_novas_intimacoes', cursor);
    expect(fresh.payload.dados.intimacoes.map((item: { id: number }) => item.id)).toEqual([2000, 2001]);
  });

  it('percorre várias páginas e para de ler ao alcançar o que já foi visto', async () => {
    const { rt, upstream } = await makeHarness();
    const session = await connect(rt, 'leitura');
    serve(upstream, Array.from({ length: 250 }, (_, i) => pub(1 + i)));
    const full = await session.call('advbox_novas_intimacoes', { limite: 100, tamanho_texto: 0 });
    expect(upstream.calls.map((call) => call.url.searchParams.get('offset'))).toEqual(['0', '100', '200']);
    expect(full.payload.dados.resumo.novas_no_periodo).toBe(250);
    expect(full.payload.dados.ha_mais).toBe(true);
    upstream.calls.length = 0;
    // Com cursor recente, a primeira página já alcança o que foi visto: uma única requisição.
    const incremental = await session.call('advbox_novas_intimacoes', { apos_id: 240, tamanho_texto: 0 });
    expect(upstream.calls.length).toBe(1);
    expect(incremental.payload.dados.intimacoes.map((item: { id: number }) => item.id)).toEqual([241, 242, 243, 244, 245, 246, 247, 248, 249, 250]);
  });

  it('avisa quando o período tem mais publicações do que cabe em uma varredura', async () => {
    const { rt, upstream } = await makeHarness({ ADVBOX_RATE_LIMIT_PER_MINUTE: '30' });
    const session = await connect(rt, 'leitura');
    serve(upstream, Array.from({ length: 900 }, (_, i) => pub(1 + i)));
    const result = await session.call('advbox_novas_intimacoes', { limite: 10, tamanho_texto: 0 });
    expect(upstream.calls.length).toBe(8); // teto de páginas por chamada
    expect(result.payload.meta.varredura_incompleta).toContain('800');
    expect(result.payload.dados.ha_mais).toBe(true);
  });

  it('filtros: situação, tribunal, nome monitorado, sem processo e horário', async () => {
    const { rt, upstream } = await makeHarness();
    const session = await connect(rt, 'leitura');
    serve(upstream, [
      pub(1, { received_at: '2023-11-13 01:00:00', court: 'TJRO', term: 'PÂMELA SILVA', status: 'completed', lawsuit_id: 9 }),
      pub(2, { received_at: '2023-11-14 01:00:00', court: 'TRF1', term: 'RÚBIA GOMES', lawsuit_id: null }),
      pub(3, { received_at: '2023-11-14 01:30:00', court: 'TJRO', term: 'PÂMELA SILVA', lawsuit_id: null }),
      pub(4, { received_at: '2023-11-14 01:30:00', court: null, term: 'RÚBIA GOMES', lawsuit_id: 8 }),
    ]);
    const ids = async (args: Record<string, unknown>) =>
      (await session.call('advbox_novas_intimacoes', args)).payload.dados.intimacoes.map((item: { id: number }) => item.id);
    expect(await ids({ situacao: 'pendentes' })).toEqual([2, 3, 4]);
    expect(await ids({ situacao: 'concluidas' })).toEqual([1]);
    expect(await ids({ tribunal: 'tjro' })).toEqual([1, 3]);
    expect(await ids({ nome_monitorado: 'pamela' })).toEqual([1, 3]);
    expect(await ids({ somente_sem_processo: true })).toEqual([2, 3]);
    expect(await ids({ desde: '2023-11-14 01:15:00' })).toEqual([3, 4]);
    expect(await ids({ desde: '2023-11-14' })).toEqual([2, 3, 4]);
    expect(upstream.last.url.searchParams.get('date_start')).toBe('2023-11-14');
  });

  it('recusa período maior que 31 dias e data futura, sem chamar a API', async () => {
    const { rt, upstream } = await makeHarness();
    const session = await connect(rt, 'leitura');
    const tooOld = await session.call('advbox_novas_intimacoes', { desde: '2023-10-14' });
    expect(tooOld.payload.erro.mensagem).toContain('31 dias');
    const future = await session.call('advbox_novas_intimacoes', { desde: '2023-11-15' });
    expect(future.payload.erro.mensagem).toContain('futura');
    expect(upstream.calls.length).toBe(0);
    serve(upstream, []);
    expect((await session.call('advbox_novas_intimacoes', { desde: '2023-10-15' })).isError).toBe(false); // exatamente 31 dias
  });

  it('resposta grande é cortada pelo fim e o cursor aponta para o último item entregue', async () => {
    const { rt, upstream } = await makeHarness({ MCP_MAX_RESPONSE_CHARS: '9000' });
    const session = await connect(rt, 'leitura');
    serve(upstream, Array.from({ length: 60 }, (_, i) => pub(1 + i)));
    const result = await session.call('advbox_novas_intimacoes', { limite: 60 });
    const items: Array<{ id: number }> = result.payload.dados.intimacoes;
    expect(items.length).toBeGreaterThan(0);
    expect(items.length).toBeLessThan(60);
    expect(result.payload.dados.cursor.apos_id).toBe(items[items.length - 1]?.id);
    expect(result.payload.dados.ha_mais).toBe(true);
    expect(result.payload.dados.resumo).toMatchObject({ novas_no_periodo: 60, devolvidas_nesta_chamada: items.length });
  });

  it('formato inesperado da API vira erro claro', async () => {
    const { rt, upstream } = await makeHarness();
    const session = await connect(rt, 'leitura');
    upstream.next(jsonResponse({ data: 'oops' }));
    const result = await session.call('advbox_novas_intimacoes', {});
    expect(result.payload.erro.tipo).toBe('resposta_invalida');
  });
});

describe('advbox_listar_publicacoes', () => {
  it('sem filtros consulta os últimos 7 dias e informa o total', async () => {
    const { rt, upstream } = await makeHarness();
    const session = await connect(rt, 'leitura');
    serve(upstream, Array.from({ length: 30 }, (_, i) => pub(1 + i)));
    const result = await session.call('advbox_listar_publicacoes', {});
    expect(Object.fromEntries(upstream.last.url.searchParams)).toEqual({ date_start: '2023-11-08', date_end: TODAY, limit: '20', offset: '0' });
    expect(result.payload.dados.length).toBe(20);
    expect(result.payload.dados[0].id).toBe(30); // mais recente primeiro
    expect(result.payload.meta).toMatchObject({ total: 30, itens_nesta_pagina: 20, pode_haver_mais: true, proximo_offset: 20 });
  });

  it('por processo não exige período; por período respeita o limite de 31 dias', async () => {
    const { rt, upstream } = await makeHarness();
    const session = await connect(rt, 'leitura');
    serve(upstream, [pub(2), pub(4)]);
    await session.call('advbox_listar_publicacoes', { lawsuit_id: 5002 });
    expect(Object.fromEntries(upstream.last.url.searchParams)).toEqual({ lawsuit_id: '5002', limit: '20', offset: '0' });
    await session.call('advbox_listar_publicacoes', { process_number: '10012729620208260100' });
    expect(upstream.last.url.searchParams.get('process_number')).toBe('1001272-96.2020.8.26.0100');
    // Com processo, períodos longos são aceitos.
    await session.call('advbox_listar_publicacoes', { lawsuit_id: 5002, date_start: '2023-01-01', date_end: '2023-11-14' });
    expect(upstream.last.url.searchParams.get('date_start')).toBe('2023-01-01');
    const calls = upstream.calls.length;
    const tooLong = await session.call('advbox_listar_publicacoes', { date_start: '2023-10-01', date_end: '2023-11-14' });
    expect(tooLong.payload.erro.mensagem).toContain('31 dias');
    const inverted = await session.call('advbox_listar_publicacoes', { date_start: '2023-11-14', date_end: '2023-11-01' });
    expect(inverted.payload.erro.tipo).toBe('validacao');
    expect(upstream.calls.length).toBe(calls);
  });

  it('`ids` com texto completo devolve as intimações na íntegra e aponta as não encontradas', async () => {
    const { rt, upstream } = await makeHarness();
    const session = await connect(rt, 'leitura');
    serve(upstream, Array.from({ length: 130 }, (_, i) => pub(1 + i)));
    const result = await session.call('advbox_listar_publicacoes', { ids: [5, 120, 999], texto: 'completo' });
    expect(result.payload.dados.map((item: { id: number }) => item.id).sort((a: number, b: number) => a - b)).toEqual([5, 120]);
    expect(result.payload.dados[0].texto.length).toBe(1200);
    expect(result.payload.dados[0].texto_cortado).toBeUndefined();
    expect(result.payload.meta.ids_nao_encontrados).toEqual([999]);
    const none = await session.call('advbox_listar_publicacoes', { lawsuit_id: 5002, texto: 'nenhum' });
    expect(none.payload.dados.every((item: Record<string, unknown>) => !('texto' in item))).toBe(true);
  });

  it('erro de validação do ADVBOX (ex.: número de processo fora do padrão) chega com o detalhe', async () => {
    const { rt, upstream } = await makeHarness();
    const session = await connect(rt, 'leitura');
    upstream.next(jsonResponse({ message: 'The given data was invalid.', errors: { process_number: ['validation.regex'] } }, 422));
    const result = await session.call('advbox_listar_publicacoes', { process_number: 'numero-errado' });
    expect(result.payload.erro).toMatchObject({ tipo: 'validacao', status_http: 422 });
    expect(result.payload.erro.detalhes.errors.process_number).toEqual(['validation.regex']);
  });
});

describe('ajustes ao contrato real do ADVBOX', () => {
  it('paginação usa o totalCount informado pela API', async () => {
    const { rt, upstream } = await makeHarness();
    const session = await connect(rt, 'leitura');
    // Página cheia que é exatamente a última: sem totalCount pareceria haver mais.
    upstream.next(jsonResponse({ offset: 40, limit: 20, totalCount: 60, data: Array.from({ length: 20 }, (_, i) => ({ id: i })), query: {} }));
    const lastPage = await session.call('advbox_listar_processos', { limit: 20, offset: 40 });
    expect(lastPage.payload.meta).toMatchObject({ total: 60, itens_nesta_pagina: 20, pode_haver_mais: false });
    expect(lastPage.payload.meta.proximo_offset).toBeUndefined();
    upstream.next(jsonResponse({ offset: 0, limit: 20, totalCount: 11200, data: Array.from({ length: 20 }, (_, i) => ({ id: i })), query: {} }));
    const first = await session.call('advbox_listar_processos', {});
    expect(first.payload.meta).toMatchObject({ total: 11200, pode_haver_mais: true, proximo_offset: 20 });
  });

  it('atualiza cliente por PUT e consulta lançamento por ID', async () => {
    const { rt, upstream } = await makeHarness();
    const session = await connect(rt, 'operador');
    const empty = await session.call('advbox_atualizar_cliente', { id: 7 });
    expect(empty.payload.erro.tipo).toBe('validacao');
    expect(upstream.calls.length).toBe(0);
    upstream.next(jsonResponse({ id: 7 }));
    await session.call('advbox_atualizar_cliente', { id: 7, cellphone: '69999990000', birthdate: '15/08/1980', campos_adicionais: { civil_status: 'Casado(a)' } });
    expect(upstream.last.method).toBe('PUT');
    expect(upstream.last.url.pathname).toBe('/api/v1/customers/7');
    expect(upstream.last.json).toEqual({ civil_status: 'Casado(a)', cellphone: '69999990000', birthdate: '1980-08-15' });
    upstream.next(jsonResponse({ id: 55, amount: 10 }));
    const tx = await session.call('advbox_obter_transacao', { id: 55 });
    expect(upstream.last.url.pathname).toBe('/api/v1/transactions/55');
    expect(tx.payload.dados.id).toBe(55);
    const reader = await connect(rt, 'leitura');
    expect(await reader.toolNames()).not.toContain('advbox_atualizar_cliente');
    expect(await reader.toolNames()).toContain('advbox_novas_intimacoes');
  });

  it('401 em rota avançada orienta que a rota pode não existir; 403 não manda repetir', async () => {
    const { rt, upstream } = await makeHarness();
    const session = await connect(rt, 'operador');
    upstream.next(jsonResponse({ error: 'Unauthenticated.' }, 401));
    const missing = await session.call('advbox_consulta_avancada', { caminho: '/intimations' });
    expect(missing.payload.erro.orientacao).toContain('ROTAS QUE NÃO EXISTEM');
    upstream.next(jsonResponse({ error: 'This route is not available for this agent.' }, 403));
    const forbidden = await session.call('advbox_escrita_avancada', { metodo: 'PUT', caminho: '/posts/1', corpo: { comments: 'x' } });
    expect(forbidden.payload.erro).toMatchObject({ tipo: 'permissao', status_http: 403 });
    expect(forbidden.payload.erro.orientacao).toContain('não repita');
  });
});
