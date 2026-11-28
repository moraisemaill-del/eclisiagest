/**
 * Confirmação em duas etapas para operações sensíveis.
 *
 * 1ª chamada (sem token): o servidor NÃO executa nada; devolve um resumo do que
 *    seria feito e um token assinado (HMAC-SHA256) que amarra exatamente aquela
 *    operação — método, caminho, parâmetros, corpo, arquivos e quem pediu.
 * 2ª chamada (com token): só executa se o token for válido, não tiver expirado e
 *    os parâmetros forem idênticos aos confirmados.
 *
 * O token é autocontido (sem armazenamento), então funciona em ambientes sem estado
 * como Cloudflare Workers.
 */
import { AppError } from './errors.js';
import { timingSafeEqual } from './auth.js';
import { toArrayBuffer } from './config.js';

export const CONFIRMATION_TTL_SECONDS = 600;

const encoder = new TextEncoder();

/** JSON determinístico: chaves de objetos em ordem alfabética, recursivamente. */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`).join(',')}}`;
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(text: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]+$/.test(text)) return null;
  try {
    const binary = atob(text.replace(/-/g, '+').replace(/_/g, '/'));
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

async function sign(keyMaterial: Uint8Array, message: string): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey(
    'raw',
    toArrayBuffer(keyMaterial),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(message)));
}

export async function issueConfirmationToken(
  keyMaterial: Uint8Array,
  operation: unknown,
  nowMs: number,
): Promise<{ token: string; expiresInSeconds: number }> {
  const expiresAt = Math.floor(nowMs / 1000) + CONFIRMATION_TTL_SECONDS;
  const signature = await sign(keyMaterial, `${expiresAt}\n${stableStringify(operation)}`);
  return { token: `c1.${expiresAt}.${toBase64Url(signature)}`, expiresInSeconds: CONFIRMATION_TTL_SECONDS };
}

/** Lança AppError se o token não corresponder exatamente à operação ou estiver vencido. */
export async function verifyConfirmationToken(
  keyMaterial: Uint8Array,
  token: string,
  operation: unknown,
  nowMs: number,
): Promise<void> {
  const invalid = (reason: string): AppError =>
    new AppError('validacao', `Token de confirmação ${reason}.`, {
      service: 'servidor',
      hint:
        'Chame a ferramenta novamente SEM o campo `confirmacao` para gerar um novo resumo, mostre-o ao usuário e só então reenvie com o novo token — sem alterar nenhum parâmetro.',
    });
  const parts = token.trim().split('.');
  if (parts.length !== 3 || parts[0] !== 'c1' || !/^\d+$/.test(parts[1] ?? '')) throw invalid('malformado');
  const expiresAt = Number(parts[1]);
  const presented = fromBase64Url(parts[2] ?? '');
  if (!presented) throw invalid('malformado');
  const expected = await sign(keyMaterial, `${expiresAt}\n${stableStringify(operation)}`);
  if (!timingSafeEqual(presented, expected)) {
    throw invalid('inválido ou os parâmetros mudaram desde a confirmação');
  }
  if (Math.floor(nowMs / 1000) > expiresAt) throw invalid('expirado');
}
