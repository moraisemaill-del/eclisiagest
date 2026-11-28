import { describe, expect, it } from 'vitest';
import { AppError } from '../src/core/errors.js';
import {
  CATALOG_META,
  allOperations,
  findOperation,
  normalizePath,
  operationDetails,
  operationId,
  planBody,
  requireOperation,
  searchOperations,
  validateQuery,
} from '../src/legalmail/catalog.js';
import { policyFor, referencedOperationIds } from '../src/legalmail/policy.js';
import { SHORTCUTS } from '../src/legalmail/tools.js';
import { LEGALMAIL_KEY, connect, jsonResponse, makeHarness } from './helpers.js';

const op = (method: string, path: string) => requireOperation(method, path);

describe('LegalMail: catálogo', () => {
  it('contém todas as operações da especificação, com documentação', () => {
    expect(allOperations().length).toBe(CATALOG_META.operation_count);
    expect(allOperations().length).toBeGreaterThan(100);
    for (const operation of allOperations()) {
      const details = operationDetails(operationId(operation));
      expect(details, operationId(operation)).toBeDefined();
      // `api_key` nunca é exposta como parâmetro: o servidor a injeta.
      expect(operation.q.some((q) => q.n === 'api_key')).toBe(false);
    }
  });

  it('normaliza caminhos e recusa URLs completas e query strings', () => {
    expect(normalizePath('lawsuit/detail')).toBe('/api/v1/lawsuit/detail');
    expect(normalizePath('/API/V1/Lawsuit/Detail/')).toBe('/api/v1/lawsuit/detail');
    expect(normalizePath('/api/v1/balance')).toBe('/api/v1/balance');
    for (const bad of ['https://evil.com/api/v1/balance', '/api/v1/balance?api_key=x', '', ' ', '/api/v1/a b', '/x#y']) {
      expect(() => normalizePath(bad), bad).toThrow(AppError);
    }
    expect(findOperation('get', 'balance')?.s).toContain('saldo');
  });

  it('orienta quando o método ou o endpoint não existe', () => {
    const wrongMethod = (() => {
      try {
        requireOperation('DELETE', '/api/v1/balance');
      } catch (error) {
        return error as AppError;
      }
      return null;
    })();
    expect(wrongMethod?.kind).toBe('validacao');
    expect(JSON.stringify(wrongMethod?.details)).toContain('GET');
    const missing = (() => {
      try {
        requireOperation('GET', '/api/v1/lawsuit/detalhe');
      } catch (error) {
        return error as AppError;
      }
      return null;
    })();
    expect(missing?.kind).toBe('nao_encontrado');
    expect(JSON.stringify(missing?.details)).toContain('/api/v1/lawsuit/');
  });

  it('busca por palavras em português, sem acento, por caminho, tag e método', () => {
    const top = (termo: string) => searchOperations({ termo, limite: 5 }).map(operationId);
    expect(top('intimações')).toContain('GET /api/v1/notices');
    expect(top('saldo creditos')[0]).toBe('GET /api/v1/balance');
    expect(top('protocolar petição intermediária')).toContain('POST /api/v1/pleading/send');
    expect(top('lawsuit detail')[0]).toBe('GET /api/v1/lawsuit/detail');
    expect(searchOperations({ tag: 'tasks', metodo: 'DELETE', limite: 50 }).every((o) => o.m === 'DELETE' && o.t.includes('Tasks'))).toBe(true);
    expect(searchOperations({ termo: 'zzzzqqqq' })).toEqual([]);
  });

  it('valida a query: desconhecidos, obrigatórios, tipos, enum e datas', () => {
    const detail = op('GET', '/api/v1/lawsuit/detail');
    expect(validateQuery(detail, { idprocessos: '45211' })).toEqual({ idprocessos: '45211' });
    expect(validateQuery(detail, { idprocessos: 45211, numero_processo: undefined })).toEqual({ idprocessos: '45211' });
    expect(() => validateQuery(detail, { idprocessos: 'abc' })).toThrow(/número inteiro/);
    expect(() => validateQuery(detail, { processo: 1 })).toThrow(/desconhecido/);
    // A chave de API e o método HTTP nunca vêm de quem chama, em nenhuma grafia
    // (o PHP trata `api.key`, `api key` e `api[key` como `api_key`).
    for (const reserved of ['api_key', 'API_KEY', 'api_key[]', 'Api-Key', 'apikey', 'api.key', 'api[key', ' api key', '_method', '_METHOD', '_token']) {
      expect(() => validateQuery(detail, { idprocessos: 1, [reserved]: 'x' }, { allowUndocumented: true }), reserved).toThrow(/não é permitido/);
      expect(() => validateQuery(detail, { idprocessos: 1, [reserved]: 'x' }), reserved).toThrow(/não é permitido/);
    }
    // Nomes estranhos não passam nem com a liberação de parâmetros não documentados.
    for (const odd of ['a[b]', 'x.y', '9lives', 'a b', 'a&b=c']) {
      expect(() => validateQuery(detail, { idprocessos: 1, [odd]: 'x' }, { allowUndocumented: true }), odd).toThrow(/desconhecido/);
    }
    expect(validateQuery(detail, { idprocessos: 1, 'filtro_novo[]': 'x' }, { allowUndocumented: true })).toEqual({ idprocessos: '1', 'filtro_novo[]': 'x' });
    expect(() => validateQuery(detail, { idprocessos: { a: 1 } })).toThrow(/valor simples/);

    const file = op('POST', '/api/v1/complaintsandpleadings/file');
    expect(() => validateQuery(file, { idpeticoes: 1 })).toThrow(/obrigatório ausente: `idprocessos`/);

    const notices = op('GET', '/api/v1/notices');
    expect(validateQuery(notices, { ordem: 'DESC' })).toEqual({ ordem: 'desc' });
    expect(() => validateQuery(notices, { ordem: 'aleatoria' })).toThrow(/asc \| desc/);

    const filings = op('GET', '/api/v1/filings');
    expect(validateQuery(filings, { status: 'com pendencias' })).toEqual({ status: 'Com pendências' });

    const dated = allOperations().find((o) => o.q.some((q) => q.f === 'date'));
    const dateParam = dated?.q.find((q) => q.f === 'date');
    if (!dated || !dateParam) throw new Error('esperava ao menos um parâmetro de data');
    const required = Object.fromEntries(dated.q.filter((q) => q.r).map((q) => [q.n, '1']));
    expect(validateQuery(dated, { ...required, [dateParam.n]: '05/03/2026' })[dateParam.n]).toBe('2026-03-05');
    expect(() => validateQuery(dated, { ...required, [dateParam.n]: '2026-02-30' })).toThrow(/data válida/);
  });

  it('planeja o corpo: JSON, multipart, obrigatórios e campos de arquivo', () => {
    const status = op('POST', '/api/v1/complaintsandpleadings/status');
    expect(planBody(status, { corpo: { idpeticoes: 1 } })).toEqual({ kind: 'json', value: { idpeticoes: 1 } });
    expect(() => planBody(status, {})).toThrow(/`corpo` é obrigatório/);
    expect(() => planBody(status, { corpo: {} })).toThrow(/idpeticoes/);
    expect(() => planBody(status, { corpo: { idpeticoes: 1 }, arquivos: [{ campo: 'file' }] })).toThrow(/não aceita arquivos/);

    const cancel = op('POST', '/api/v1/complaintsandpleadings/cancel');
    expect(planBody(cancel, {})).toEqual({ kind: 'none' });
    expect(() => planBody(cancel, { corpo: { x: 1 } })).toThrow(/não aceita corpo/);

    const mainFile = op('POST', '/api/v1/complaintsandpleadings/file');
    expect(planBody(mainFile, { arquivos: [{ campo: 'file' }] }).kind).toBe('multipart');
    expect(() => planBody(mainFile, {})).toThrow(/nenhum dado enviado/);
    expect(() => planBody(mainFile, { arquivos: [{ campo: 'arquivo' }] })).toThrow(/campo de arquivo desconhecido/);
    expect(() => planBody(mainFile, { arquivos: [{ campo: 'file' }, { campo: 'file' }] })).toThrow(/apenas um arquivo/);

    const note = op('POST', '/api/v1/notes');
    expect(planBody(note, { corpo: { fk_processo: 1, texto: 'oi' } }).kind).toBe('json');
    const multipart = planBody(note, { formulario: { fk_processo: 1, texto: 'oi' }, arquivos: [{ campo: 'arquivos' }, { campo: 'arquivos' }] });
    expect(multipart).toMatchObject({ kind: 'multipart', fields: { fk_processo: '1', texto: 'oi' } });
    expect(() => planBody(note, { formulario: { texto: 'oi' }, arquivos: [{ campo: 'arquivos' }] })).toThrow(/fk_processo/);
    expect(() => planBody(note, { formulario: { fk_processo: 1, texto: 'oi', extra: 1 }, arquivos: [{ campo: 'arquivos' }] })).toThrow(/desconhecido: `extra`/);

    const batch = op('POST', '/api/v1/notes/batch');
    const batchPlan = planBody(batch, { formulario: { fk_processo: [1, 2, 3], texto: 'oi' }, arquivos: [{ campo: 'arquivos' }] });
    expect(batchPlan).toMatchObject({ fields: { fk_processo: '1,2,3' } });
  });
});

describe('LegalMail: política de acesso', () => {
  it('toda regra da política aponta para uma operação que existe no catálogo', () => {
    const ids = new Set(allOperations().map(operationId));
    for (const id of referencedOperationIds()) expect(ids.has(id), id).toBe(true);
    for (const shortcut of SHORTCUTS) {
      expect(ids.has(shortcut.operationId), shortcut.operationId).toBe(true);
      expect(policyFor(shortcut.operationId).classe).toBe('leitura');
    }
  });

  it('classifica as operações críticas como esperado', () => {
    expect(policyFor('GET /api/v1/notices')).toMatchObject({ classe: 'leitura', papel_minimo: 'leitura', exige_confirmacao: false });
    expect(policyFor('POST /api/v1/complaintsandpleadings/status')).toMatchObject({ classe: 'leitura' });
    expect(policyFor('POST /api/v1/notes')).toMatchObject({ classe: 'escrita', papel_minimo: 'operador', exige_confirmacao: false });
    expect(policyFor('DELETE /api/v1/notes')).toMatchObject({ classe: 'escrita', exige_confirmacao: true });
    expect(policyFor('POST /api/v1/uploads/request')).toMatchObject({ classe: 'escrita', exige_confirmacao: true });
    for (const id of ['POST /api/v1/complaint/send', 'POST /api/v1/pleading/send', 'POST /api/v1/complaintsandpleadings/cancel', 'POST /api/v1/lawsuit/delete', 'DELETE /api/v1/party', 'POST /api/v1/users', 'DELETE /api/v1/users', 'PUT /api/v1/workspace/certificates/authorized']) {
      expect(policyFor(id), id).toMatchObject({ classe: 'sensivel', papel_minimo: 'admin', exige_confirmacao: true });
    }
    for (const id of ['POST /api/v1/certificate', 'POST /api/v1/courts-systems', 'PUT /api/v1/courts-systems']) {
      expect(policyFor(id).classe, id).toBe('bloqueada');
    }
  });

  it('nenhuma operação que altera dados é tratada como leitura e todo DELETE pede confirmação', () => {
    for (const operation of allOperations()) {
      const id = operationId(operation);
      const policy = policyFor(id);
      if (operation.m === 'PUT' || operation.m === 'DELETE') expect(policy.classe, id).not.toBe('leitura');
      if (operation.m === 'DELETE') expect(policy.exige_confirmacao, id).toBe(true);
      if (operation.m === 'GET') expect(policy.classe, id).toBe('leitura');
      if (operation.hauth) expect(policy.classe, id).toBe('bloqueada');
    }
  });
});

describe('LegalMail: consultas', () => {
  it('atalhos gerados do catálogo chamam o endpoint certo com a api_key injetada', async () => {
    const { rt, upstream } = await makeHarness();
    const session = await connect(rt, 'leitura');
    const names = await session.toolNames();
    for (const shortcut of SHORTCUTS) expect(names).toContain(shortcut.name);

    upstream.next(jsonResponse({ saldo_disponivel: 42.5 }, 200, { 'x-ratelimit-limit': '120', 'x-ratelimit-remaining': '119' }));
    const balance = await session.call('legalmail_saldo', {});
    expect(balance.isError).toBe(false);
    expect(balance.payload.dados.saldo_disponivel).toBe(42.5);
    expect(balance.payload.meta).toMatchObject({ operacao: 'GET /api/v1/balance', status_http: 200, requisicoes_restantes_no_minuto: 119 });
    expect(upstream.last.url.href).toBe(`https://api.legalmail.com.br/api/v1/balance?api_key=${LEGALMAIL_KEY}`);
    expect(balance.text).not.toContain(LEGALMAIL_KEY);

    upstream.next(jsonResponse([{ idprocessos: 45211 }]));
    const detail = await session.call('legalmail_detalhar_processo', { numero_processo: '1001272-96.2020.8.26.0100' });
    expect(detail.payload.meta.custo_padrao).toContain('R$ 0,05');
    expect(upstream.last.url.pathname).toBe('/api/v1/lawsuit/detail');
    expect(upstream.last.url.searchParams.get('numero_processo')).toBe('1001272-96.2020.8.26.0100');
  });

  it('consulta genérica valida antes de enviar e recusa operações de escrita', async () => {
    const { rt, upstream } = await makeHarness();
    const session = await connect(rt, 'leitura');
    const unknown = await session.call('legalmail_consultar', { caminho: '/api/v1/notices', consulta: { tribunal_x: 'TJSP' } });
    expect(unknown.payload.erro.tipo).toBe('validacao');
    expect(unknown.payload.erro.detalhes.parametros_aceitos.length).toBeGreaterThan(5);
    expect(unknown.payload.erro.orientacao).toContain('aceitar_parametros_nao_documentados');
    expect(upstream.calls.length).toBe(0);
    // Liberação explícita: o parâmetro segue, e a resposta avisa que não foi validado.
    upstream.next(jsonResponse([]));
    const allowed = await session.call('legalmail_consultar', { caminho: '/api/v1/notices', consulta: { tribunal_x: 'TJSP', api_key: 'x' }, aceitar_parametros_nao_documentados: true });
    expect(allowed.isError).toBe(true); // api_key nunca é aceita, nem com a liberação
    const passed = await session.call('legalmail_consultar', { caminho: '/api/v1/notices', consulta: { tribunal_x: 'TJSP' }, aceitar_parametros_nao_documentados: true });
    expect(passed.payload.meta.parametros_nao_documentados).toContain('tribunal_x');
    expect(upstream.last.url.searchParams.get('tribunal_x')).toBe('TJSP');
    upstream.calls.length = 0;
    const write = await session.call('legalmail_consultar', { caminho: '/api/v1/notes', metodo: 'POST', corpo: { fk_processo: 1, texto: 'x' } });
    expect(write.payload.erro.orientacao).toContain('legalmail_executar');
    const blocked = await session.call('legalmail_consultar', { caminho: '/api/v1/certificate', metodo: 'POST' });
    expect(blocked.payload.erro.tipo).toBe('bloqueado');
    expect(upstream.calls.length).toBe(0);

    upstream.next(jsonResponse(3));
    const status = await session.call('legalmail_consultar', { caminho: 'complaintsandpleadings/status', metodo: 'POST', corpo: { idpeticoes: 1230891 } });
    expect(status.payload.dados).toBe(3);
    expect(upstream.last.method).toBe('POST');
    expect(upstream.last.json).toEqual({ idpeticoes: 1230891 });
  });

  it('busca e descrição de endpoints não tocam a rede', async () => {
    const { rt, upstream } = await makeHarness();
    const session = await connect(rt, 'leitura');
    const tags = await session.call('legalmail_buscar_endpoints', {});
    expect(tags.payload.dados.total_de_operacoes).toBe(CATALOG_META.operation_count);
    const found = await session.call('legalmail_buscar_endpoints', { termo: 'protocolar petição inicial' });
    const send = found.payload.dados.find((entry: { caminho: string }) => entry.caminho === '/api/v1/complaint/send');
    expect(send).toMatchObject({ metodo: 'POST', classe: 'sensivel', exige_confirmacao: true });
    expect(send.custo_padrao).toContain('0,85');
    const described = await session.call('legalmail_descrever_endpoint', { metodo: 'POST', caminho: '/api/v1/pleading/send' });
    expect(described.payload.dados.politica_de_acesso).toMatchObject({ classe: 'sensivel', papel_minimo: 'admin' });
    expect(described.payload.dados.descricao.length).toBeGreaterThan(1000);
    expect(described.payload.meta.truncado).toBeUndefined();
    const everything = await session.call('legalmail_descrever_endpoint', { metodo: 'PUT', caminho: '/api/v1/complaint' });
    expect(everything.payload.meta.truncado).toBeUndefined();
    expect(upstream.calls.length).toBe(0);
  });

  it('arquivos binários não são despejados no contexto, salvo pedido explícito e pequeno', async () => {
    const { rt, upstream } = await makeHarness();
    const session = await connect(rt, 'leitura');
    const pdf = () => new Response(new Uint8Array([37, 80, 68, 70, 45]), { status: 200, headers: { 'content-type': 'application/pdf', 'content-disposition': 'attachment; filename="Procurao.pdf"' } });
    upstream.next(pdf());
    const plain = await session.call('legalmail_consultar', { caminho: '/api/v1/docs/download', consulta: { id: 9 } });
    expect(plain.payload.dados).toMatchObject({ arquivo_binario: true, tipo: 'application/pdf', nome: 'Procurao.pdf', tamanho_bytes: 5 });
    expect(plain.payload.dados.conteudo_base64).toBeUndefined();
    upstream.next(pdf());
    const inline = await session.call('legalmail_consultar', { caminho: '/api/v1/docs/download', consulta: { id: 9, format: 'PDF' }, incluir_binario_base64: true });
    expect(inline.payload.dados.conteudo_base64).toBe('JVBERi0=');
    expect(upstream.last.url.searchParams.get('format')).toBe('pdf');
  });
});

describe('LegalMail: escritas e confirmação', () => {
  it('escrita simples (operador) vai direto, com corpo JSON', async () => {
    const { rt, upstream } = await makeHarness();
    const session = await connect(rt, 'operador');
    upstream.next(jsonResponse({ id: 10 }, 201));
    const result = await session.call('legalmail_executar', { metodo: 'POST', caminho: '/api/v1/notes', corpo: { fk_processo: 45211, texto: 'Ligar para o cliente' } });
    expect(result.isError).toBe(false);
    expect(upstream.last.method).toBe('POST');
    expect(upstream.last.json).toEqual({ fk_processo: 45211, texto: 'Ligar para o cliente' });
    const stray = await session.call('legalmail_executar', { metodo: 'POST', caminho: '/api/v1/notes', corpo: { fk_processo: 1, texto: 'x' }, confirmacao: 'c1.1.abc' });
    expect(stray.payload.erro.mensagem).toContain('não usa confirmação');
  });

  it('operação sensível exige papel admin', async () => {
    const { rt, upstream } = await makeHarness();
    const session = await connect(rt, 'operador');
    const result = await session.call('legalmail_executar', { metodo: 'POST', caminho: '/api/v1/pleading/send', consulta: { idpeticoes: 1, idprocessos: 2 }, corpo: { solicitantes: [{ id: 1 }] } });
    expect(result.payload.erro).toMatchObject({ tipo: 'permissao' });
    expect(result.payload.erro.mensagem).toContain('admin');
    expect(upstream.calls.length).toBe(0);
  });

  it('operações bloqueadas nunca são executadas, nem por admin', async () => {
    const { rt, upstream } = await makeHarness();
    const session = await connect(rt, 'admin');
    for (const [metodo, caminho] of [['POST', '/api/v1/certificate'], ['POST', '/api/v1/courts-systems'], ['PUT', '/api/v1/courts-systems']]) {
      const result = await session.call('legalmail_executar', { metodo, caminho, formulario: { idusuarios: 1, tribunal: 'TJSP', sistema: 'esaj', senha: 'x' } });
      expect(result.payload.erro.tipo, `${metodo} ${caminho}`).toBe('bloqueado');
    }
    expect(upstream.calls.length).toBe(0);
  });

  it('protocolo: 1ª chamada não executa; 2ª só com token e parâmetros idênticos', async () => {
    const { rt, upstream, clock } = await makeHarness();
    const session = await connect(rt, 'admin', 'gerson');
    const args = { metodo: 'POST', caminho: '/api/v1/pleading/send', consulta: { idpeticoes: 698083, idprocessos: 45211, fk_peca: 12 }, corpo: { solicitantes: [{ id: 5 }] } };

    const preview = await session.call('legalmail_executar', args);
    expect(preview.isError).toBe(false);
    expect(preview.payload).toMatchObject({ status: 'confirmacao_necessaria', nada_foi_executado: true, operacao: 'POST /api/v1/pleading/send', expira_em_segundos: 600 });
    expect(preview.payload.custo_padrao).toContain('0,25');
    expect(preview.payload.avisos.join(' ')).toContain('PROTOCOLA');
    expect(preview.payload.o_que_sera_enviado.consulta).toEqual({ idpeticoes: '698083', idprocessos: '45211', fk_peca: '12' });
    expect(upstream.calls.length).toBe(0);
    const token: string = preview.payload.token_confirmacao;

    // Parâmetro alterado depois da confirmação: recusado.
    const tampered = await session.call('legalmail_executar', { ...args, consulta: { ...args.consulta, fk_peca: 13 }, confirmacao: token });
    expect(tampered.payload.erro.mensagem).toContain('parâmetros mudaram');
    // Token inventado: recusado.
    const forged = await session.call('legalmail_executar', { ...args, confirmacao: 'c1.9999999999.AAAA' });
    expect(forged.isError).toBe(true);
    // Token de outro usuário: recusado.
    const other = await connect(rt, 'admin', 'outra-pessoa');
    const stolen = await other.call('legalmail_executar', { ...args, confirmacao: token });
    expect(stolen.payload.erro.mensagem).toContain('parâmetros mudaram');
    expect(upstream.calls.length).toBe(0);

    upstream.next(jsonResponse({ status: 'success', idpeticoes: 698083 }));
    const done = await session.call('legalmail_executar', { ...args, confirmacao: token });
    expect(done.isError).toBe(false);
    expect(upstream.calls.length).toBe(1);
    expect(upstream.last.url.searchParams.get('fk_peca')).toBe('12');
    expect(upstream.last.json).toEqual({ solicitantes: [{ id: 5 }] });

    // Token vencido: recusado.
    clock.advance(11 * 60_000);
    const expired = await session.call('legalmail_executar', { ...args, confirmacao: token });
    expect(expired.payload.erro.mensagem).toContain('expirado');
    expect(upstream.calls.length).toBe(1);
  });

  it('exclusões e escritas cobradas também pedem confirmação (operador)', async () => {
    const { rt, upstream } = await makeHarness();
    const session = await connect(rt, 'operador');
    const del = await session.call('legalmail_executar', { metodo: 'DELETE', caminho: '/api/v1/notes', corpo: { id: 7 } });
    expect(del.payload.status).toBe('confirmacao_necessaria');
    const paid = await session.call('legalmail_executar', { metodo: 'POST', caminho: '/api/v1/lawsuit/case-files/update', corpo: { idprocessos: 1 } });
    expect(paid.payload.status).toBe('confirmacao_necessaria');
    expect(paid.payload.custo_padrao).toContain('0,15');
    expect(upstream.calls.length).toBe(0);
  });

  it('corpo com "status":"error" e HTTP 200 é sinalizado como falha', async () => {
    const { rt, upstream } = await makeHarness();
    const session = await connect(rt, 'admin');
    const args = { metodo: 'POST', caminho: '/api/v1/complaintsandpleadings/cancel', consulta: { idpeticoes: 5 } };
    const preview = await session.call('legalmail_executar', args);
    upstream.next(jsonResponse({ status: 'error', message: 'Petição já protocolada.' }));
    const result = await session.call('legalmail_executar', { ...args, confirmacao: preview.payload.token_confirmacao });
    expect(result.payload.meta.atencao).toContain('ERRO');
  });

  it('upload multipart: base64 e URL, com campos de formulário', async () => {
    const { rt, upstream } = await makeHarness();
    const session = await connect(rt, 'operador');
    upstream.next(jsonResponse({ status: 'success' }));
    const main = await session.call('legalmail_executar', {
      metodo: 'POST',
      caminho: '/api/v1/complaintsandpleadings/file',
      consulta: { idpeticoes: 10, idprocessos: 20 },
      arquivos: [{ campo: 'file', nome_arquivo: 'peticao.pdf', conteudo_base64: 'JVBERi0=' }],
    });
    expect(main.isError).toBe(false);
    const form = upstream.last.form;
    expect(form).toBeInstanceOf(FormData);
    const file = form?.get('file') as File;
    expect(file.name).toBe('peticao.pdf');
    expect(file.type).toBe('application/pdf');
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(new Uint8Array([37, 80, 68, 70, 45]));
    expect(upstream.last.headers.get('content-type')).toBeNull(); // o runtime define o boundary

    // Vários arquivos no mesmo campo vão como array; o download por URL vem antes do envio.
    upstream.next(new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { 'content-type': 'image/png' } }));
    upstream.next(jsonResponse({ id: 77 }));
    const note = await session.call('legalmail_executar', {
      metodo: 'POST',
      caminho: '/api/v1/notes',
      formulario: { fk_processo: 45211, texto: 'Comprovantes' },
      arquivos: [
        { campo: 'arquivos', nome_arquivo: 'a.txt', conteudo_base64: 'aGk=' },
        { campo: 'arquivos', url: 'https://arquivos.exemplo.com/recibo.png' },
      ],
    });
    expect(note.isError).toBe(false);
    const noteForm = upstream.last.form;
    expect(noteForm?.get('fk_processo')).toBe('45211');
    expect(noteForm?.get('texto')).toBe('Comprovantes');
    const sent = noteForm?.getAll('arquivos[]') as File[];
    expect(sent.map((f) => f.name)).toEqual(['a.txt', 'recibo.png']);
    expect(upstream.last.url.searchParams.get('api_key')).toBe(LEGALMAIL_KEY);

    const before = upstream.calls.length;
    const invalid = await session.call('legalmail_executar', {
      metodo: 'POST',
      caminho: '/api/v1/complaintsandpleadings/file',
      consulta: { idpeticoes: 10, idprocessos: 20 },
      arquivos: [{ campo: 'file', nome_arquivo: 'x.pdf', url: 'http://inseguro.exemplo.com/x.pdf' }],
    });
    expect(invalid.payload.erro.mensagem).toContain('https');
    expect(upstream.calls.length).toBe(before);
  });
});

describe('LegalMail: limites e falhas', () => {
  it('429 NUNCA é repetido: pausa o serviço e repassa as instruções da API', async () => {
    const { rt, upstream, clock } = await makeHarness();
    const session = await connect(rt, 'leitura');
    const body = { error: 'Rate limit exceeded', violations: 1, violation_threshold: 3, retry_after_seconds: 62, ai_agent_instructions: 'PARE a rajada de requisições agora.' };
    upstream.next(jsonResponse(body, 429, { 'retry-after': '62' }));
    const limited = await session.call('legalmail_saldo', {});
    expect(limited.payload.erro).toMatchObject({ tipo: 'limite_requisicoes', status_http: 429, tentar_novamente_em_segundos: 62 });
    expect(limited.payload.erro.detalhes.ai_agent_instructions).toContain('PARE');
    expect(upstream.calls.length).toBe(1);

    // Durante a pausa nenhuma chamada sai — nem para outro endpoint.
    for (const tool of ['legalmail_saldo', 'legalmail_listar_processos', 'legalmail_listar_protocolos']) {
      const blocked = await session.call(tool, {});
      expect(blocked.payload.erro.tipo).toBe('limite_requisicoes');
    }
    expect(upstream.calls.length).toBe(1);
    expect(rt.gates.legalmail.state().em_pausa).toBe(true);

    clock.advance(63_000);
    upstream.next(jsonResponse({ saldo_disponivel: 1 }));
    expect((await session.call('legalmail_saldo', {})).isError).toBe(false);
  });

  it('bloqueio por polling usa o prazo informado no corpo', async () => {
    const { rt, upstream } = await makeHarness();
    const session = await connect(rt, 'leitura');
    upstream.next(jsonResponse({ error: 'Prática de polling detectada', blocked_until: '2026-04-17 05:10:00', retry_after_seconds: 567, level: 1 }, 429));
    const result = await session.call('legalmail_saldo', {});
    expect(result.payload.erro.tentar_novamente_em_segundos).toBe(567);
    expect(rt.gates.legalmail.state().pausa_restante_segundos).toBe(567);
  });

  it('orçamento baixo aciona pausa preventiva de 60s', async () => {
    const { rt, upstream } = await makeHarness();
    const session = await connect(rt, 'leitura');
    upstream.next(jsonResponse({ saldo_disponivel: 1 }, 200, { 'x-ratelimit-limit': '120', 'x-ratelimit-remaining': '12' }));
    expect((await session.call('legalmail_saldo', {})).isError).toBe(false);
    const next = await session.call('legalmail_saldo', {});
    expect(next.payload.erro).toMatchObject({ tipo: 'limite_requisicoes', tentar_novamente_em_segundos: 60 });
    expect(upstream.calls.length).toBe(1);
  });

  it('mantém no máximo 1 requisição por segundo', async () => {
    const { rt, upstream, clock } = await makeHarness();
    const session = await connect(rt, 'leitura');
    upstream.always(() => jsonResponse({ ok: true }, 200, { 'x-ratelimit-limit': '120', 'x-ratelimit-remaining': '100' }));
    const startedAt: number[] = [];
    for (let i = 0; i < 5; i += 1) {
      await session.call('legalmail_saldo', {});
      startedAt.push(clock.now());
    }
    for (let i = 1; i < startedAt.length; i += 1) {
      expect((startedAt[i] as number) - (startedAt[i - 1] as number)).toBeGreaterThanOrEqual(1_000);
    }
    expect(upstream.calls.length).toBe(5);
  });

  const cases: Array<[number, unknown, string]> = [
    [400, { error: 'Missing field: idpeticoes' }, 'validacao'],
    [401, { error: 'API key not provided' }, 'autenticacao'],
    [402, { error: 'Insufficient balance', saldo_disponivel: 0.01, custo_requisicao: 0.05 }, 'saldo_insuficiente'],
    [403, { error: 'Módulo indisponível' }, 'permissao'],
    [404, { error: 'API key not found' }, 'autenticacao'],
    [404, { error: 'Processo não encontrado' }, 'nao_encontrado'],
    [409, { error: 'Ainda não há recibo' }, 'conflito'],
    [422, { error: 'perfil_obrigatorio', campo: 'perfil_acesso' }, 'validacao'],
  ];
  for (const [status, body, kind] of cases) {
    it(`HTTP ${status} (${JSON.stringify(body).slice(0, 40)}) vira "${kind}"`, async () => {
      const { rt, upstream } = await makeHarness();
      const session = await connect(rt, 'leitura');
      upstream.next(jsonResponse(body, status));
      const result = await session.call('legalmail_detalhar_processo', { idprocessos: 1 });
      expect(result.isError).toBe(true);
      expect(result.payload.erro).toMatchObject({ tipo: kind, servico: 'legalmail', status_http: status, detalhes: body });
      expect(result.text).not.toContain(LEGALMAIL_KEY);
      expect(upstream.calls.length).toBe(1);
    });
  }

  it('leituras repetem em 503; escritas não, e avisam que o resultado é incerto', async () => {
    const { rt, upstream } = await makeHarness();
    const session = await connect(rt, 'operador');
    upstream.next(jsonResponse({}, 503)).next(jsonResponse({ saldo_disponivel: 3 }));
    expect((await session.call('legalmail_saldo', {})).isError).toBe(false);
    expect(upstream.calls.length).toBe(2);

    upstream.next(jsonResponse({ error: 'Internal' }, 500));
    const write = await session.call('legalmail_executar', { metodo: 'POST', caminho: '/api/v1/notes', corpo: { fk_processo: 1, texto: 'x' } });
    expect(write.payload.erro).toMatchObject({ tipo: 'servico_indisponivel', resultado_incerto: true });
    expect(upstream.calls.length).toBe(3);

    upstream.next(() => {
      throw new TypeError('fetch failed');
    });
    const network = await session.call('legalmail_executar', { metodo: 'POST', caminho: '/api/v1/notes', corpo: { fk_processo: 1, texto: 'x' } });
    expect(network.payload.erro).toMatchObject({ tipo: 'rede', resultado_incerto: true });
    expect(upstream.calls.length).toBe(4);
  });

  it('sem LEGALMAIL_API_KEY nenhuma ferramenta legalmail_* é registrada', async () => {
    const { rt } = await makeHarness({ LEGALMAIL_API_KEY: '' });
    const session = await connect(rt, 'admin');
    expect((await session.toolNames()).some((name) => name.startsWith('legalmail_'))).toBe(false);
  });
});

describe('servidor_status', () => {
  it('mostra integrações, papel e limites; testa conexões sob demanda', async () => {
    const { rt, upstream } = await makeHarness();
    const session = await connect(rt, 'leitura', 'estagio');
    const status = await session.call('servidor_status', {});
    expect(status.payload).toMatchObject({ usuario: 'estagio', nivel_de_acesso: 'leitura', integracoes: { advbox: { configurado: true }, legalmail: { configurado: true } } });
    expect(upstream.calls.length).toBe(0);
    upstream.next(jsonResponse({ users: [] })).next(jsonResponse({ error: 'API key not found' }, 404));
    const tested = await session.call('servidor_status', { testar_conexoes: true });
    expect(tested.payload.teste_de_conexao.advbox).toEqual({ ok: true });
    expect(tested.payload.teste_de_conexao.legalmail).toMatchObject({ ok: false, tipo: 'autenticacao' });
    expect(tested.text).not.toContain(LEGALMAIL_KEY);
  });
});
