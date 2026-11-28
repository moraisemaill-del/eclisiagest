/**
 * Catálogo das operações da API do LegalMail, gerado do OpenAPI oficial
 * (ver scripts/sync-legalmail-spec.mjs). Oferece busca, descrição e validação
 * dos parâmetros ANTES de qualquer chamada sair para a rede.
 */
import { parseDate, toIsoDate } from '../core/dates.js';
import { AppError } from '../core/errors.js';
import type { HttpMethod } from '../core/upstream.js';
import { CATALOG_DETAILS, CATALOG_INDEX_JSON, CATALOG_META } from './catalog.generated.js';

export interface QueryParamSpec {
  n: string;
  ty: string;
  r?: boolean;
  f?: string;
  e?: Array<string | number>;
  dep?: boolean;
  d?: string;
}

export interface MultipartPropSpec {
  n: string;
  ty: string;
  bin?: boolean;
  arr?: boolean;
}

export interface OperationIndex {
  m: HttpMethod;
  p: string;
  t: string[];
  s: string;
  q: QueryParamSpec[];
  b?: {
    required: boolean;
    json?: { required: string[]; props: string[]; type: string };
    multipart?: { required: string[]; props: MultipartPropSpec[] };
  };
  /** A resposta de sucesso é um arquivo (PDF/DOCX), não JSON. */
  bin?: boolean;
  /** Autentica por cabeçalho Authorization em vez de api_key na query. */
  hauth?: boolean;
}

export { CATALOG_META };

let operations: OperationIndex[] | undefined;
let byId: Map<string, OperationIndex> | undefined;

function load(): { operations: OperationIndex[]; byId: Map<string, OperationIndex> } {
  if (!operations || !byId) {
    operations = JSON.parse(CATALOG_INDEX_JSON) as OperationIndex[];
    byId = new Map(operations.map((op) => [operationId(op), op]));
  }
  return { operations, byId };
}

export function operationId(op: Pick<OperationIndex, 'm' | 'p'>): string {
  return `${op.m} ${op.p}`;
}

export function allOperations(): readonly OperationIndex[] {
  return load().operations;
}

/** Aceita "lawsuit/detail", "/lawsuit/detail" ou "/api/v1/lawsuit/detail" e devolve o caminho canônico. */
export function normalizePath(raw: string): string {
  const text = raw.trim();
  if (text === '' || text.includes('://') || text.includes('?') || text.includes('#') || /\s/.test(text)) {
    throw new AppError('validacao', `Caminho inválido: "${raw}".`, {
      service: 'legalmail',
      hint: 'Informe só o caminho do endpoint (ex.: /api/v1/lawsuit/detail), sem domínio e sem query string — os parâmetros vão em `consulta`.',
    });
  }
  const trimmed = text.replace(/^\/+|\/+$/g, '').replace(/^api\/v1\/?/i, '');
  return `/api/v1/${trimmed}`.replace(/\/+$/, '').toLowerCase();
}

export function findOperation(method: string, rawPath: string): OperationIndex | undefined {
  return load().byId.get(`${method.toUpperCase()} ${normalizePath(rawPath)}`);
}

/** Como `findOperation`, mas com erro orientado quando a operação não existe. */
export function requireOperation(method: string, rawPath: string): OperationIndex {
  const path = normalizePath(rawPath);
  const found = load().byId.get(`${method.toUpperCase()} ${path}`);
  if (found) return found;
  const samePath = allOperations().filter((op) => op.p === path);
  if (samePath.length > 0) {
    throw new AppError('validacao', `O endpoint ${path} não aceita o método ${method.toUpperCase()}.`, {
      service: 'legalmail',
      details: { metodos_disponiveis: samePath.map((op) => `${op.m} — ${op.s}`) },
    });
  }
  const suggestions = searchOperations({ termo: path.replace('/api/v1/', '').replace(/[/_-]+/g, ' '), limite: 5 });
  throw new AppError('nao_encontrado', `Endpoint inexistente no catálogo do LegalMail: ${method.toUpperCase()} ${path}.`, {
    service: 'legalmail',
    details: suggestions.length > 0 ? { talvez: suggestions.map((op) => `${op.m} ${op.p} — ${op.s}`) } : undefined,
    hint: 'Use legalmail_buscar_endpoints para localizar o endpoint correto.',
  });
}

export function operationDetails(id: string): Record<string, unknown> | undefined {
  const raw = CATALOG_DETAILS[id];
  return raw === undefined ? undefined : (JSON.parse(raw) as Record<string, unknown>);
}

// ---------------------------------------------------------------------------
// Busca
// ---------------------------------------------------------------------------

export function fold(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase();
}

export interface SearchOptions {
  termo?: string;
  tag?: string;
  metodo?: string;
  limite?: number;
}

export function searchOperations(options: SearchOptions): OperationIndex[] {
  const limit = options.limite ?? 20;
  const tag = options.tag ? fold(options.tag) : undefined;
  const method = options.metodo?.toUpperCase();
  let candidates = allOperations().filter(
    (op) => (!method || op.m === method) && (!tag || op.t.some((t) => fold(t).includes(tag))),
  );
  const tokens = fold(options.termo ?? '')
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length >= 2);
  if (tokens.length === 0) return candidates.slice(0, limit);

  const scored = candidates
    .map((op) => {
      const path = fold(op.p);
      const summary = fold(op.s);
      const tags = fold(op.t.join(' '));
      const params = fold(op.q.map((q) => q.n).join(' '));
      let score = 0;
      let matched = 0;
      for (const token of tokens) {
        let tokenScore = 0;
        if (path.includes(token)) tokenScore += 3;
        if (summary.includes(token)) tokenScore += 3;
        if (tags.includes(token)) tokenScore += 2;
        if (params.includes(token)) tokenScore += 1;
        if (tokenScore > 0) matched += 1;
        score += tokenScore;
      }
      // Prioriza operações que casam com todos os termos.
      if (matched === tokens.length) score += 5;
      return { op, score };
    })
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score);
  candidates = scored.map((entry) => entry.op);
  return candidates.slice(0, limit);
}

export function tagSummary(): Array<{ tag: string; operacoes: number }> {
  const counts = new Map<string, number>();
  for (const op of allOperations()) {
    for (const tag of op.t) counts.set(tag, (counts.get(tag) ?? 0) + 1);
  }
  return [...counts.entries()].map(([tag, operacoes]) => ({ tag, operacoes }));
}

// ---------------------------------------------------------------------------
// Validação
// ---------------------------------------------------------------------------

/**
 * Nomes que nunca podem vir de quem chama, em nenhuma grafia:
 *  - a chave de API (o PHP trata `api.key`, `api key` e `api[key` como `api_key`);
 *  - `_method`, que em vários frameworks troca o método HTTP da requisição.
 */
export function isReservedName(name: string): boolean {
  const normalized = name.trim().toLowerCase().replace(/[^a-z0-9]+/g, '_');
  return /^_*api_?key/.test(normalized) || /^_*method(_|$)/.test(normalized) || name.trim().startsWith('_');
}

/** Parâmetro não documentado aceitável: começa com letra; só letras, números, `_`, `-` e um `[]` final. */
const UNDOCUMENTED_NAME = /^[A-Za-z][A-Za-z0-9_-]{0,58}(\[\])?$/;

export type QueryInput = Record<string, unknown>;

function describeParams(op: OperationIndex): string[] {
  return op.q.map((q) => `${q.n}${q.r ? ' (obrigatório)' : ''}: ${q.ty}${q.e ? ` [${q.e.join(' | ')}]` : ''}`);
}

/** Valida e normaliza a query string conforme a especificação. Lança AppError com todos os problemas. */
export function validateQuery(
  op: OperationIndex,
  input: QueryInput | undefined,
  options: { allowUndocumented?: boolean } = {},
): Record<string, string> {
  const problems: string[] = [];
  let unknownRejected = false;
  const out: Record<string, string> = {};
  const specs = new Map(op.q.map((q) => [q.n, q]));
  const provided = Object.entries(input ?? {}).filter(([, value]) => value !== undefined && value !== null);

  for (const [name, value] of provided) {
    if (isReservedName(name)) {
      problems.push(`\`${name}\` não é permitido: a chave de API e o método HTTP são definidos só pelo servidor.`);
      continue;
    }
    const spec = specs.get(name);
    if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') {
      problems.push(`\`${name}\` deve ser um valor simples (texto ou número)`);
      continue;
    }
    let text = String(value).trim();
    if (!spec) {
      // A documentação oficial avisa que o servidor aceita alguns parâmetros fora do spec;
      // por padrão recusamos (um filtro com nome errado seria ignorado em silêncio), mas
      // quem leu a documentação pode liberar explicitamente.
      if (options.allowUndocumented && UNDOCUMENTED_NAME.test(name)) {
        if (text !== '') out[name] = text;
      } else {
        problems.push(`parâmetro desconhecido: \`${name}\``);
        unknownRejected = true;
      }
      continue;
    }
    if (text === '') continue;
    if (spec.ty === 'integer') {
      if (!/^-?\d+$/.test(text)) {
        problems.push(`\`${name}\` deve ser um número inteiro`);
        continue;
      }
    } else if (spec.ty === 'number') {
      if (!Number.isFinite(Number(text))) {
        problems.push(`\`${name}\` deve ser numérico`);
        continue;
      }
    } else if (spec.f === 'date') {
      const parts = parseDate(text);
      if (!parts) {
        problems.push(`\`${name}\` deve ser uma data válida no formato AAAA-MM-DD`);
        continue;
      }
      text = toIsoDate(parts);
    }
    if (spec.e) {
      const canonical = spec.e.find((option) => fold(String(option)) === fold(text));
      if (canonical === undefined) {
        problems.push(`\`${name}\` deve ser um de: ${spec.e.join(' | ')}`);
        continue;
      }
      text = String(canonical);
    }
    out[name] = text;
  }

  for (const spec of op.q) {
    if (spec.r && !(spec.n in out)) problems.push(`parâmetro obrigatório ausente: \`${spec.n}\``);
  }

  if (problems.length > 0) {
    throw new AppError('validacao', `Parâmetros de consulta inválidos para ${operationId(op)}: ${problems.join('; ')}.`, {
      service: 'legalmail',
      details: { parametros_aceitos: describeParams(op) },
      hint:
        'Corrija os parâmetros em `consulta`. Use legalmail_descrever_endpoint para ver a documentação completa.' +
        (unknownRejected
          ? ' Se a descrição oficial do endpoint citar esse parâmetro mesmo sem listá-lo, repita com `aceitar_parametros_nao_documentados: true`.'
          : ''),
    });
  }
  return out;
}

export type BodyPlan =
  | { kind: 'none' }
  | { kind: 'json'; value: Record<string, unknown> }
  | { kind: 'multipart'; fields: Record<string, string>; fileFields: MultipartPropSpec[] };

export interface BodyInput {
  corpo?: Record<string, unknown>;
  formulario?: Record<string, unknown>;
  /** Campos de arquivo informados (um por arquivo). */
  arquivos?: Array<{ campo: string }>;
}

function isEmptyRecord(value: Record<string, unknown> | undefined): boolean {
  return value === undefined || Object.keys(value).length === 0;
}

/** Decide JSON x multipart e valida campos obrigatórios e nomes de campos de arquivo. */
export function planBody(op: OperationIndex, input: BodyInput): BodyPlan {
  const id = operationId(op);
  const files = input.arquivos ?? [];
  const hasFiles = files.length > 0;
  const fail = (message: string, details?: unknown): AppError =>
    new AppError('validacao', `${id}: ${message}`, {
      service: 'legalmail',
      details,
      hint: 'Use legalmail_descrever_endpoint para ver o corpo esperado.',
    });

  for (const [where, record] of [['corpo', input.corpo], ['formulario', input.formulario]] as const) {
    const reserved = Object.keys(record ?? {}).filter((key) => isReservedName(key));
    if (reserved.length > 0) {
      throw fail(`chave não permitida em \`${where}\`: ${reserved.join(', ')} (a chave de API e o método HTTP são definidos só pelo servidor).`);
    }
  }

  if (!op.b) {
    if (!isEmptyRecord(input.corpo) || !isEmptyRecord(input.formulario) || hasFiles) {
      throw fail('esta operação não aceita corpo nem arquivos; os dados vão em `consulta`.');
    }
    return { kind: 'none' };
  }

  const useMultipart = Boolean(op.b.multipart) && (hasFiles || !op.b.json);
  if (hasFiles && !op.b.multipart) throw fail('esta operação não aceita arquivos.');

  if (!useMultipart) {
    const json = op.b.json;
    if (!json) throw fail('corpo não suportado.');
    if (!isEmptyRecord(input.formulario)) throw fail('envie os dados em `corpo` (JSON), não em `formulario`.');
    const body = input.corpo;
    if (body === undefined) {
      if (op.b.required) throw fail('`corpo` é obrigatório.', { campos_obrigatorios: json.required, campos_aceitos: json.props });
      return { kind: 'none' };
    }
    const missing = json.required.filter((name) => body[name] === undefined || body[name] === null);
    if (missing.length > 0) {
      throw fail(`campos obrigatórios ausentes em \`corpo\`: ${missing.join(', ')}.`, { campos_aceitos: json.props });
    }
    return { kind: 'json', value: body };
  }

  const multipart = op.b.multipart;
  if (!multipart) throw fail('corpo não suportado.');
  const binaryProps = multipart.props.filter((prop) => prop.bin);
  const textProps = new Map(multipart.props.filter((prop) => !prop.bin).map((prop) => [prop.n, prop]));

  // Em multipart os campos de texto vêm de `formulario`; `corpo` é aceito como sinônimo.
  const rawFields = { ...(input.corpo ?? {}), ...(input.formulario ?? {}) };
  const fields: Record<string, string> = {};
  const problems: string[] = [];
  for (const [name, value] of Object.entries(rawFields)) {
    if (value === undefined || value === null) continue;
    const prop = textProps.get(name);
    if (!prop) {
      problems.push(`campo de formulário desconhecido: \`${name}\``);
      continue;
    }
    if (Array.isArray(value)) {
      if (!value.every((item) => typeof item === 'string' || typeof item === 'number')) {
        problems.push(`\`${name}\` deve ser uma lista de valores simples`);
        continue;
      }
      fields[name] = value.join(',');
    } else if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      fields[name] = String(value);
    } else {
      problems.push(`\`${name}\` deve ser um valor simples`);
    }
  }

  const fileCounts = new Map<string, number>();
  for (const file of files) {
    const prop = binaryProps.find((candidate) => candidate.n === file.campo);
    if (!prop) {
      problems.push(`campo de arquivo desconhecido: \`${file.campo}\` (aceitos: ${binaryProps.map((p) => p.n).join(', ') || 'nenhum'})`);
      continue;
    }
    const count = (fileCounts.get(prop.n) ?? 0) + 1;
    fileCounts.set(prop.n, count);
    if (count > 1 && !prop.arr) problems.push(`o campo \`${prop.n}\` aceita apenas um arquivo`);
  }

  for (const name of multipart.required) {
    const isFile = binaryProps.some((prop) => prop.n === name);
    if (isFile ? !fileCounts.has(name) : !(name in fields)) {
      problems.push(isFile ? `arquivo obrigatório ausente no campo \`${name}\`` : `campo obrigatório ausente: \`${name}\``);
    }
  }
  // Operações cujo único conteúdo é o arquivo (ex.: arquivo principal da petição).
  if (op.b.required && files.length === 0 && Object.keys(fields).length === 0) {
    problems.push('nenhum dado enviado; informe `arquivos` e/ou `formulario`');
  }

  if (problems.length > 0) {
    throw fail(`${problems.join('; ')}.`, {
      campos_de_formulario: [...textProps.keys()],
      campos_de_arquivo: binaryProps.map((prop) => `${prop.n}${prop.arr ? ' (aceita vários)' : ''}`),
      obrigatorios: multipart.required,
    });
  }
  return { kind: 'multipart', fields, fileFields: binaryProps };
}
