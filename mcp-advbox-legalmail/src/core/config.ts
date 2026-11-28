/**
 * Leitura e validação da configuração (variáveis de ambiente).
 *
 * Regras de projeto:
 *  - Falha fechada: no modo HTTP, sem chaves de acesso válidas o servidor não atende.
 *  - Todos os problemas são reportados de uma vez, citando o NOME da variável e nunca o valor.
 *  - As chaves de acesso ficam em memória apenas como hash SHA-256.
 */
import { ConfigError } from './errors.js';

export const ROLES = ['leitura', 'operador', 'admin'] as const;
export type Role = (typeof ROLES)[number];

const ROLE_RANK: Record<Role, number> = { leitura: 1, operador: 2, admin: 3 };

const ROLE_ALIASES: Record<string, Role> = {
  leitura: 'leitura',
  read: 'leitura',
  readonly: 'leitura',
  operador: 'operador',
  escrita: 'operador',
  write: 'operador',
  admin: 'admin',
  administrador: 'admin',
};

export function roleAllows(actual: Role, required: Role): boolean {
  return ROLE_RANK[actual] >= ROLE_RANK[required];
}

export function parseRole(value: string): Role | undefined {
  return ROLE_ALIASES[value.trim().toLowerCase()];
}

export interface AccessKey {
  name: string;
  role: Role;
  /** SHA-256 da chave (a chave em si não é mantida). */
  hash: Uint8Array;
}

export interface Principal {
  name: string;
  role: Role;
}

export type RunMode = 'http' | 'stdio';

export interface AppConfig {
  mode: RunMode;
  advbox?: { token: string; baseUrl: string };
  legalmail?: { apiKey: string; baseUrl: string };
  accessKeys: AccessKey[];
  /** Papel usado no modo stdio (local), onde não há chave de acesso. */
  localRole: Role;
  /** Material de chave (32 bytes) para assinar tokens de confirmação. */
  confirmKey: Uint8Array;
  maxResponseChars: number;
  upstreamTimeoutMs: number;
  maxRequestBodyBytes: number;
  maxFileBytes: number;
  advboxRatePerMinute: number;
  legalmailRatePerMinute: number;
  logLevel: LogLevel;
}

export type LogLevel = 'debug' | 'info' | 'warn' | 'error' | 'silent';
const LOG_LEVELS: readonly LogLevel[] = ['debug', 'info', 'warn', 'error', 'silent'];

export type EnvSource = Record<string, unknown>;

export const DEFAULT_ADVBOX_BASE_URL = 'https://app.advbox.com.br/api/v1';
export const DEFAULT_LEGALMAIL_BASE_URL = 'https://api.legalmail.com.br';

export const MIN_ACCESS_KEY_LENGTH = 32;
const ACCESS_KEY_PATTERN = /^[A-Za-z0-9_-]+$/;
const ACCESS_KEY_NAME_PATTERN = /^[A-Za-z0-9_.-]{1,40}$/;

const encoder = new TextEncoder();

/** Copia os bytes para um ArrayBuffer próprio (o tipo que WebCrypto e Blob aceitam em todos os runtimes). */
export function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(copy).set(bytes);
  return copy;
}

export async function sha256(input: string | Uint8Array): Promise<Uint8Array> {
  const bytes = typeof input === 'string' ? encoder.encode(input) : input;
  return new Uint8Array(await crypto.subtle.digest('SHA-256', toArrayBuffer(bytes)));
}

function readString(env: EnvSource, name: string): string | undefined {
  const raw = env[name];
  if (typeof raw !== 'string') return undefined;
  const value = raw.trim();
  return value === '' ? undefined : value;
}

function readInteger(
  env: EnvSource,
  name: string,
  fallback: number,
  min: number,
  max: number,
  problems: string[],
): number {
  const raw = readString(env, name);
  if (raw === undefined) return fallback;
  if (!/^\d+$/.test(raw)) {
    problems.push(`${name} deve ser um número inteiro entre ${min} e ${max}.`);
    return fallback;
  }
  const value = Number(raw);
  if (value < min || value > max) {
    problems.push(`${name} deve estar entre ${min} e ${max}.`);
    return fallback;
  }
  return value;
}

function isLocalHost(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]';
}

/** Valida e normaliza uma URL base (https obrigatório, exceto em localhost para testes). */
export function normalizeBaseUrl(raw: string, name: string, problems: string[]): string | undefined {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    problems.push(`${name} não é uma URL válida.`);
    return undefined;
  }
  const secure = url.protocol === 'https:' || (url.protocol === 'http:' && isLocalHost(url.hostname));
  if (!secure) {
    problems.push(`${name} deve usar https.`);
    return undefined;
  }
  if (url.username || url.password || url.search || url.hash) {
    problems.push(`${name} não pode conter usuário, senha, query string ou fragmento.`);
    return undefined;
  }
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
}

export async function parseAccessKeys(raw: string | undefined, problems: string[]): Promise<AccessKey[]> {
  if (raw === undefined) return [];
  const entries = raw
    .split(/[,;\n]+/)
    .map((entry) => entry.trim())
    .filter((entry) => entry !== '');
  const keys: AccessKey[] = [];
  const names = new Set<string>();
  const hashes = new Set<string>();
  for (const [index, entry] of entries.entries()) {
    const label = `MCP_ACCESS_KEYS (entrada ${index + 1})`;
    const parts = entry.split(':');
    if (parts.length !== 3) {
      problems.push(`${label}: use o formato nome:papel:chave.`);
      continue;
    }
    const [nameRaw, roleRaw, keyRaw] = parts as [string, string, string];
    const name = nameRaw.trim();
    const key = keyRaw.trim();
    const role = parseRole(roleRaw);
    // As mensagens citam só a posição da entrada, nunca o conteúdo: se a ordem dos campos
    // estiver trocada, o que parece "nome" pode ser a própria chave.
    if (!ACCESS_KEY_NAME_PATTERN.test(name)) {
      problems.push(`${label}: nome inválido (use letras, números, ponto, hífen ou sublinhado; até 40 caracteres).`);
      continue;
    }
    if (!role) {
      problems.push(`${label}: papel inválido (use leitura, operador ou admin). Confira a ordem: nome:papel:chave.`);
      continue;
    }
    if (key.length < MIN_ACCESS_KEY_LENGTH || !ACCESS_KEY_PATTERN.test(key)) {
      problems.push(
        `${label}: a chave deve ter pelo menos ${MIN_ACCESS_KEY_LENGTH} caracteres [A-Za-z0-9_-]. Gere com "npm run keygen".`,
      );
      continue;
    }
    if (names.has(name.toLowerCase())) {
      problems.push(`${label}: nome repetido; cada pessoa precisa de um nome próprio.`);
      continue;
    }
    const hash = await sha256(key);
    const hashId = Array.from(hash).join(',');
    if (hashes.has(hashId)) {
      problems.push(`${label}: chave repetida; cada pessoa precisa de uma chave própria.`);
      continue;
    }
    names.add(name.toLowerCase());
    hashes.add(hashId);
    keys.push({ name, role, hash });
  }
  return keys;
}

export async function loadConfig(env: EnvSource, mode: RunMode): Promise<AppConfig> {
  const problems: string[] = [];

  const advboxToken = readString(env, 'ADVBOX_API_TOKEN');
  const legalmailKey = readString(env, 'LEGALMAIL_API_KEY');
  if (!advboxToken && !legalmailKey) {
    problems.push('Defina ao menos ADVBOX_API_TOKEN ou LEGALMAIL_API_KEY.');
  }

  let advbox: AppConfig['advbox'];
  if (advboxToken) {
    const baseUrl = normalizeBaseUrl(
      readString(env, 'ADVBOX_BASE_URL') ?? DEFAULT_ADVBOX_BASE_URL,
      'ADVBOX_BASE_URL',
      problems,
    );
    if (baseUrl) advbox = { token: advboxToken, baseUrl };
  }

  let legalmail: AppConfig['legalmail'];
  if (legalmailKey) {
    const normalized = normalizeBaseUrl(
      readString(env, 'LEGALMAIL_BASE_URL') ?? DEFAULT_LEGALMAIL_BASE_URL,
      'LEGALMAIL_BASE_URL',
      problems,
    );
    // Os caminhos do catálogo já começam com /api/v1.
    if (normalized) legalmail = { apiKey: legalmailKey, baseUrl: normalized.replace(/\/api\/v1$/, '') };
  }

  const accessKeysRaw = readString(env, 'MCP_ACCESS_KEYS');
  const problemsBeforeKeys = problems.length;
  const accessKeys = await parseAccessKeys(accessKeysRaw, problems);
  if (mode === 'http' && accessKeys.length === 0 && problems.length === problemsBeforeKeys) {
    problems.push(
      'MCP_ACCESS_KEYS é obrigatória no modo HTTP (formato nome:papel:chave, separadas por vírgula). Gere chaves com "npm run keygen".',
    );
  }

  let localRole: Role = 'admin';
  const localRoleRaw = readString(env, 'MCP_LOCAL_ROLE');
  if (localRoleRaw !== undefined) {
    const parsed = parseRole(localRoleRaw);
    if (parsed) localRole = parsed;
    else problems.push('MCP_LOCAL_ROLE deve ser leitura, operador ou admin.');
  }

  let logLevel: LogLevel = 'info';
  const logLevelRaw = readString(env, 'LOG_LEVEL')?.toLowerCase();
  if (logLevelRaw !== undefined) {
    if ((LOG_LEVELS as readonly string[]).includes(logLevelRaw)) logLevel = logLevelRaw as LogLevel;
    else problems.push(`LOG_LEVEL deve ser um de: ${LOG_LEVELS.join(', ')}.`);
  }

  const maxResponseChars = readInteger(env, 'MCP_MAX_RESPONSE_CHARS', 60_000, 2_000, 400_000, problems);
  const upstreamTimeoutMs = readInteger(env, 'UPSTREAM_TIMEOUT_MS', 30_000, 1_000, 120_000, problems);
  const maxFileBytes = readInteger(env, 'MCP_MAX_FILE_BYTES', 10_485_760, 1_024, 15_728_640, problems);
  const maxRequestBodyBytes = readInteger(env, 'MCP_MAX_BODY_BYTES', 16_777_216, 65_536, 33_554_432, problems);
  const advboxRatePerMinute = readInteger(env, 'ADVBOX_RATE_LIMIT_PER_MINUTE', 25, 1, 30, problems);
  const legalmailRatePerMinute = readInteger(env, 'LEGALMAIL_RATE_LIMIT_PER_MINUTE', 50, 1, 60, problems);

  if (problems.length > 0) throw new ConfigError(problems);

  // Chave de assinatura dos tokens de confirmação: derivada dos segredos já configurados,
  // estável entre instâncias/isolates e inútil para quem não conhece esses segredos.
  const confirmKey = await sha256(
    [
      'mcp-advbox-legalmail:confirm:v1',
      advboxToken ?? '',
      legalmailKey ?? '',
      accessKeysRaw ?? '',
      readString(env, 'MCP_CONFIRM_SECRET') ?? '',
    ].join('\u0000'),
  );

  return {
    mode,
    advbox,
    legalmail,
    accessKeys,
    localRole,
    confirmKey,
    maxResponseChars,
    upstreamTimeoutMs,
    maxRequestBodyBytes,
    maxFileBytes,
    advboxRatePerMinute,
    legalmailRatePerMinute,
    logLevel,
  };
}
