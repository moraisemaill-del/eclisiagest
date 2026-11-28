/**
 * Registro uniforme de ferramentas MCP.
 *
 * Cada ferramenta declara o papel mínimo exigido; quem não tem o papel nem enxerga a
 * ferramenta. Todo handler roda dentro de um invólucro que mede a duração, registra
 * um log de auditoria (sem dados pessoais) e converte qualquer exceção em resposta
 * de erro estruturada — uma ferramenta nunca derruba a sessão.
 */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { ToolAnnotations } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { roleAllows, type Principal, type Role } from './config.js';
import { toAppError } from './errors.js';
import { errorResult, type ToolResult } from './result.js';
import type { Runtime } from './runtime.js';

export interface ToolContext {
  rt: Runtime;
  principal: Principal;
}

export interface ToolExtra {
  signal?: AbortSignal;
}

export interface ToolDefinition<Shape extends z.ZodRawShape> {
  name: string;
  title: string;
  description: string;
  shape: Shape;
  minRole: Role;
  annotations: ToolAnnotations;
  handler: (args: z.output<z.ZodObject<Shape>>, ctx: ToolContext, extra: ToolExtra) => Promise<ToolResult>;
}

export const READ_ONLY: ToolAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
};

export const WRITE_ADDITIVE: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: true,
};

export const WRITE_DESTRUCTIVE: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true,
};

/**
 * Última barreira contra vazamento: se uma API devolver (em erro ou eco) algum segredo
 * do servidor, ele é trocado por um marcador antes de a resposta chegar ao modelo.
 */
export function redactSecrets(rt: Runtime, result: ToolResult): ToolResult {
  const secrets = [rt.config.advbox?.token, rt.config.legalmail?.apiKey].filter(
    (secret): secret is string => typeof secret === 'string' && secret.length >= 8,
  );
  if (secrets.length === 0) return result;
  let changed = false;
  const content = result.content.map((item) => {
    if (item.type !== 'text') return item;
    let text = item.text;
    for (const secret of secrets) {
      if (text.includes(secret)) {
        text = text.split(secret).join('[segredo-oculto]');
        changed = true;
      }
    }
    return text === item.text ? item : { ...item, text };
  });
  return changed ? { ...result, content } : result;
}

/** Registra a ferramenta se o papel de quem está conectado permitir. Devolve se registrou. */
export function registerTool<Shape extends z.ZodRawShape>(
  server: McpServer,
  ctx: ToolContext,
  definition: ToolDefinition<Shape>,
): boolean {
  if (!roleAllows(ctx.principal.role, definition.minRole)) return false;
  // Objeto estrito: um parâmetro com nome errado é recusado em vez de ignorado em silêncio
  // (um filtro ignorado devolveria dados sem filtro, o que é pior que um erro).
  const inputSchema = z.strictObject(definition.shape);
  server.registerTool(
    definition.name,
    {
      title: definition.title,
      description: definition.description,
      inputSchema,
      annotations: { title: definition.title, ...definition.annotations },
    },
    (async (args: unknown, extra: { signal?: AbortSignal }): Promise<ToolResult> => {
      const startedAt = ctx.rt.clock.now();
      try {
        const result = redactSecrets(
          ctx.rt,
          await definition.handler(args as z.output<z.ZodObject<Shape>>, ctx, { signal: extra?.signal }),
        );
        ctx.rt.log.info('ferramenta', {
          nome: definition.name,
          usuario: ctx.principal.name,
          papel: ctx.principal.role,
          ok: result.isError !== true,
          ms: ctx.rt.clock.now() - startedAt,
        });
        return result;
      } catch (error) {
        const appError = toAppError(error);
        ctx.rt.log.warn('ferramenta', {
          nome: definition.name,
          usuario: ctx.principal.name,
          papel: ctx.principal.role,
          ok: false,
          erro: appError.kind,
          status: appError.status,
          ms: ctx.rt.clock.now() - startedAt,
        });
        return redactSecrets(ctx.rt, errorResult(appError));
      }
    }) as never,
  );
  return true;
}
