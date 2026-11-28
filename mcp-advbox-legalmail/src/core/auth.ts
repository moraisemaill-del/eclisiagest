/**
 * Autenticação do endpoint HTTP por chave de acesso pessoal.
 *
 * A chave pode chegar de duas formas:
 *  - cabeçalho `Authorization: Bearer <chave>` (Claude Code, clientes que aceitam cabeçalhos);
 *  - último segmento da URL `/mcp/<chave>` (conectores personalizados do Claude,
 *    que só aceitam uma URL).
 * A comparação é feita sobre hashes SHA-256, em tempo constante e sem saída antecipada.
 */
import { sha256, type AccessKey, type Principal } from './config.js';

export function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= (a[i] as number) ^ (b[i] as number);
  return diff === 0;
}

export interface PresentedKey {
  key: string | undefined;
  /** Caminho sem a chave, para roteamento e logs. */
  route: string;
}

const BEARER = /^Bearer\s+(.+)$/i;

/** Extrai a chave apresentada e devolve o caminho já sem ela. */
export function extractPresentedKey(request: Request, url: URL): PresentedKey {
  const path = url.pathname.replace(/\/+$/, '') || '/';
  let key: string | undefined;
  let route = path;
  const pathMatch = /^\/mcp\/([^/]+)$/.exec(path);
  if (pathMatch && pathMatch[1]) {
    route = '/mcp';
    try {
      key = decodeURIComponent(pathMatch[1]);
    } catch {
      key = pathMatch[1];
    }
  }
  const header = request.headers.get('authorization');
  const bearer = header ? BEARER.exec(header.trim()) : null;
  if (bearer && bearer[1]) key = bearer[1].trim();
  return { key, route };
}

export async function authenticate(presented: string | undefined, accessKeys: readonly AccessKey[]): Promise<Principal | null> {
  // Calcula o hash mesmo sem chave, para o tempo de resposta não revelar o motivo da recusa.
  const candidate = await sha256(presented ?? '');
  let match: AccessKey | null = null;
  for (const accessKey of accessKeys) {
    if (timingSafeEqual(candidate, accessKey.hash)) match = accessKey;
  }
  if (!presented || !match) return null;
  return { name: match.name, role: match.role };
}
