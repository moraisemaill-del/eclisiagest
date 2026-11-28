#!/usr/bin/env node
/**
 * Gera src/legalmail/catalog.generated.ts a partir do OpenAPI oficial do LegalMail.
 *
 * Uso:
 *   npm run legalmail:sync                      # baixa a especificação publicada
 *   npm run legalmail:sync -- --from arquivo.yaml   # usa um arquivo local
 *
 * O catálogo é um retrato (snapshot) versionado no repositório: o servidor nunca
 * baixa a especificação em tempo de execução, então o comportamento é determinístico.
 * Depois de sincronizar, rode `npm run check` — os testes acusam endpoints novos
 * que ainda não foram classificados em src/legalmail/policy.ts.
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';

const SPEC_URL = 'https://app.legalmail.com.br/assets/docs/openapi.yaml';
const HTTP_METHODS = ['get', 'post', 'put', 'patch', 'delete'];
const SHORT_DESCRIPTION_CHARS = 200;
const RESPONSE_DESCRIPTION_CHARS = 900;
const RESPONSE_EXAMPLE_CHARS = 3000;

const here = dirname(fileURLToPath(import.meta.url));
const outFile = resolve(here, '../src/legalmail/catalog.generated.ts');

function fail(message) {
  console.error(`[legalmail:sync] ERRO: ${message}`);
  process.exit(1);
}

async function loadSpecText() {
  const fromIndex = process.argv.indexOf('--from');
  if (fromIndex !== -1) {
    const file = process.argv[fromIndex + 1];
    if (!file) fail('informe o caminho do arquivo depois de --from');
    return { text: readFileSync(resolve(process.cwd(), file), 'utf8'), source: SPEC_URL };
  }
  const response = await fetch(SPEC_URL, { signal: AbortSignal.timeout(60_000) });
  if (!response.ok) fail(`download falhou: HTTP ${response.status}`);
  return { text: await response.text(), source: SPEC_URL };
}

function shorten(text, max) {
  if (typeof text !== 'string') return undefined;
  const flat = text.replace(/\s+/g, ' ').trim();
  if (flat.length <= max) return flat;
  return `${flat.slice(0, max - 1).trimEnd()}…`;
}

function capText(text, max) {
  if (typeof text !== 'string') return undefined;
  const trimmed = text.trim();
  if (trimmed.length <= max) return trimmed;
  return `${trimmed.slice(0, max - 1).trimEnd()}…`;
}

function isBinarySchema(schema) {
  return Boolean(schema && schema.type === 'string' && schema.format === 'binary');
}

function buildParameter(raw) {
  const schema = raw.schema ?? {};
  const full = {
    name: raw.name,
    required: raw.required === true,
    type: schema.type ?? 'string',
  };
  if (schema.format) full.format = schema.format;
  if (Array.isArray(schema.enum)) full.enum = schema.enum;
  if (schema.default !== undefined) full.default = schema.default;
  if (schema.minimum !== undefined) full.minimum = schema.minimum;
  if (schema.maximum !== undefined) full.maximum = schema.maximum;
  if (schema.example !== undefined) full.example = schema.example;
  if (raw.deprecated === true) full.deprecated = true;
  if (raw.description) full.description = raw.description.trim();
  return full;
}

function buildOperation(method, path, pathItem, op) {
  const rawParameters = [...(pathItem.parameters ?? []), ...(op.parameters ?? [])];
  for (const parameter of rawParameters) {
    if (parameter.$ref) fail(`${method} ${path}: parâmetro com $ref não é suportado pelo gerador`);
  }
  // `api_key` é injetada pelo servidor; parâmetros de cabeçalho não são expostos às ferramentas.
  const usesHeaderAuth = rawParameters.some(
    (p) => p.in === 'header' && String(p.name).toLowerCase() === 'authorization',
  );
  const parameters = rawParameters
    .filter((p) => p.in === 'query' && p.name !== 'api_key')
    .map(buildParameter);

  const indexBody = {};
  const detailBody = {};
  const content = op.requestBody?.content ?? {};
  for (const [contentType, media] of Object.entries(content)) {
    const schema = media.schema ?? {};
    if (schema.$ref) fail(`${method} ${path}: corpo com $ref não é suportado pelo gerador`);
    const properties = schema.properties ?? {};
    if (contentType === 'application/json') {
      indexBody.json = {
        required: Array.isArray(schema.required) ? schema.required : [],
        props: Object.keys(properties),
        type: schema.type ?? 'object',
      };
    } else if (contentType === 'multipart/form-data') {
      indexBody.multipart = {
        required: Array.isArray(schema.required) ? schema.required : [],
        props: Object.entries(properties).map(([name, prop]) => {
          const entry = { n: name, ty: prop.type ?? 'string' };
          if (isBinarySchema(prop)) entry.bin = true;
          if (prop.type === 'array') {
            entry.arr = true;
            if (isBinarySchema(prop.items)) entry.bin = true;
          }
          return entry;
        }),
      };
    } else {
      fail(`${method} ${path}: tipo de corpo não suportado: ${contentType}`);
    }
    const detailMedia = { schema };
    if (media.example !== undefined) detailMedia.example = media.example;
    if (media.examples !== undefined) detailMedia.examples = media.examples;
    detailBody[contentType] = detailMedia;
  }

  let binaryResponse = false;
  const responses = {};
  for (const [code, response] of Object.entries(op.responses ?? {})) {
    const entry = {};
    const description = capText(response.description, RESPONSE_DESCRIPTION_CHARS);
    if (description) entry.description = description;
    for (const [contentType, media] of Object.entries(response.content ?? {})) {
      if (contentType !== 'application/json') {
        if (code.startsWith('2')) binaryResponse = true;
        entry.content_types = [...(entry.content_types ?? []), contentType];
        continue;
      }
      if (!code.startsWith('2')) continue;
      const example =
        media.example ?? (media.examples ? Object.values(media.examples)[0]?.value : undefined);
      if (example !== undefined && JSON.stringify(example).length <= RESPONSE_EXAMPLE_CHARS) {
        entry.example = example;
      }
    }
    responses[code] = entry;
  }

  const id = `${method.toUpperCase()} ${path}`;
  const index = {
    m: method.toUpperCase(),
    p: path,
    t: op.tags ?? [],
    s: op.summary ?? '',
    q: parameters.map((p) => {
      const entry = { n: p.name, ty: p.type };
      if (p.required) entry.r = true;
      if (p.format) entry.f = p.format;
      if (p.enum) entry.e = p.enum;
      if (p.deprecated) entry.dep = true;
      const short = shorten(p.description, SHORT_DESCRIPTION_CHARS);
      if (short) entry.d = short;
      return entry;
    }),
  };
  if (Object.keys(indexBody).length > 0) {
    index.b = { required: op.requestBody?.required === true, ...indexBody };
  }
  if (binaryResponse) index.bin = true;
  if (usesHeaderAuth) index.hauth = true;

  const detail = {
    description: (op.description ?? '').trim(),
    parameters,
    responses,
  };
  if (Object.keys(detailBody).length > 0) {
    detail.requestBody = { required: op.requestBody?.required === true, content: detailBody };
  }
  return { id, index, detail };
}

function previousOperationIds() {
  if (!existsSync(outFile)) return null;
  const match = readFileSync(outFile, 'utf8').match(/^export const CATALOG_OPERATION_IDS: readonly string\[\] = (\[.*\]);$/m);
  if (!match) return null;
  try {
    return JSON.parse(match[1]);
  } catch {
    return null;
  }
}

const { text, source } = await loadSpecText();
const spec = parse(text);
if (!spec || typeof spec !== 'object' || !spec.paths) fail('especificação sem a seção `paths`');
if (spec.components && Object.keys(spec.components).length > 0) {
  fail('a especificação passou a usar `components`; o gerador precisa ser atualizado para resolver $ref');
}

const operations = [];
for (const [path, pathItem] of Object.entries(spec.paths)) {
  for (const method of HTTP_METHODS) {
    if (pathItem[method]) operations.push(buildOperation(method, path, pathItem, pathItem[method]));
  }
}
if (operations.length === 0) fail('nenhuma operação encontrada');

const ids = operations.map((op) => op.id);
if (new Set(ids).size !== ids.length) fail('operações duplicadas na especificação');

const meta = {
  source,
  api_base_url: spec.servers?.[0]?.url ?? 'https://api.legalmail.com.br/',
  spec_version: String(spec.info?.version ?? ''),
  spec_sha256: createHash('sha256').update(text).digest('hex'),
  generated_at: new Date().toISOString(),
  operation_count: operations.length,
};

const before = previousOperationIds();

const lines = [
  '// ARQUIVO GERADO AUTOMATICAMENTE por scripts/sync-legalmail-spec.mjs — não edite à mão.',
  `// Fonte: ${source}`,
  '/* eslint-disable */',
  '',
  `export const CATALOG_META = ${JSON.stringify(meta, null, 2)} as const;`,
  '',
  `export const CATALOG_OPERATION_IDS: readonly string[] = ${JSON.stringify(ids)};`,
  '',
  '/** Índice compacto de todas as operações (JSON). */',
  `export const CATALOG_INDEX_JSON: string = ${JSON.stringify(JSON.stringify(operations.map((op) => op.index)))};`,
  '',
  '/** Documentação completa de cada operação (JSON por operação, decodificado sob demanda). */',
  'export const CATALOG_DETAILS: Readonly<Record<string, string>> = {',
  ...operations.map((op) => `  ${JSON.stringify(op.id)}: ${JSON.stringify(JSON.stringify(op.detail))},`),
  '};',
  '',
];
writeFileSync(outFile, lines.join('\n'), 'utf8');

console.error(`[legalmail:sync] ${operations.length} operações gravadas em ${outFile}`);
if (before) {
  const added = ids.filter((id) => !before.includes(id));
  const removed = before.filter((id) => !ids.includes(id));
  if (added.length) console.error(`[legalmail:sync] NOVAS (classifique em src/legalmail/policy.ts):\n  ${added.join('\n  ')}`);
  if (removed.length) console.error(`[legalmail:sync] REMOVIDAS:\n  ${removed.join('\n  ')}`);
  if (!added.length && !removed.length) console.error('[legalmail:sync] lista de operações inalterada');
}
