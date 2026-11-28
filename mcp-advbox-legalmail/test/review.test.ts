/**
 * Regressões levantadas na revisão independente do código.
 * Cada teste reproduz o cenário exato que falhava antes da correção.
 */
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/core/config.js';
import { AppError, ConfigError } from '../src/core/errors.js';
import { assertSafeDownloadUrl, prepareFile } from '../src/core/files.js';
import { RateGate } from '../src/core/rateGate.js';
import { createHttpApp } from '../src/httpHandler.js';
import { pauseSecondsFor429 } from '../src/legalmail/client.js';
import type { UpstreamResult } from '../src/core/upstream.js';
import { ADVBOX_TOKEN, FakeClock, LEGALMAIL_KEY, connect, jsonResponse, makeHarness } from './helpers.js';

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 5));

/** Aguarda até a condição valer (ou falha depois de 2s), sem depender de tempos fixos. */
async function waitFor(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('condição não atingida a tempo');
    await tick();
  }
}

describe('revisão 1: nada sai para o LegalMail depois de um 429, nem o que já estava na fila', () => {
  it('chamadas simultâneas enfileiradas são recusadas quando a que está em voo volta 429', async () => {
    const { rt, upstream } = await makeHarness();
    const session = await connect(rt, 'leitura');
    const first = deferred<Response>();
    upstream.next(() => first.promise);
    upstream.always(() => jsonResponse({ saldo_disponivel: 1 }));

    const a = session.call('legalmail_saldo', {});
    await tick();
    const queued = [session.call('legalmail_listar_processos', {}), session.call('legalmail_listar_protocolos', {}), session.call('legalmail_saldo', {})];
    await tick();
    expect(upstream.calls.length).toBe(1); // só a primeira está em voo

    first.resolve(jsonResponse({ error: 'Rate limit exceeded', retry_after_seconds: 62 }, 429, { 'retry-after': '62' }));
    const results = await Promise.all([a, ...queued]);
    expect(results.map((r) => r.payload.erro?.tipo)).toEqual(['limite_requisicoes', 'limite_requisicoes', 'limite_requisicoes', 'limite_requisicoes']);
    expect(upstream.calls.length).toBe(1); // nenhuma das enfileiradas chegou à API
  });

  it('o mesmo vale para a pausa preventiva de orçamento baixo', async () => {
    const { rt, upstream } = await makeHarness();
    const session = await connect(rt, 'leitura');
    const first = deferred<Response>();
    upstream.next(() => first.promise);
    upstream.always(() => jsonResponse({ ok: true }));
    const a = session.call('legalmail_saldo', {});
    await tick();
    const b = session.call('legalmail_saldo', {});
    await tick();
    first.resolve(jsonResponse({ saldo_disponivel: 1 }, 200, { 'x-ratelimit-limit': '120', 'x-ratelimit-remaining': '3' }));
    expect((await a).isError).toBe(false);
    expect((await b).payload.erro.tipo).toBe('limite_requisicoes');
    expect(upstream.calls.length).toBe(1);
  });

  it('LegalMail atende uma chamada por vez e a fila tem tamanho máximo', async () => {
    const { rt, upstream } = await makeHarness();
    const session = await connect(rt, 'leitura');
    const gates = Array.from({ length: 5 }, () => deferred<Response>());
    for (const gate of gates) upstream.next(() => gate.promise);
    const calls = Array.from({ length: 7 }, () => session.call('legalmail_saldo', {}));
    await tick();
    expect(upstream.calls.length).toBe(1);
    // 1 em voo + 4 na fila; as duas excedentes são recusadas na hora.
    const overflow = await Promise.all(calls.slice(5));
    expect(overflow.map((r) => r.payload.erro?.tipo)).toEqual(['limite_requisicoes', 'limite_requisicoes']);
    for (let i = 0; i < 5; i += 1) {
      // Antes de liberar a i-ésima resposta, só i+1 chamadas tinham saído: uma por vez.
      expect(upstream.calls.length).toBe(i + 1);
      gates[i]?.resolve(jsonResponse({ n: i }, 200, { 'x-ratelimit-limit': '120', 'x-ratelimit-remaining': '100' }));
      await waitFor(() => upstream.calls.length === Math.min(i + 2, 5));
      await tick();
      expect(upstream.calls.length).toBe(Math.min(i + 2, 5));
    }
    const served = await Promise.all(calls.slice(0, 5));
    expect(served.map((r) => r.payload.dados.n)).toEqual([0, 1, 2, 3, 4]);
  });

  it('quem aguardava a vaga da janela reconfere a pausa depois de esperar (serviço sem fila)', async () => {
    const clock = new FakeClock();
    const gate = new RateGate({ service: 'advbox', maxPerWindow: 10, windowMs: 60_000, minIntervalMs: 2_000, maxWaitMs: 8_000 }, clock);
    await gate.acquire();
    // A pausa é decretada durante a espera desta chamada.
    const realSleep = clock.sleep.bind(clock);
    clock.sleep = async (ms: number) => {
      gate.pauseUntil(clock.now() + 60_000, 'HTTP 429');
      await realSleep(ms);
    };
    const error = await gate.acquire().catch((caught: unknown) => caught);
    expect((error as AppError).kind).toBe('limite_requisicoes');
    // A vaga reservada foi devolvida.
    expect(gate.state().requisicoes_na_janela).toBe(1);
  });

  it('uma falha libera a vez: a fila não trava', async () => {
    const { rt, upstream } = await makeHarness();
    const session = await connect(rt, 'leitura');
    upstream.next(() => {
      throw new TypeError('fetch failed');
    });
    upstream.next(() => {
      throw new TypeError('fetch failed');
    });
    upstream.next(() => {
      throw new TypeError('fetch failed');
    });
    const failed = await session.call('legalmail_saldo', {});
    expect(failed.payload.erro.tipo).toBe('rede');
    upstream.next(jsonResponse({ saldo_disponivel: 9 }));
    const ok = await session.call('legalmail_saldo', {});
    expect(ok.payload.dados.saldo_disponivel).toBe(9);
  });
});

describe('revisão 2: token de confirmação vale para uma única execução', () => {
  it('reenviar o mesmo token não repete o protocolo', async () => {
    const { rt, upstream } = await makeHarness();
    const session = await connect(rt, 'admin', 'gerson');
    const args = { metodo: 'POST', caminho: '/api/v1/pleading/send', consulta: { idpeticoes: 698083, idprocessos: 45211 }, corpo: { solicitantes: [{ id: 5 }] } };
    const preview = await session.call('legalmail_executar', args);
    const confirmacao: string = preview.payload.token_confirmacao;
    upstream.always(() => jsonResponse({ status: 'success' }));

    expect((await session.call('legalmail_executar', { ...args, confirmacao })).isError).toBe(false);
    expect(upstream.calls.length).toBe(1);
    for (let i = 0; i < 3; i += 1) {
      const again = await session.call('legalmail_executar', { ...args, confirmacao });
      expect(again.payload.erro.mensagem).toContain('já foi utilizado');
      expect(again.payload.erro.orientacao).toContain('CONSULTE');
    }
    expect(upstream.calls.length).toBe(1);
  });

  it('o token é consumido mesmo quando o envio falha (resultado incerto exige nova aprovação)', async () => {
    const { rt, upstream } = await makeHarness();
    const session = await connect(rt, 'admin', 'gerson');
    const args = { metodo: 'POST', caminho: '/api/v1/complaintsandpleadings/cancel', consulta: { idpeticoes: 5 } };
    const preview = await session.call('legalmail_executar', args);
    const confirmacao: string = preview.payload.token_confirmacao;
    upstream.next(() => {
      throw new DOMException('timeout', 'TimeoutError');
    });
    const uncertain = await session.call('legalmail_executar', { ...args, confirmacao });
    expect(uncertain.payload.erro).toMatchObject({ tipo: 'tempo_esgotado', resultado_incerto: true });
    const retry = await session.call('legalmail_executar', { ...args, confirmacao });
    expect(retry.payload.erro.mensagem).toContain('já foi utilizado');
    expect(upstream.calls.length).toBe(1);
    // Um novo resumo gera um novo token, que funciona.
    const fresh = await session.call('legalmail_executar', args);
    expect(fresh.payload.token_confirmacao).toBeDefined();
  });
});

describe('revisão 3: duração da pausa depois de um 429', () => {
  const result = (body: unknown, retryAfterSeconds?: number): UpstreamResult => ({
    status: 429,
    headers: new Headers(),
    body: { kind: 'json', value: body },
    attempts: 1,
    rateLimit: {},
    retryAfterSeconds,
  });

  it('usa sempre o maior prazo informado e nunca zero', () => {
    expect(pauseSecondsFor429(result({ error: 'Too Many Requests', retry_after_seconds: 600 }))).toBe(600);
    expect(pauseSecondsFor429(result({ error: 'Rate limit exceeded', retry_after_seconds: 62 }, 30))).toBe(62);
    expect(pauseSecondsFor429(result({ error: 'Rate limit exceeded' }, 90))).toBe(90);
    expect(pauseSecondsFor429(result({ error: 'Rate limit exceeded', retry_after_seconds: 0 }, 0))).toBe(65);
    expect(pauseSecondsFor429(result({}))).toBe(65);
    expect(pauseSecondsFor429(result({ error: 'Too many requests' }))).toBe(5);
    expect(pauseSecondsFor429(result({ error: 'Too many requests' }, 0))).toBe(5);
  });

  it('429 com prazo zero ainda coloca o serviço em pausa', async () => {
    const { rt, upstream } = await makeHarness();
    const session = await connect(rt, 'leitura');
    upstream.next(jsonResponse({ error: 'Rate limit exceeded', retry_after_seconds: 0 }, 429, { 'retry-after': '0' }));
    await session.call('legalmail_saldo', {});
    expect(rt.gates.legalmail.state()).toMatchObject({ em_pausa: true, pausa_restante_segundos: 65 });
  });
});

describe('revisões 4, 5 e 10: download de arquivo por URL', () => {
  it('interrompe o download ao passar do teto, mesmo sem Content-Length', async () => {
    const { rt, upstream } = await makeHarness({ MCP_MAX_FILE_BYTES: '2048' });
    let produced = 0;
    upstream.next(
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            pull(controller) {
              produced += 1;
              if (produced > 200) controller.close();
              else controller.enqueue(new Uint8Array(1024));
            },
          }),
          { status: 200, headers: { 'content-type': 'application/pdf' } },
        ),
    );
    await expect(prepareFile(rt, { campo: 'file', nome_arquivo: 'a.pdf', url: 'https://exemplo.com/grande.pdf' })).rejects.toThrow(/limite/);
    expect(produced).toBeLessThan(10); // parou logo depois do teto, sem ler os 200 blocos
  });

  it('ponto final e DNS curinga não driblam as regras de host', async () => {
    const { rt } = await makeHarness();
    for (const bad of [
      'https://localhost./a.pdf',
      'https://intranet.local./a.pdf',
      'https://metadata.google.internal./x',
      'https://127.0.0.1.nip.io/a.pdf',
      'https://10.0.0.1.sslip.io/a.pdf',
      'https://qualquer.localtest.me/a.pdf',
      'https://exemplo.com./a.pdf',
    ]) {
      await expect(assertSafeDownloadUrl(rt, bad), bad).rejects.toBeInstanceOf(AppError);
    }
    await expect(assertSafeDownloadUrl(rt, 'https://arquivos.exemplo.com.br/a.pdf')).resolves.toBeInstanceOf(URL);
  });

  it('URL com escape de porcentagem inválido não vira erro interno', async () => {
    const { rt, upstream } = await makeHarness();
    upstream.next(new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { 'content-type': 'application/pdf' } }));
    const file = await prepareFile(rt, { campo: 'file', url: 'https://exemplo.com/docs/100%.pdf' });
    expect(file.filename).toBe('100%.pdf');
  });
});

describe('revisão 6: paginação continua do último item entregue quando a resposta é cortada', () => {
  it('proximo_offset não pula registros', async () => {
    const { rt, upstream } = await makeHarness({ MCP_MAX_RESPONSE_CHARS: '4000' });
    const session = await connect(rt, 'leitura');
    upstream.next(jsonResponse({ data: Array.from({ length: 100 }, (_, i) => ({ id: i, name: `Cliente ${i}`, notes: 'n'.repeat(60) })) }));
    const page = await session.call('advbox_listar_clientes', { limit: 100, offset: 200 });
    const returned: number = page.payload.dados.data.length;
    expect(returned).toBeLessThan(100);
    expect(page.payload.meta).toMatchObject({ itens_nesta_pagina: returned, pode_haver_mais: true, proximo_offset: 200 + returned });
    expect(page.payload.meta.truncado.itens_omitidos).toBe(100 - returned);
  });
});

describe('revisão 7: campos_adicionais não são descartados', () => {
  it('campo adicional com nome de parâmetro não informado é enviado; o parâmetro informado prevalece', async () => {
    const { rt, upstream } = await makeHarness();
    const session = await connect(rt, 'operador');
    upstream.next(jsonResponse({ id: 1 }));
    await session.call('advbox_criar_cliente', {
      name: 'Ana',
      users_id: 1,
      customers_origins_id: 2,
      campos_adicionais: { cellphone: '69999990000', notes: 'vip', gender: 'F', name: 'IGNORADO' },
    });
    expect(upstream.last.json).toEqual({ cellphone: '69999990000', notes: 'vip', gender: 'F', name: 'Ana', users_id: 1, customers_origins_id: 2 });

    upstream.next(jsonResponse({ ok: true }));
    const updated = await session.call('advbox_atualizar_processo', { id: 9, campos_adicionais: { stages_id: 7 } });
    expect(updated.isError).toBe(false);
    expect(upstream.last.json).toEqual({ stages_id: 7 });
  });
});

describe('revisão 8: o método HTTP e a chave de API não podem ser sobrescritos por parâmetros', () => {
  it('ADVBOX recusa _method em consulta, corpo, filtros e campos adicionais', async () => {
    const { rt, upstream } = await makeHarness();
    const session = await connect(rt, 'operador');
    const attempts = [
      session.call('advbox_escrita_avancada', { metodo: 'POST', caminho: '/customers/5', consulta: { _method: 'DELETE' } }),
      session.call('advbox_escrita_avancada', { metodo: 'POST', caminho: '/customers/5', corpo: { _method: 'DELETE' } }),
      session.call('advbox_consulta_avancada', { caminho: '/customers/5', consulta: { _METHOD: 'DELETE' } }),
      session.call('advbox_ultimas_movimentacoes', { filtros: { _method: 'DELETE' } }),
      session.call('advbox_criar_cliente', { name: 'X', users_id: 1, customers_origins_id: 1, campos_adicionais: { _method: 'DELETE' } }),
    ];
    for (const result of await Promise.all(attempts)) {
      expect(result.payload.erro.tipo).toBe('validacao');
      expect(result.payload.erro.mensagem).toContain('_');
    }
    expect(upstream.calls.length).toBe(0);
  });

  it('LegalMail recusa _method e api_key em consulta, corpo e formulário', async () => {
    const { rt, upstream } = await makeHarness();
    const session = await connect(rt, 'admin');
    const attempts = await Promise.all([
      session.call('legalmail_executar', { metodo: 'POST', caminho: '/api/v1/party', consulta: { _method: 'DELETE' }, corpo: { id: 1 }, aceitar_parametros_nao_documentados: true }),
      session.call('legalmail_executar', { metodo: 'POST', caminho: '/api/v1/notes', corpo: { fk_processo: 1, texto: 'x', _method: 'DELETE' } }),
      session.call('legalmail_executar', { metodo: 'POST', caminho: '/api/v1/notes', corpo: { fk_processo: 1, texto: 'x', api_key: 'outra' } }),
      session.call('legalmail_executar', { metodo: 'POST', caminho: '/api/v1/notes', formulario: { fk_processo: 1, texto: 'x', _method: 'DELETE' }, arquivos: [{ campo: 'arquivos', nome_arquivo: 'a.txt', conteudo_base64: 'aGk=' }] }),
      session.call('legalmail_consultar', { caminho: '/api/v1/balance', consulta: { 'api[key': 'outra' }, aceitar_parametros_nao_documentados: true }),
    ]);
    for (const result of attempts) expect(result.payload.erro.tipo).toBe('validacao');
    expect(upstream.calls.length).toBe(0);
  });
});

describe('revisão 9: chave de acesso nunca aparece em mensagens de configuração', () => {
  it('entrada com os campos em ordem trocada não vaza a chave, nem pelo /health', async () => {
    const leaked = 'chave-secreta-de-35-caracteres-abcd';
    for (const entry of [`${leaked}:admin:gerson`, `gerson:${leaked}:admin`, `${leaked}:${leaked}:${leaked}`, `a:admin:${'k'.repeat(40)},${leaked}:admin:${'k'.repeat(40)}`]) {
      const error = await loadConfig({ ADVBOX_API_TOKEN: 'x', MCP_ACCESS_KEYS: entry }, 'http').catch((caught: unknown) => caught);
      expect(error, entry).toBeInstanceOf(ConfigError);
      expect((error as ConfigError).message, entry).not.toContain(leaked);
      const app = createHttpApp({ ADVBOX_API_TOKEN: 'x', MCP_ACCESS_KEYS: entry });
      for (const path of ['/health', '/mcp']) {
        const response = await app.handle(new Request(`https://x.dev${path}`, { method: path === '/mcp' ? 'POST' : 'GET', body: path === '/mcp' ? '{}' : undefined }));
        expect(response.status).toBe(503);
        expect(await response.text(), `${entry} ${path}`).not.toContain(leaked);
      }
    }
  });
});

describe('defesa em profundidade: segredos ecoados pela API são ocultados', () => {
  it('token do ADVBOX e chave do LegalMail nunca chegam ao modelo, nem dentro de dados ou erros', async () => {
    const { rt, upstream } = await makeHarness();
    const session = await connect(rt, 'leitura');
    upstream.next(jsonResponse({ debug: `Authorization: Bearer ${ADVBOX_TOKEN}` }));
    const data = await session.call('advbox_listar_clientes', {});
    expect(data.text).not.toContain(ADVBOX_TOKEN);
    expect(data.text).toContain('[segredo-oculto]');
    upstream.next(jsonResponse({ error: `Invalid request: /api/v1/balance?api_key=${LEGALMAIL_KEY}` }, 400));
    const failure = await session.call('legalmail_saldo', {});
    expect(failure.isError).toBe(true);
    expect(failure.text).not.toContain(LEGALMAIL_KEY);
  });
});

describe('ADVBOX: espera curta por 429 segura as demais chamadas', () => {
  it('durante a espera, outras chamadas não saem para a API', async () => {
    const { rt, upstream, clock } = await makeHarness();
    const session = await connect(rt, 'leitura');
    let duringWait: Promise<{ payload: any }> | undefined;
    const realSleep = clock.sleep.bind(clock);
    clock.sleep = async (ms: number) => {
      if (ms === 3_250 && !duringWait) {
        // Outra pessoa chama o ADVBOX enquanto a primeira chamada aguarda o prazo do 429.
        duringWait = session.call('advbox_listar_processos', {});
        await duringWait;
      }
      await realSleep(ms);
    };
    upstream.next(jsonResponse({ message: 'Too Many Attempts.' }, 429, { 'retry-after': '3' }));
    upstream.always(() => jsonResponse([{ id: 1 }]));
    const first = await session.call('advbox_listar_clientes', {});
    expect(first.isError).toBe(false);
    const concurrent = await duringWait;
    expect(concurrent?.payload.erro.tipo).toBe('limite_requisicoes');
    expect(upstream.calls.length).toBe(2); // o 429 e a repetição; a chamada concorrente não saiu
  });
});
