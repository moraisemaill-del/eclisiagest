/**
 * Montagem das respostas das ferramentas.
 *
 * Toda resposta é um JSON em texto. Respostas grandes são reduzidas de forma
 * controlada (cortando itens da lista principal) e SEMPRE sinalizam o corte,
 * para o modelo nunca tratar um resultado parcial como completo.
 */
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { errorPayload, toAppError } from './errors.js';

export type ToolResult = CallToolResult;

export interface TruncationNote {
  itens_retornados?: number;
  itens_omitidos?: number;
  tamanho_original_caracteres: number;
  motivo: string;
  orientacao: string;
}

function findListKey(payload: Record<string, unknown>): string | undefined {
  let best: string | undefined;
  let bestSize = -1;
  for (const [key, value] of Object.entries(payload)) {
    if (!Array.isArray(value)) continue;
    const size = JSON.stringify(value).length;
    if (size > bestSize) {
      best = key;
      bestSize = size;
    }
  }
  return best;
}

/**
 * Reduz `dados` para caber em `maxChars`. Devolve os dados (possivelmente cortados)
 * e, se houve corte, a nota que o descreve.
 */
export function fitData(dados: unknown, maxChars: number): { dados: unknown; truncado?: TruncationNote } {
  const full = JSON.stringify(dados) ?? 'null';
  if (full.length <= maxChars) return { dados };

  const orientacao =
    'Resultado parcial. Refine os filtros ou use paginação (limit/offset menores) para obter o restante; não presuma que a lista está completa.';
  const motivo = `A resposta excedeu o limite de ${maxChars} caracteres deste servidor.`;

  // Localiza a lista principal: os próprios dados ou a maior lista de primeiro nível.
  let list: unknown[] | undefined;
  let rebuild: ((items: unknown[]) => unknown) | undefined;
  if (Array.isArray(dados)) {
    list = dados;
    rebuild = (items) => items;
  } else if (dados !== null && typeof dados === 'object') {
    const record = dados as Record<string, unknown>;
    const key = findListKey(record);
    if (key !== undefined) {
      list = record[key] as unknown[];
      rebuild = (items) => ({ ...record, [key]: items });
    }
  }

  if (list && rebuild && list.length > 1) {
    // Busca binária da maior quantidade de itens que cabe.
    let low = 0;
    let high = list.length - 1;
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      if (JSON.stringify(rebuild(list.slice(0, mid))).length <= maxChars) low = mid;
      else high = mid - 1;
    }
    if (low >= 1) {
      return {
        dados: rebuild(list.slice(0, low)),
        truncado: {
          itens_retornados: low,
          itens_omitidos: list.length - low,
          tamanho_original_caracteres: full.length,
          motivo,
          orientacao,
        },
      };
    }
  }

  return {
    dados: { previa_texto: full.slice(0, maxChars) },
    truncado: {
      tamanho_original_caracteres: full.length,
      motivo,
      orientacao:
        'Somente o início do conteúdo foi incluído (em texto, possivelmente JSON incompleto). Peça um recorte menor (filtros, seções ou paginação).',
    },
  };
}

export interface FittedData {
  dados: unknown;
  truncado?: TruncationNote;
}

/** Monta a resposta a partir de dados já ajustados por `fitData` (para quem calcula `meta` depois do corte). */
export function fittedResult(fitted: FittedData, meta?: Record<string, unknown>): ToolResult {
  const payload: Record<string, unknown> = { dados: fitted.dados };
  const mergedMeta: Record<string, unknown> = { ...meta };
  if (fitted.truncado) mergedMeta['truncado'] = fitted.truncado;
  if (Object.keys(mergedMeta).length > 0) payload['meta'] = mergedMeta;
  return { content: [{ type: 'text', text: JSON.stringify(payload) }] };
}

export function okResult(dados: unknown, maxChars: number, meta?: Record<string, unknown>): ToolResult {
  return fittedResult(fitData(dados, maxChars), meta);
}

/** Resposta estruturada que não é dado de API (ex.: pedido de confirmação). */
export function infoResult(payload: Record<string, unknown>): ToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(payload) }] };
}

export function errorResult(error: unknown): ToolResult {
  return { isError: true, content: [{ type: 'text', text: JSON.stringify(errorPayload(toAppError(error))) }] };
}
