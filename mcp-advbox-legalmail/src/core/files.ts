/**
 * Preparação de arquivos para upload (multipart): a partir de base64 ou de uma URL https.
 *
 * O download por URL tem proteção contra SSRF: só https na porta padrão, sem
 * credenciais, sem IP literal, sem nomes internos, redirecionamentos revalidados
 * um a um e, quando o runtime permite (Node), verificação dos IPs resolvidos.
 */
import { sha256 } from './config.js';
import { AppError } from './errors.js';
import type { Runtime } from './runtime.js';
import { discardBody } from './upstream.js';

export interface FileInput {
  campo: string;
  nome_arquivo?: string;
  conteudo_base64?: string;
  url?: string;
  tipo_mime?: string;
}

export interface PreparedFile {
  field: string;
  filename: string;
  contentType: string;
  bytes: Uint8Array;
  /** Identidade do conteúdo para o token de confirmação. */
  digest: string;
}

const MIME_BY_EXTENSION: Record<string, string> = {
  pdf: 'application/pdf',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  txt: 'text/plain',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
};

const MAX_REDIRECTS = 3;
const DOWNLOAD_TIMEOUT_MS = 30_000;
const BLOCKED_SUFFIXES = ['.localhost', '.local', '.internal', '.lan', '.intranet', '.home.arpa', '.corp'];
/** Serviços de DNS curinga que apontam qualquer nome para um IP embutido nele (ex.: 127.0.0.1.nip.io). */
const WILDCARD_DNS_SUFFIXES = ['.nip.io', '.sslip.io', '.xip.io', '.localtest.me', '.lvh.me', '.vcap.me'];

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export function sanitizeFilename(raw: string): string {
  const base = raw.split(/[\\/]/).pop() ?? '';
  // Remove caracteres de controle e os que quebram o cabeçalho multipart.
  const cleaned = base.replace(/[\u0000-\u001f\u007f"<>|:*?]/g, '').trim();
  return cleaned.slice(0, 200);
}

function mimeFor(filename: string, declared?: string): string {
  if (declared && /^[\w.+-]+\/[\w.+-]+$/.test(declared.trim())) return declared.trim().toLowerCase();
  const extension = filename.includes('.') ? (filename.split('.').pop() ?? '').toLowerCase() : '';
  return MIME_BY_EXTENSION[extension] ?? 'application/octet-stream';
}

export function decodeBase64(text: string, maxBytes: number): Uint8Array {
  // Aceita data URL e quebras de linha; rejeita qualquer outro caractere.
  const body = text.replace(/^data:[^,]*,/, '').replace(/\s+/g, '');
  if (body === '' || !/^[A-Za-z0-9+/_-]+={0,2}$/.test(body)) {
    throw new AppError('validacao', '`conteudo_base64` não é um base64 válido.', { service: 'servidor' });
  }
  const estimated = Math.floor((body.length * 3) / 4);
  if (estimated > maxBytes + 3) {
    throw new AppError('validacao', `Arquivo acima do limite de ${Math.floor(maxBytes / 1024 / 1024)} MB.`, {
      service: 'servidor',
    });
  }
  let binary: string;
  try {
    binary = atob(body.replace(/-/g, '+').replace(/_/g, '/'));
  } catch {
    throw new AppError('validacao', '`conteudo_base64` não é um base64 válido.', { service: 'servidor' });
  }
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
  if (out.byteLength === 0) throw new AppError('validacao', 'O arquivo enviado está vazio.', { service: 'servidor' });
  if (out.byteLength > maxBytes) {
    throw new AppError('validacao', `Arquivo acima do limite de ${Math.floor(maxBytes / 1024 / 1024)} MB.`, {
      service: 'servidor',
    });
  }
  return out;
}

function isIpLiteral(hostname: string): boolean {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(hostname) || hostname.includes(':') || hostname.startsWith('[');
}

/** true para endereços que nunca devem ser alcançados por um download (rede interna, loopback etc.). */
export function isPrivateAddress(address: string): boolean {
  const ip = address.toLowerCase().replace(/^\[|\]$/g, '');
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(ip);
  const v4 = mapped ? mapped[1] : ip;
  if (v4 && /^\d{1,3}(\.\d{1,3}){3}$/.test(v4)) {
    const [a, b] = v4.split('.').map(Number) as [number, number];
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 192 && b === 0) ||
      (a === 198 && (b === 18 || b === 19)) ||
      a >= 224
    );
  }
  return ip === '::' || ip === '::1' || /^f[cd]/.test(ip) || /^fe[89ab]/.test(ip) || ip.startsWith('ff');
}

export async function assertSafeDownloadUrl(rt: Runtime, raw: string): Promise<URL> {
  const unsafe = (reason: string): AppError =>
    new AppError('validacao', `URL de arquivo recusada: ${reason}.`, {
      service: 'servidor',
      hint: 'Use uma URL pública https (porta padrão) que entregue o arquivo diretamente, ou envie o conteúdo em base64.',
    });
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw unsafe('não é uma URL válida');
  }
  if (url.protocol !== 'https:') throw unsafe('apenas https é aceito');
  if (url.username || url.password) throw unsafe('não pode conter usuário/senha');
  if (url.port !== '' && url.port !== '443') throw unsafe('apenas a porta padrão 443 é aceita');
  // "localhost." e "intranet.local." são os mesmos hosts: o ponto final não pode driblar as regras.
  if (url.hostname.endsWith('.')) throw unsafe('nome de host com ponto final não é aceito');
  const hostname = url.hostname.toLowerCase();
  if (isIpLiteral(hostname)) throw unsafe('endereço IP literal não é aceito');
  const dotted = `.${hostname}`;
  if (
    hostname === 'localhost' ||
    !hostname.includes('.') ||
    BLOCKED_SUFFIXES.some((suffix) => dotted.endsWith(suffix)) ||
    WILDCARD_DNS_SUFFIXES.some((suffix) => dotted.endsWith(suffix))
  ) {
    throw unsafe('nome de host interno');
  }
  if (rt.resolveHost) {
    let addresses: string[];
    try {
      addresses = await rt.resolveHost(hostname);
    } catch {
      throw unsafe('o host não pôde ser resolvido');
    }
    if (addresses.length === 0 || addresses.some((address) => isPrivateAddress(address))) {
      throw unsafe('o host aponta para um endereço de rede interna');
    }
  }
  return url;
}

/** Lê o corpo até `maxBytes`; devolve null (e interrompe o download) se passar do teto. */
async function readCapped(response: Response, maxBytes: number): Promise<Uint8Array | null> {
  if (!response.body) return new Uint8Array(0);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      void reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function safeDecode(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

async function download(rt: Runtime, rawUrl: string, maxBytes: number, signal?: AbortSignal): Promise<{ bytes: Uint8Array; finalUrl: URL; headers: Headers }> {
  let current = await assertSafeDownloadUrl(rt, rawUrl);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const timeout = AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS);
    let response: Response;
    try {
      response = await rt.fetch(current, {
        method: 'GET',
        redirect: 'manual',
        signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
      });
    } catch (error) {
      throw new AppError('rede', 'Não foi possível baixar o arquivo da URL informada.', {
        service: 'servidor',
        hint: 'Confirme que a URL está acessível publicamente e entrega o arquivo diretamente.',
        cause: error,
      });
    }
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      discardBody(response);
      if (!location) break;
      current = await assertSafeDownloadUrl(rt, new URL(location, current).toString());
      continue;
    }
    if (!response.ok) {
      discardBody(response);
      throw new AppError('validacao', `A URL do arquivo respondeu HTTP ${response.status}.`, {
        service: 'servidor',
        hint: 'Links de compartilhamento que abrem uma página (e não o arquivo) não servem; use um link de download direto.',
      });
    }
    const declared = Number(response.headers.get('content-length') ?? '');
    if (Number.isFinite(declared) && declared > maxBytes) {
      discardBody(response);
      throw new AppError('validacao', `Arquivo acima do limite de ${Math.floor(maxBytes / 1024 / 1024)} MB.`, { service: 'servidor' });
    }
    // Leitura em fluxo com teto: o Content-Length pode faltar ou mentir.
    const buffer = await readCapped(response, maxBytes);
    if (buffer === null) {
      throw new AppError('validacao', `Arquivo acima do limite de ${Math.floor(maxBytes / 1024 / 1024)} MB.`, { service: 'servidor' });
    }
    if (buffer.byteLength === 0) throw new AppError('validacao', 'A URL devolveu um arquivo vazio.', { service: 'servidor' });
    return { bytes: buffer, finalUrl: current, headers: response.headers };
  }
  throw new AppError('validacao', 'A URL do arquivo redireciona vezes demais.', { service: 'servidor' });
}

export async function prepareFile(rt: Runtime, input: FileInput, signal?: AbortSignal): Promise<PreparedFile> {
  const hasBase64 = typeof input.conteudo_base64 === 'string' && input.conteudo_base64.trim() !== '';
  const hasUrl = typeof input.url === 'string' && input.url.trim() !== '';
  if (hasBase64 === hasUrl) {
    throw new AppError('validacao', `Arquivo do campo "${input.campo}": informe exatamente um entre \`conteudo_base64\` e \`url\`.`, {
      service: 'servidor',
    });
  }
  const maxBytes = rt.config.maxFileBytes;
  let bytes: Uint8Array;
  let fallbackName = '';
  let headerType: string | undefined;
  if (hasBase64) {
    bytes = decodeBase64(input.conteudo_base64 as string, maxBytes);
  } else {
    const result = await download(rt, (input.url as string).trim(), maxBytes, signal);
    bytes = result.bytes;
    fallbackName = safeDecode(result.finalUrl.pathname.split('/').pop() ?? '');
    headerType = (result.headers.get('content-type') ?? '').split(';')[0]?.trim() || undefined;
    if (headerType && headerType.startsWith('text/html')) {
      throw new AppError('validacao', 'A URL devolveu uma página HTML, não o arquivo.', {
        service: 'servidor',
        hint: 'Use um link de download direto do arquivo.',
      });
    }
  }
  const filename = sanitizeFilename(input.nome_arquivo ?? fallbackName);
  if (filename === '') {
    throw new AppError('validacao', `Arquivo do campo "${input.campo}": informe \`nome_arquivo\` (com extensão, ex.: peticao.pdf).`, {
      service: 'servidor',
    });
  }
  const contentType = mimeFor(filename, input.tipo_mime ?? (headerType === 'application/octet-stream' ? undefined : headerType));
  return { field: input.campo, filename, contentType, bytes, digest: toHex(await sha256(bytes)) };
}
