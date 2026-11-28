import { describe, expect, it } from 'vitest';
import { authenticate, extractPresentedKey, timingSafeEqual } from '../src/core/auth.js';
import { loadConfig, parseRole, roleAllows } from '../src/core/config.js';
import { issueConfirmationToken, stableStringify, verifyConfirmationToken, CONFIRMATION_TTL_SECONDS } from '../src/core/confirm.js';
import { normalizeCompetence, normalizeDate, normalizeTime, parseDate } from '../src/core/dates.js';
import { AppError, ConfigError, errorPayload, toAppError } from '../src/core/errors.js';
import { assertSafeDownloadUrl, decodeBase64, isPrivateAddress, prepareFile, sanitizeFilename } from '../src/core/files.js';
import { RateGate } from '../src/core/rateGate.js';
import { fitData, okResult } from '../src/core/result.js';
import { parseBody, parseRetryAfter } from '../src/core/upstream.js';
import { BASE_ENV, FakeClock, KEY_ADMIN, KEY_LEITURA, makeHarness } from './helpers.js';

async function configProblems(env: Record<string, unknown>, mode: 'http' | 'stdio' = 'http'): Promise<string[]> {
  try {
    await loadConfig(env, mode);
    return [];
  } catch (error) {
    if (error instanceof ConfigError) return [...error.problems];
    throw error;
  }
}

describe('configuração', () => {
  it('carrega a configuração válida com padrões', async () => {
    const config = await loadConfig(BASE_ENV, 'http');
    expect(config.advbox?.baseUrl).toBe('https://app.advbox.com.br/api/v1');
    expect(config.legalmail?.baseUrl).toBe('https://api.legalmail.com.br');
    expect(config.accessKeys.map((key) => [key.name, key.role])).toEqual([
      ['gerson', 'admin'],
      ['bianca', 'operador'],
      ['estagio', 'leitura'],
    ]);
    expect(config.maxResponseChars).toBe(60_000);
    expect(config.confirmKey.byteLength).toBe(32);
  });

  it('exige ao menos uma integração', async () => {
    const problems = await configProblems({ MCP_ACCESS_KEYS: BASE_ENV['MCP_ACCESS_KEYS'] });
    expect(problems.join(' ')).toContain('ADVBOX_API_TOKEN');
  });

  it('falha fechada: modo HTTP sem chaves de acesso é recusado', async () => {
    for (const value of [undefined, '', '   ', ',,;']) {
      const problems = await configProblems({ ADVBOX_API_TOKEN: 'x', MCP_ACCESS_KEYS: value });
      expect(problems.join(' ')).toContain('MCP_ACCESS_KEYS');
    }
  });

  it('modo stdio dispensa chaves de acesso', async () => {
    const config = await loadConfig({ ADVBOX_API_TOKEN: 'x' }, 'stdio');
    expect(config.accessKeys).toEqual([]);
    expect(config.localRole).toBe('admin');
  });

  it('recusa chaves curtas, papéis inválidos, nomes e chaves duplicadas', async () => {
    const base = { ADVBOX_API_TOKEN: 'x' };
    expect((await configProblems({ ...base, MCP_ACCESS_KEYS: 'ana:admin:curta' })).join(' ')).toContain('pelo menos 32');
    expect((await configProblems({ ...base, MCP_ACCESS_KEYS: `ana:chefe:${KEY_ADMIN}` })).join(' ')).toContain('papel inválido');
    expect((await configProblems({ ...base, MCP_ACCESS_KEYS: `ana:admin:${KEY_ADMIN},ANA:leitura:${KEY_LEITURA}` })).join(' ')).toContain('nome repetido');
    expect((await configProblems({ ...base, MCP_ACCESS_KEYS: `ana:admin:${KEY_ADMIN},bia:leitura:${KEY_ADMIN}` })).join(' ')).toContain('chave repetida');
    expect((await configProblems({ ...base, MCP_ACCESS_KEYS: 'semformato' })).join(' ')).toContain('nome:papel:chave');
  });

  it('nunca expõe valores de segredos nas mensagens de problema', async () => {
    const problems = await configProblems({ ADVBOX_API_TOKEN: 'segredo-advbox', MCP_ACCESS_KEYS: 'ana:admin:chave-curta-secreta' });
    expect(problems.join(' ')).not.toContain('chave-curta-secreta');
    expect(problems.join(' ')).not.toContain('segredo-advbox');
  });

  it('valida URLs base e limites numéricos', async () => {
    expect((await configProblems({ ...BASE_ENV, ADVBOX_BASE_URL: 'http://exemplo.com/api' })).join(' ')).toContain('https');
    expect((await configProblems({ ...BASE_ENV, LEGALMAIL_BASE_URL: 'nada' })).join(' ')).toContain('URL válida');
    expect((await configProblems({ ...BASE_ENV, MCP_MAX_RESPONSE_CHARS: 'abc' })).join(' ')).toContain('MCP_MAX_RESPONSE_CHARS');
    expect((await configProblems({ ...BASE_ENV, ADVBOX_RATE_LIMIT_PER_MINUTE: '500' })).join(' ')).toContain('ADVBOX_RATE_LIMIT_PER_MINUTE');
    const config = await loadConfig({ ...BASE_ENV, LEGALMAIL_BASE_URL: 'https://api.legalmail.com.br/api/v1/', ADVBOX_BASE_URL: 'http://127.0.0.1:9/api/v1/' }, 'http');
    expect(config.legalmail?.baseUrl).toBe('https://api.legalmail.com.br');
    expect(config.advbox?.baseUrl).toBe('http://127.0.0.1:9/api/v1');
  });

  it('papéis: hierarquia e sinônimos', () => {
    expect(roleAllows('admin', 'operador')).toBe(true);
    expect(roleAllows('leitura', 'operador')).toBe(false);
    expect(roleAllows('operador', 'operador')).toBe(true);
    expect(parseRole(' Escrita ')).toBe('operador');
    expect(parseRole('root')).toBeUndefined();
  });
});

describe('autenticação', () => {
  it('extrai a chave do cabeçalho ou do caminho e nunca devolve a chave na rota', () => {
    const viaPath = extractPresentedKey(new Request(`https://x.dev/mcp/${KEY_ADMIN}`), new URL(`https://x.dev/mcp/${KEY_ADMIN}`));
    expect(viaPath).toEqual({ key: KEY_ADMIN, route: '/mcp' });
    const viaHeader = extractPresentedKey(
      new Request('https://x.dev/mcp/', { headers: { authorization: `bearer ${KEY_LEITURA}` } }),
      new URL('https://x.dev/mcp/'),
    );
    expect(viaHeader).toEqual({ key: KEY_LEITURA, route: '/mcp' });
    expect(extractPresentedKey(new Request('https://x.dev/mcp'), new URL('https://x.dev/mcp')).key).toBeUndefined();
    expect(extractPresentedKey(new Request('https://x.dev/health'), new URL('https://x.dev/health')).route).toBe('/health');
  });

  it('aceita só chaves cadastradas', async () => {
    const config = await loadConfig(BASE_ENV, 'http');
    expect(await authenticate(KEY_ADMIN, config.accessKeys)).toEqual({ name: 'gerson', role: 'admin' });
    expect(await authenticate(KEY_LEITURA, config.accessKeys)).toEqual({ name: 'estagio', role: 'leitura' });
    expect(await authenticate(`${KEY_ADMIN}x`, config.accessKeys)).toBeNull();
    expect(await authenticate('', config.accessKeys)).toBeNull();
    expect(await authenticate(undefined, config.accessKeys)).toBeNull();
    expect(await authenticate(KEY_ADMIN, [])).toBeNull();
  });

  it('comparação em tempo constante', () => {
    expect(timingSafeEqual(new Uint8Array([1, 2]), new Uint8Array([1, 2]))).toBe(true);
    expect(timingSafeEqual(new Uint8Array([1, 2]), new Uint8Array([1, 3]))).toBe(false);
    expect(timingSafeEqual(new Uint8Array([1]), new Uint8Array([1, 2]))).toBe(false);
  });
});

describe('token de confirmação', () => {
  const key = new Uint8Array(32).fill(7);
  const operation = { operacao: 'POST /x', corpo: { b: 2, a: [1, { z: 1, y: 2 }] } };

  it('aceita a mesma operação, independentemente da ordem das chaves', async () => {
    const { token, expiresInSeconds } = await issueConfirmationToken(key, operation, 1_000_000);
    expect(expiresInSeconds).toBe(CONFIRMATION_TTL_SECONDS);
    await expect(
      verifyConfirmationToken(key, token, { corpo: { a: [1, { y: 2, z: 1 }], b: 2 }, operacao: 'POST /x' }, 1_000_000 + 60_000),
    ).resolves.toBeUndefined();
  });

  it('recusa parâmetros alterados, chave diferente, token vencido e token malformado', async () => {
    const { token } = await issueConfirmationToken(key, operation, 1_000_000);
    await expect(verifyConfirmationToken(key, token, { ...operation, corpo: { b: 3 } }, 1_000_000)).rejects.toThrow(/parâmetros mudaram/);
    await expect(verifyConfirmationToken(new Uint8Array(32).fill(8), token, operation, 1_000_000)).rejects.toThrow(/inválido/);
    await expect(
      verifyConfirmationToken(key, token, operation, 1_000_000 + (CONFIRMATION_TTL_SECONDS + 5) * 1000),
    ).rejects.toThrow(/expirado/);
    for (const bad of ['', 'abc', 'c1.x.y', 'c2.123.abc', `${token}.x`]) {
      await expect(verifyConfirmationToken(key, bad, operation, 1_000_000)).rejects.toBeInstanceOf(AppError);
    }
    // Estender a validade adulterando o token invalida a assinatura.
    const parts = token.split('.');
    await expect(verifyConfirmationToken(key, `c1.${Number(parts[1]) + 9999}.${parts[2]}`, operation, 1_000_000)).rejects.toThrow(/inválido/);
  });

  it('stableStringify é determinístico', () => {
    expect(stableStringify({ b: 1, a: { d: [3, { f: 1, e: 2 }], c: null }, u: undefined })).toBe('{"a":{"c":null,"d":[3,{"e":2,"f":1}]},"b":1}');
  });
});

describe('controle de ritmo', () => {
  const options = { service: 'legalmail' as const, maxPerWindow: 3, windowMs: 60_000, minIntervalMs: 1_000, maxWaitMs: 8_000 };

  it('espaça as requisições pelo intervalo mínimo', async () => {
    const clock = new FakeClock();
    const gate = new RateGate(options, clock);
    await gate.acquire();
    await gate.acquire();
    await gate.acquire();
    expect(clock.sleeps).toEqual([1_000, 1_000]);
  });

  it('recusa na hora quando a janela está cheia, informando a espera', async () => {
    const clock = new FakeClock();
    const gate = new RateGate(options, clock);
    for (let i = 0; i < 3; i += 1) await gate.acquire();
    const error = await gate.acquire().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(AppError);
    expect((error as AppError).kind).toBe('limite_requisicoes');
    expect((error as AppError).retryAfterSeconds).toBeGreaterThan(8);
    // Passada a janela, volta a liberar.
    clock.advance(61_000);
    await expect(gate.acquire()).resolves.toBeTypeOf('function');
  });

  it('nunca libera mais que o máximo dentro de qualquer janela', async () => {
    const clock = new FakeClock();
    const gate = new RateGate({ ...options, maxPerWindow: 5, minIntervalMs: 0, maxWaitMs: 120_000 }, clock);
    const grantedAt: number[] = [];
    for (let i = 0; i < 23; i += 1) {
      await gate.acquire();
      grantedAt.push(clock.now());
    }
    for (const start of grantedAt) {
      expect(grantedAt.filter((t) => t >= start && t < start + 60_000).length).toBeLessThanOrEqual(5);
    }
  });

  it('pausa forçada bloqueia até o prazo e reporta o estado', async () => {
    const clock = new FakeClock();
    const gate = new RateGate(options, clock);
    gate.pauseUntil(clock.now() + 65_000, 'HTTP 429');
    const error = (await gate.acquire().catch((caught: unknown) => caught)) as AppError;
    expect(error.retryAfterSeconds).toBe(65);
    expect(gate.state()).toMatchObject({ em_pausa: true, pausa_restante_segundos: 65, motivo_pausa: 'HTTP 429' });
    // Uma pausa menor não encurta a maior.
    gate.pauseUntil(clock.now() + 1_000, 'outro');
    expect(gate.state().pausa_restante_segundos).toBe(65);
    clock.advance(65_001);
    await expect(gate.acquire()).resolves.toBeTypeOf('function');
    expect(gate.state().em_pausa).toBe(false);
  });
});

describe('formatação de respostas', () => {
  it('devolve os dados intactos quando cabem', () => {
    expect(fitData({ a: 1 }, 100)).toEqual({ dados: { a: 1 } });
  });

  it('corta itens da lista principal e sinaliza o corte', () => {
    const items = Array.from({ length: 200 }, (_, i) => ({ id: i, nome: `Cliente ${i}`, obs: 'x'.repeat(50) }));
    const fitted = fitData({ total: 200, data: items }, 3_000);
    const dados = fitted.dados as { total: number; data: unknown[] };
    expect(JSON.stringify(dados).length).toBeLessThanOrEqual(3_000);
    expect(dados.total).toBe(200);
    expect(dados.data.length).toBeGreaterThan(0);
    expect(fitted.truncado?.itens_retornados).toBe(dados.data.length);
    expect(fitted.truncado?.itens_omitidos).toBe(200 - dados.data.length);
    // A lista cortada é um prefixo exato da original.
    expect(dados.data).toEqual(items.slice(0, dados.data.length));
  });

  it('corta listas de primeiro nível e cai para prévia quando não há lista', () => {
    const list = fitData(Array.from({ length: 100 }, (_, i) => ({ i, t: 'y'.repeat(40) })), 1_000);
    expect(Array.isArray(list.dados)).toBe(true);
    expect(list.truncado?.itens_omitidos).toBeGreaterThan(0);
    const blob = fitData({ texto: 'z'.repeat(5_000) }, 500);
    expect((blob.dados as { previa_texto: string }).previa_texto.length).toBe(500);
    expect(blob.truncado?.tamanho_original_caracteres).toBeGreaterThan(5_000);
  });

  it('okResult inclui meta.truncado somente quando houve corte', () => {
    const small = JSON.parse((okResult([1, 2], 1_000).content[0] as { text: string }).text);
    expect(small).toEqual({ dados: [1, 2] });
    const big = JSON.parse((okResult(Array.from({ length: 500 }, () => 'abcdefghij'), 300, { limit: 5 }).content[0] as { text: string }).text);
    expect(big.meta.limit).toBe(5);
    expect(big.meta.truncado.itens_omitidos).toBeGreaterThan(0);
  });
});

describe('datas', () => {
  it('aceita AAAA-MM-DD e DD/MM/AAAA e converte entre os formatos', () => {
    expect(normalizeDate('2026-03-05', 'd', 'br')).toBe('05/03/2026');
    expect(normalizeDate('05/03/2026', 'd', 'iso')).toBe('2026-03-05');
    expect(normalizeDate(' 2024-02-29 ', 'd', 'iso')).toBe('2024-02-29');
  });

  it('recusa datas impossíveis e formatos soltos', () => {
    for (const bad of ['2026-02-30', '31/04/2026', '2025-02-29', '2026-13-01', '5/3/2026', '2026/03/05', 'amanhã', '']) {
      expect(parseDate(bad)).toBeNull();
      expect(() => normalizeDate(bad, 'd', 'iso')).toThrow(AppError);
    }
  });

  it('horários e competência', () => {
    expect(normalizeTime('9:05', 'h')).toBe('09:05');
    expect(normalizeTime('23:59', 'h')).toBe('23:59');
    expect(() => normalizeTime('24:00', 'h')).toThrow(AppError);
    expect(() => normalizeTime('9h', 'h')).toThrow(AppError);
    expect(normalizeCompetence('05/2026', 'c')).toBe('05/2026');
    expect(normalizeCompetence('2026-05', 'c')).toBe('05/2026');
    expect(() => normalizeCompetence('13/2026', 'c')).toThrow(AppError);
  });
});

describe('arquivos e proteção de download', () => {
  it('decodifica base64 (inclusive data URL e base64url) e aplica limites', () => {
    expect(Array.from(decodeBase64('aGVsbG8=', 100))).toEqual([104, 101, 108, 108, 111]);
    expect(Array.from(decodeBase64('data:application/pdf;base64,aGVs\nbG8=', 100))).toEqual([104, 101, 108, 108, 111]);
    expect(Array.from(decodeBase64('_-8', 100))).toEqual([255, 239]);
    expect(() => decodeBase64('não é base64!', 100)).toThrow(AppError);
    expect(() => decodeBase64('', 100)).toThrow(AppError);
    expect(() => decodeBase64('aGVsbG8=', 3)).toThrow(/limite/);
  });

  it('higieniza nomes de arquivo', () => {
    expect(sanitizeFilename('../../etc/passwd')).toBe('passwd');
    expect(sanitizeFilename('C:\\docs\\peti"ção\n.pdf')).toBe('petição.pdf');
    expect(sanitizeFilename('a'.repeat(300)).length).toBe(200);
  });

  it('classifica endereços internos', () => {
    for (const address of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', 'fd00::1', 'fe80::1', '::ffff:10.0.0.1']) {
      expect(isPrivateAddress(address), address).toBe(true);
    }
    for (const address of ['8.8.8.8', '172.32.0.1', '200.147.3.4', '2606:4700::1111']) {
      expect(isPrivateAddress(address), address).toBe(false);
    }
  });

  it('recusa URLs inseguras e aceita https público', async () => {
    const { rt } = await makeHarness();
    for (const bad of [
      'http://exemplo.com/a.pdf',
      'https://localhost/a.pdf',
      'https://127.0.0.1/a.pdf',
      'https://[::1]/a.pdf',
      'https://servidor/a.pdf',
      'https://intranet.local/a.pdf',
      'https://usuario:senha@exemplo.com/a.pdf',
      'https://exemplo.com:8443/a.pdf',
      'ftp://exemplo.com/a.pdf',
      'file:///etc/passwd',
      'nada',
    ]) {
      await expect(assertSafeDownloadUrl(rt, bad), bad).rejects.toBeInstanceOf(AppError);
    }
    await expect(assertSafeDownloadUrl(rt, 'https://exemplo.com/a.pdf')).resolves.toBeInstanceOf(URL);
    // Com resolução de DNS (Node): host público que aponta para IP interno é recusado.
    const guarded = { ...rt, resolveHost: async () => ['10.0.0.5'] };
    await expect(assertSafeDownloadUrl(guarded, 'https://exemplo.com/a.pdf')).rejects.toThrow(/rede interna/);
  });

  it('baixa por URL revalidando redirecionamentos', async () => {
    const { rt, upstream } = await makeHarness();
    upstream.next(new Response(null, { status: 302, headers: { location: 'https://cdn.exemplo.com/final.pdf' } }));
    upstream.next(new Response(new Uint8Array([37, 80, 68, 70]), { status: 200, headers: { 'content-type': 'application/pdf' } }));
    const file = await prepareFile(rt, { campo: 'file', url: 'https://exemplo.com/doc' });
    expect(file).toMatchObject({ field: 'file', filename: 'final.pdf', contentType: 'application/pdf' });
    expect(file.bytes.byteLength).toBe(4);

    upstream.next(new Response(null, { status: 302, headers: { location: 'https://169.254.169.254/latest/meta-data' } }));
    await expect(prepareFile(rt, { campo: 'file', url: 'https://exemplo.com/doc' })).rejects.toThrow(/IP literal/);

    upstream.next(new Response('<html>login</html>', { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } }));
    await expect(prepareFile(rt, { campo: 'file', nome_arquivo: 'a.pdf', url: 'https://exemplo.com/doc' })).rejects.toThrow(/HTML/);
  });

  it('exige exatamente uma origem e um nome de arquivo', async () => {
    const { rt } = await makeHarness();
    await expect(prepareFile(rt, { campo: 'file', nome_arquivo: 'a.pdf' })).rejects.toThrow(/exatamente um/);
    await expect(prepareFile(rt, { campo: 'file', nome_arquivo: 'a.pdf', conteudo_base64: 'aGk=', url: 'https://e.com/a' })).rejects.toThrow(/exatamente um/);
    await expect(prepareFile(rt, { campo: 'file', conteudo_base64: 'aGk=' })).rejects.toThrow(/nome_arquivo/);
    const ok = await prepareFile(rt, { campo: 'file', nome_arquivo: 'nota.txt', conteudo_base64: 'aGk=' });
    expect(ok.contentType).toBe('text/plain');
  });
});

describe('erros e leitura de respostas', () => {
  it('converte qualquer exceção em AppError sem vazar detalhes', () => {
    const converted = toAppError(new Error('boom'));
    expect(converted.kind).toBe('interno');
    expect(errorPayload(converted).erro.orientacao).toBeDefined();
    const same = new AppError('validacao', 'x');
    expect(toAppError(same)).toBe(same);
    expect(toAppError('texto').kind).toBe('interno');
  });

  it('interpreta corpos JSON mesmo com content-type errado, texto, vazio e binário', () => {
    const enc = (text: string) => new TextEncoder().encode(text);
    expect(parseBody(new Headers({ 'content-type': 'text/plain; charset=UTF-8' }), enc('{"error":"API key not provided"}'))).toEqual({
      kind: 'json',
      value: { error: 'API key not provided' },
    });
    expect(parseBody(new Headers({ 'content-type': 'application/json' }), enc('3'))).toEqual({ kind: 'json', value: 3 });
    expect(parseBody(new Headers({ 'content-type': 'application/json' }), enc('{quebrado'))).toEqual({ kind: 'text', value: '{quebrado' });
    expect(parseBody(new Headers(), enc(''))).toEqual({ kind: 'empty' });
    expect(parseBody(new Headers({ 'content-type': 'text/html' }), enc('<html>')).kind).toBe('text');
    const binary = parseBody(new Headers({ 'content-type': 'application/pdf', 'content-disposition': 'attachment; filename="Procurao.pdf"' }), new Uint8Array([1, 2]));
    expect(binary).toMatchObject({ kind: 'binary', contentType: 'application/pdf', filename: 'Procurao.pdf' });
  });

  it('interpreta Retry-After em segundos e em data', () => {
    expect(parseRetryAfter(new Headers({ 'retry-after': '62' }), 0)).toBe(62);
    expect(parseRetryAfter(new Headers({ 'retry-after': 'Wed, 21 Oct 2026 07:28:10 GMT' }), Date.parse('Wed, 21 Oct 2026 07:28:00 GMT'))).toBe(10);
    expect(parseRetryAfter(new Headers({ 'retry-after': 'depois' }), 0)).toBeUndefined();
    expect(parseRetryAfter(new Headers(), 0)).toBeUndefined();
  });
});

describe('teto de tempo para repetições', () => {
  it('leitura lenta que falha não é repetida depois de 20s', async () => {
    const { rt, upstream, clock } = await makeHarness();
    const { callUpstream } = await import('../src/core/upstream.js');
    upstream.always(() => {
      clock.advance(25_000); // cada tentativa "demora" 25s
      throw new DOMException('timeout', 'TimeoutError');
    });
    const error = await callUpstream(rt, rt.gates.advbox, {
      service: 'advbox',
      method: 'GET',
      url: new URL('https://app.advbox.com.br/api/v1/customers'),
      idempotent: true,
      retryOn429: true,
      timeoutMs: 30_000,
    }).catch((caught: unknown) => caught);
    expect((error as AppError).kind).toBe('tempo_esgotado');
    expect(upstream.calls.length).toBe(1);
  });
});
