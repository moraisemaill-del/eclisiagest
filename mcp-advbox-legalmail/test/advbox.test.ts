import { describe, expect, it } from 'vitest';
import { ADVBOX_TOKEN, connect, jsonResponse, makeHarness } from './helpers.js';

describe('ADVBOX: registro por papel', () => {
  it('leitura não enxerga ferramentas de escrita; operador e admin enxergam', async () => {
    const { rt } = await makeHarness();
    const reader = await connect(rt, 'leitura');
    const readerTools = await reader.toolNames();
    expect(readerTools).toContain('advbox_listar_clientes');
    expect(readerTools).toContain('advbox_consulta_avancada');
    for (const name of ['advbox_criar_cliente', 'advbox_criar_processo', 'advbox_atualizar_processo', 'advbox_criar_tarefa', 'advbox_criar_movimentacao', 'advbox_criar_transacao', 'advbox_atualizar_transacao', 'advbox_escrita_avancada', 'legalmail_executar']) {
      expect(readerTools, name).not.toContain(name);
    }
    const operator = await connect(rt, 'operador');
    expect(await operator.toolNames()).toContain('advbox_criar_cliente');
    // Chamar uma ferramenta que não foi registrada para o papel falha, sem tocar na API.
    const denied = await reader.call('advbox_criar_cliente', { name: 'X', users_id: 1, customers_origins_id: 1 });
    expect(denied.isError).toBe(true);
  });

  it('sem token do ADVBOX nenhuma ferramenta advbox_* é registrada', async () => {
    const { rt } = await makeHarness({ ADVBOX_API_TOKEN: '' });
    const session = await connect(rt, 'admin');
    const names = await session.toolNames();
    expect(names.some((name) => name.startsWith('advbox_'))).toBe(false);
    expect(names).toContain('servidor_status');
    expect(names).toContain('legalmail_saldo');
  });
});

describe('ADVBOX: leituras', () => {
  it('lista clientes com filtros, paginação padrão e autenticação Bearer', async () => {
    const { rt, upstream } = await makeHarness();
    const session = await connect(rt);
    upstream.next(jsonResponse({ totalCount: 1, data: [{ id: 7, name: 'Maria' }] }));
    const result = await session.call('advbox_listar_clientes', { name: 'Maria', created_start: '01/02/2026' });
    expect(result.isError).toBe(false);
    expect(result.payload.dados.data[0].id).toBe(7);
    expect(result.payload.meta).toMatchObject({ limit: 20, offset: 0, itens_nesta_pagina: 1, pode_haver_mais: false });
    const call = upstream.last;
    expect(call.method).toBe('GET');
    expect(`${call.url.origin}${call.url.pathname}`).toBe('https://app.advbox.com.br/api/v1/customers');
    expect(Object.fromEntries(call.url.searchParams)).toEqual({ name: 'Maria', created_start: '2026-02-01', limit: '20', offset: '0' });
    expect(call.headers.get('authorization')).toBe(`Bearer ${ADVBOX_TOKEN}`);
    expect(call.headers.get('accept')).toBe('application/json');
  });

  it('indica quando pode haver mais páginas', async () => {
    const { rt, upstream } = await makeHarness();
    const session = await connect(rt);
    upstream.next(jsonResponse([{ id: 1 }, { id: 2 }]));
    const result = await session.call('advbox_listar_processos', { limit: 2, offset: 4, process_number: '0001234-56.2026.8.22.0005' });
    expect(result.payload.meta).toMatchObject({ limit: 2, offset: 4, itens_nesta_pagina: 2, pode_haver_mais: true, proximo_offset: 6 });
    expect(upstream.last.url.searchParams.get('process_number')).toBe('0001234-56.2026.8.22.0005');
  });

  it('aceita IDs como texto numérico e recusa IDs inválidos antes de chamar a API', async () => {
    const { rt, upstream } = await makeHarness();
    const session = await connect(rt);
    upstream.next(jsonResponse({ id: 12 }));
    await session.call('advbox_obter_processo', { id: '12' });
    expect(upstream.last.url.pathname).toBe('/api/v1/lawsuits/12');
    const before = upstream.calls.length;
    for (const bad of ['abc', 0, -3, 1.5, '12/../settings']) {
      const result = await session.call('advbox_obter_cliente', { id: bad });
      expect(result.isError, String(bad)).toBe(true);
    }
    expect(upstream.calls.length).toBe(before);
  });

  it('recusa parâmetros desconhecidos em vez de ignorá-los', async () => {
    const { rt, upstream } = await makeHarness();
    const session = await connect(rt);
    const result = await session.call('advbox_listar_clientes', { nome: 'Maria' });
    expect(result.isError).toBe(true);
    expect(result.text).toContain('nome');
    expect(upstream.calls.length).toBe(0);
  });

  it('rotas por processo usam o caminho e os filtros corretos', async () => {
    const { rt, upstream } = await makeHarness();
    const session = await connect(rt);
    upstream.always(() => jsonResponse([]));
    await session.call('advbox_movimentacoes_processo', { lawsuit_id: 9, origin: 'tribunal' });
    expect(upstream.last.url.pathname + upstream.last.url.search).toBe('/api/v1/movements/9?origin=tribunal');
    await session.call('advbox_publicacoes_processo', { lawsuit_id: 9 });
    expect(upstream.last.url.pathname).toBe('/api/v1/publications/9');
    await session.call('advbox_historico_tarefas_processo', { lawsuit_id: 9, status: 'pending' });
    expect(upstream.last.url.pathname + upstream.last.url.search).toBe('/api/v1/history/9?status=pending');
    await session.call('advbox_ultimas_movimentacoes', { limit: 5, filtros: { lawsuit_id: 3 } });
    expect(upstream.last.url.pathname + upstream.last.url.search).toBe('/api/v1/last_movements?lawsuit_id=3&limit=5&offset=0');
    await session.call('advbox_listar_aniversariantes', {});
    expect(upstream.last.url.pathname).toBe('/api/v1/customers/birthdays');
    const invalid = await session.call('advbox_movimentacoes_processo', { lawsuit_id: 9, origin: 'outro' });
    expect(invalid.isError).toBe(true);
  });

  it('tarefas: intervalos em par e datas normalizadas', async () => {
    const { rt, upstream } = await makeHarness();
    const session = await connect(rt);
    const unpaired = await session.call('advbox_listar_tarefas', { deadline_start: '2026-03-01' });
    expect(unpaired.isError).toBe(true);
    expect(unpaired.payload.erro.mensagem).toContain('deadline_end');
    expect(upstream.calls.length).toBe(0);
    upstream.next(jsonResponse({ data: [] }));
    await session.call('advbox_listar_tarefas', { deadline_start: '01/03/2026', deadline_end: '2026-03-31', user_id: 4 });
    expect(Object.fromEntries(upstream.last.url.searchParams)).toEqual({
      deadline_start: '2026-03-01',
      deadline_end: '2026-03-31',
      user_id: '4',
      limit: '20',
      offset: '0',
    });
  });

  it('configurações: cache de 5 minutos, recorte por seção e atualização forçada', async () => {
    const { rt, upstream, clock } = await makeHarness();
    const session = await connect(rt);
    const settings = { users: [{ id: 1, name: 'Gerson' }], stages: [{ id: 5 }], financial: { banks: [] } };
    upstream.always(() => jsonResponse(settings));
    const first = await session.call('advbox_configuracoes', {});
    expect(first.payload.dados).toEqual(settings);
    expect(first.payload.meta.origem).toBe('advbox');
    const second = await session.call('advbox_configuracoes', { secoes: ['users'] });
    expect(second.payload.dados).toEqual({ users: settings.users });
    expect(second.payload.meta).toMatchObject({ origem: 'cache', secoes_disponiveis: ['users', 'stages', 'financial'] });
    expect(upstream.calls.length).toBe(1);
    const missing = await session.call('advbox_configuracoes', { secoes: ['nao_existe'] });
    expect(missing.isError).toBe(true);
    expect(missing.payload.erro.detalhes.secoes_disponiveis).toEqual(['users', 'stages', 'financial']);
    await session.call('advbox_configuracoes', { atualizar: true });
    expect(upstream.calls.length).toBe(2);
    clock.advance(5 * 60_000 + 1);
    await session.call('advbox_configuracoes', {});
    expect(upstream.calls.length).toBe(3);
  });
});

describe('ADVBOX: escritas', () => {
  it('cria cliente com o corpo exato e sem campos vazios', async () => {
    const { rt, upstream } = await makeHarness();
    const session = await connect(rt, 'operador');
    upstream.next(jsonResponse({ id: 99 }, 201));
    const result = await session.call('advbox_criar_cliente', {
      name: '  João da Silva ',
      users_id: '3',
      customers_origins_id: 2,
      identification: '123.456.789-00',
      birthdate: '15/08/1980',
      campos_adicionais: { gender: 'M', name: 'IGNORADO' },
    });
    expect(result.isError).toBe(false);
    expect(result.payload.dados.id).toBe(99);
    const call = upstream.last;
    expect(call.method).toBe('POST');
    expect(call.url.pathname).toBe('/api/v1/customers');
    expect(call.headers.get('content-type')).toBe('application/json');
    expect(call.json).toEqual({
      gender: 'M',
      name: 'João da Silva',
      users_id: 3,
      customers_origins_id: 2,
      identification: '123.456.789-00',
      birthdate: '1980-08-15',
    });
  });

  it('exige os campos obrigatórios e valida e-mail', async () => {
    const { rt, upstream } = await makeHarness();
    const session = await connect(rt, 'operador');
    expect((await session.call('advbox_criar_cliente', { name: 'Sem responsável' })).isError).toBe(true);
    expect((await session.call('advbox_criar_cliente', { name: 'X', users_id: 1, customers_origins_id: 1, email: 'invalido' })).isError).toBe(true);
    expect(upstream.calls.length).toBe(0);
  });

  it('cria processo com lista de clientes e data no formato da rota', async () => {
    const { rt, upstream } = await makeHarness();
    const session = await connect(rt, 'operador');
    upstream.next(jsonResponse({ id: 1 }));
    await session.call('advbox_criar_processo', { users_id: 1, customers_id: ['7', 8], stages_id: 2, type_lawsuits_id: 3, date: '2026-03-05' });
    expect(upstream.last.json).toEqual({ users_id: 1, customers_id: [7, 8], stages_id: 2, type_lawsuits_id: 3, date: '05/03/2026' });
    expect((await session.call('advbox_criar_processo', { users_id: 1, customers_id: [], stages_id: 2, type_lawsuits_id: 3 })).isError).toBe(true);
  });

  it('atualiza processo por PUT e recusa atualização vazia', async () => {
    const { rt, upstream } = await makeHarness();
    const session = await connect(rt, 'operador');
    const empty = await session.call('advbox_atualizar_processo', { id: 5 });
    expect(empty.isError).toBe(true);
    expect(upstream.calls.length).toBe(0);
    upstream.next(jsonResponse({ ok: true }));
    await session.call('advbox_atualizar_processo', { id: 5, stages_id: 9 });
    expect(upstream.last.method).toBe('PUT');
    expect(upstream.last.url.pathname).toBe('/api/v1/lawsuits/5');
    expect(upstream.last.json).toEqual({ stages_id: 9 });
  });

  it('cria tarefa com datas DD/MM/AAAA, horário normalizado e marcadores só quando verdadeiros', async () => {
    const { rt, upstream } = await makeHarness();
    const session = await connect(rt, 'operador');
    upstream.next(jsonResponse({ id: 1 }));
    await session.call('advbox_criar_tarefa', {
      from: 1,
      guests: [2, '3'],
      tasks_id: 4,
      lawsuits_id: 5,
      start_date: '2026-04-10',
      start_time: '9:30',
      date_deadline: '2026-04-20',
      urgent: true,
      important: false,
    });
    expect(upstream.last.url.pathname).toBe('/api/v1/posts');
    expect(upstream.last.json).toEqual({
      from: 1,
      guests: [2, 3],
      tasks_id: 4,
      lawsuits_id: 5,
      start_date: '10/04/2026',
      start_time: '09:30',
      date_deadline: '20/04/2026',
      urgent: true,
    });
    const bad = await session.call('advbox_criar_tarefa', { from: 1, guests: [2], tasks_id: 4, lawsuits_id: 5, start_date: '2026-02-30' });
    expect(bad.isError).toBe(true);
    expect(bad.payload.erro.tipo).toBe('validacao');
  });

  it('registra movimentação manual', async () => {
    const { rt, upstream } = await makeHarness();
    const session = await connect(rt, 'operador');
    upstream.next(new Response(null, { status: 204 }));
    const result = await session.call('advbox_criar_movimentacao', { lawsuit_id: 8, date: '2026-01-02', description: 'Juntada de petição' });
    expect(result.payload.dados).toEqual({ sucesso: true });
    expect(upstream.last.url.pathname).toBe('/api/v1/lawsuits/movement');
    expect(upstream.last.json).toEqual({ lawsuit_id: 8, date: '02/01/2026', description: 'Juntada de petição' });
  });

  it('lançamentos financeiros: regras de consistência e baixa/pendência', async () => {
    const { rt, upstream } = await makeHarness();
    const session = await connect(rt, 'operador');
    const base = { entry_type: 'income', amount: '1500.50', date_due: '2026-05-10', users_id: 1, debit_account: 2, categories_id: 3, cost_centers_id: 4 };
    const orphan = await session.call('advbox_criar_transacao', { ...base, lawsuits_id: 9 });
    expect(orphan.payload.erro.mensagem).toContain('customers_id');
    expect((await session.call('advbox_criar_transacao', { ...base, amount: 0 })).isError).toBe(true);
    expect((await session.call('advbox_criar_transacao', { ...base, entry_type: 'receita' })).isError).toBe(true);
    expect(upstream.calls.length).toBe(0);

    upstream.next(jsonResponse({ id: 55 }));
    await session.call('advbox_criar_transacao', { ...base, customers_id: 7, lawsuits_id: 9 });
    expect(upstream.last.json).toEqual({
      entry_type: 'income',
      amount: 1500.5,
      date_due: '2026-05-10',
      users_id: 1,
      debit_account: 2,
      categories_id: 3,
      cost_centers_id: 4,
      customers_id: 7,
      lawsuits_id: 9,
    });

    const needsType = await session.call('advbox_atualizar_transacao', { id: 55, categories_id: 8 });
    expect(needsType.payload.erro.mensagem).toContain('entry_type');
    upstream.next(jsonResponse({ ok: true }));
    await session.call('advbox_atualizar_transacao', { id: 55, date_payment: null, competence: '2026-05' });
    expect(upstream.last.method).toBe('PUT');
    expect(upstream.last.url.pathname).toBe('/api/v1/transactions/55');
    expect(upstream.last.json).toEqual({ competence: '05/2026', date_payment: null });
    upstream.next(jsonResponse({ ok: true }));
    await session.call('advbox_atualizar_transacao', { id: 55, date_payment: '11/05/2026' });
    expect(upstream.last.json).toEqual({ date_payment: '2026-05-11' });
  });

  it('acesso avançado valida o caminho e não permite sair da API', async () => {
    const { rt, upstream } = await makeHarness();
    const session = await connect(rt, 'operador');
    for (const caminho of ['https://evil.com/x', '//evil.com/x', '/../../admin', 'customers', '/customers?x=1', '/a b']) {
      const result = await session.call('advbox_consulta_avancada', { caminho });
      expect(result.isError, caminho).toBe(true);
    }
    expect(upstream.calls.length).toBe(0);
    upstream.next(jsonResponse({ id: 3 }));
    await session.call('advbox_consulta_avancada', { caminho: '/transactions/3', consulta: { detalhe: true } });
    expect(upstream.last.url.href).toBe('https://app.advbox.com.br/api/v1/transactions/3?detalhe=true');
    upstream.next(jsonResponse({ ok: true }));
    await session.call('advbox_escrita_avancada', { metodo: 'PUT', caminho: '/posts/3', corpo: { comments: 'ok' } });
    expect(upstream.last.method).toBe('PUT');
    expect(upstream.last.json).toEqual({ comments: 'ok' });
  });
});

describe('ADVBOX: falhas da API', () => {
  const cases: Array<[number, unknown, string]> = [
    [401, { error: 'Unauthenticated.' }, 'autenticacao'],
    [403, { error: 'Forbidden' }, 'permissao'],
    [404, { message: 'Not found' }, 'nao_encontrado'],
    [422, { errors: { name: ['obrigatório'] } }, 'validacao'],
    [400, { error: 'bad' }, 'validacao'],
    [500, { error: 'oops' }, 'servico_indisponivel'],
    [418, { error: 'teapot' }, 'resposta_invalida'],
  ];
  for (const [status, body, kind] of cases) {
    it(`HTTP ${status} vira erro "${kind}" com detalhes e orientação`, async () => {
      const { rt, upstream } = await makeHarness();
      const session = await connect(rt, 'operador');
      upstream.next(jsonResponse(body, status));
      const result = await session.call('advbox_criar_movimentacao', { lawsuit_id: 1, date: '2026-01-01', description: 'x' });
      expect(result.isError).toBe(true);
      expect(result.payload.erro).toMatchObject({ tipo: kind, servico: 'advbox', status_http: status, detalhes: body });
      expect(upstream.calls.length).toBe(1); // escrita nunca é repetida
    });
  }

  it('nunca vaza o token em mensagens de erro', async () => {
    const { rt, upstream } = await makeHarness();
    const session = await connect(rt);
    upstream.next(jsonResponse({ error: 'Unauthenticated.' }, 401));
    const result = await session.call('advbox_listar_clientes', {});
    expect(result.text).not.toContain(ADVBOX_TOKEN);
  });

  it('leitura: repete em 502/503/504 e em falha de rede, até 3 tentativas', async () => {
    const { rt, upstream, clock } = await makeHarness();
    const session = await connect(rt);
    upstream.next(jsonResponse({}, 503)).next(() => {
      throw new TypeError('fetch failed');
    });
    upstream.next(jsonResponse([{ id: 1 }]));
    const ok = await session.call('advbox_listar_clientes', {});
    expect(ok.isError).toBe(false);
    expect(upstream.calls.length).toBe(3);
    expect(clock.sleeps.filter((ms) => ms >= 500).length).toBe(2);

    upstream.always(() => jsonResponse({}, 502));
    const failed = await session.call('advbox_listar_clientes', {});
    expect(failed.payload.erro.tipo).toBe('servico_indisponivel');
    expect(upstream.calls.length).toBe(6);
  });

  it('escrita: falha de rede não é repetida e sinaliza resultado incerto', async () => {
    const { rt, upstream } = await makeHarness();
    const session = await connect(rt, 'operador');
    upstream.next(() => {
      throw new TypeError('fetch failed');
    });
    const result = await session.call('advbox_criar_cliente', { name: 'X', users_id: 1, customers_origins_id: 1 });
    expect(result.payload.erro).toMatchObject({ tipo: 'rede', resultado_incerto: true });
    expect(result.payload.erro.orientacao).toContain('NÃO repita');
    expect(upstream.calls.length).toBe(1);
  });

  it('tempo esgotado é reportado como tal', async () => {
    const { rt, upstream } = await makeHarness();
    const session = await connect(rt, 'operador');
    upstream.next(() => {
      throw new DOMException('timeout', 'TimeoutError');
    });
    const result = await session.call('advbox_criar_movimentacao', { lawsuit_id: 1, date: '2026-01-01', description: 'x' });
    expect(result.payload.erro).toMatchObject({ tipo: 'tempo_esgotado', resultado_incerto: true });
  });

  it('429 com espera curta é aguardado e repetido; com espera longa vira erro e pausa o serviço', async () => {
    const { rt, upstream, clock } = await makeHarness();
    const session = await connect(rt);
    upstream.next(jsonResponse({ message: 'Too Many Attempts.' }, 429, { 'retry-after': '3' }));
    upstream.next(jsonResponse([{ id: 1 }]));
    const ok = await session.call('advbox_listar_clientes', {});
    expect(ok.isError).toBe(false);
    expect(clock.sleeps).toContain(3_250);

    upstream.next(jsonResponse({ message: 'Too Many Attempts.' }, 429, { 'retry-after': '45' }));
    const limited = await session.call('advbox_listar_clientes', {});
    expect(limited.payload.erro).toMatchObject({ tipo: 'limite_requisicoes', tentar_novamente_em_segundos: 45 });
    const callsBefore = upstream.calls.length;
    const blocked = await session.call('advbox_listar_processos', {});
    expect(blocked.payload.erro.tipo).toBe('limite_requisicoes');
    expect(upstream.calls.length).toBe(callsBefore); // em pausa: nada sai para a rede
    clock.advance(46_000);
    upstream.next(jsonResponse([]));
    expect((await session.call('advbox_listar_processos', {})).isError).toBe(false);
  });

  it('página HTML (login) é tratada como resposta inválida', async () => {
    const { rt, upstream } = await makeHarness();
    const session = await connect(rt);
    upstream.next(new Response('<!DOCTYPE html><html><title>ADVBOX - Login</title></html>', { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } }));
    const result = await session.call('advbox_listar_clientes', {});
    expect(result.payload.erro.tipo).toBe('resposta_invalida');
    upstream.next(new Response(null, { status: 302, headers: { location: 'https://app.advbox.com.br/login' } }));
    const redirected = await session.call('advbox_listar_clientes', {});
    expect(redirected.payload.erro.tipo).toBe('resposta_invalida');
  });

  it('respostas enormes são cortadas com aviso explícito', async () => {
    const { rt, upstream } = await makeHarness({ MCP_MAX_RESPONSE_CHARS: '4000' });
    const session = await connect(rt);
    upstream.next(jsonResponse({ data: Array.from({ length: 500 }, (_, i) => ({ id: i, name: `Cliente número ${i}`, notes: 'n'.repeat(80) })) }));
    const result = await session.call('advbox_listar_clientes', { limit: 500 });
    expect(result.text.length).toBeLessThan(5_000);
    expect(result.payload.meta.truncado.itens_omitidos).toBeGreaterThan(0);
    expect(result.payload.dados.data.length).toBe(result.payload.meta.truncado.itens_retornados);
  });

  it('ritmo: respeita o teto por minuto sem estourar a API', async () => {
    const { rt, upstream } = await makeHarness({ ADVBOX_RATE_LIMIT_PER_MINUTE: '5' });
    const session = await connect(rt);
    upstream.always(() => jsonResponse([]));
    const outcomes = [];
    for (let i = 0; i < 7; i += 1) outcomes.push(await session.call('advbox_listar_clientes', {}));
    expect(outcomes.filter((outcome) => !outcome.isError).length).toBe(5);
    expect(outcomes[5]?.payload.erro.tipo).toBe('limite_requisicoes');
    expect(upstream.calls.length).toBe(5);
  });
});
