/**
 * Política de acesso por operação da API do LegalMail.
 *
 * A API não tem ambiente de teste: toda chamada atinge o workspace de produção.
 * Por isso cada operação é classificada explicitamente:
 *
 *  - leitura   → qualquer papel; sem efeito colateral.
 *  - escrita   → papel `operador` ou superior.
 *  - sensivel  → papel `admin` + confirmação em duas etapas (protocolo no tribunal,
 *                exclusões irreversíveis, usuários, credenciais).
 *  - bloqueada → nunca executada por este servidor (transporta senhas/certificados).
 *
 * Além disso, toda exclusão e toda escrita que consome créditos exige confirmação.
 * A lista segue as "Ações que exigem confirmação humana explícita" do guia oficial
 * para agentes (https://app.legalmail.com.br/agents.md).
 */
import type { Role } from '../core/config.js';

export type OperationClass = 'leitura' | 'escrita' | 'sensivel' | 'bloqueada';

export interface OperationPolicy {
  classe: OperationClass;
  papel_minimo: Role;
  exige_confirmacao: boolean;
  custo_padrao?: string;
  avisos: string[];
  motivo_bloqueio?: string;
}

/** Operações que este servidor nunca executa. */
const BLOCKED: Record<string, string> = {
  'POST /api/v1/certificate':
    'Envia o certificado digital (.pfx) e a senha dele. Esse material não deve trafegar por um assistente de IA: faça o envio diretamente na plataforma LegalMail.',
  'POST /api/v1/courts-systems':
    'Envia login, senha e segundo fator do advogado no tribunal. Faça a habilitação diretamente na plataforma LegalMail.',
  'PUT /api/v1/courts-systems':
    'Altera login, senha e segundo fator do advogado no tribunal. Faça a alteração diretamente na plataforma LegalMail.',
};

/** POSTs que apenas consultam (não alteram nada). */
const READ_ONLY_POSTS = new Set<string>([
  'POST /api/v1/complaintsandpleadings/status',
  'POST /api/v1/complaintsandpleadings/editor/pdf',
]);

/** Operações sensíveis: papel admin + confirmação humana. */
const SENSITIVE: Record<string, string[]> = {
  'POST /api/v1/complaint/send': [
    'PROTOCOLA a petição inicial no tribunal — ato processual real e definitivo.',
    'Confirme com o humano: tipo de peça (fk_peca), certificado (fk_certificado) e perfil do peticionante (perfil_acesso). Nunca escolha "o mais provável".',
    'Cuidado com data_protocolo no futuro: o protocolo fica AGENDADO em vez de ser enviado agora.',
    'Se responder 422 por campo faltante, corrija com PUT /api/v1/complaint e reenvie; nunca crie outra petição.',
  ],
  'POST /api/v1/pleading/send': [
    'PROTOCOLA a petição intermediária no tribunal — ato processual real e definitivo.',
    'Confirme com o humano: tipo de peça (fk_peca), certificado (o fk_certificado gravado na criação da petição, em POST /api/v1/pleading), solicitante(s) (`solicitantes`, obrigatório no corpo), perfil do peticionante (perfil_acesso) e, quando houver, intimações/substabelecimento.',
    'Ciência com renúncia ao prazo NÃO se desfaz: confirme qual intimação antes de enviar.',
    'Cuidado com data_protocolo no futuro: o protocolo fica AGENDADO em vez de ser enviado agora.',
  ],
  'POST /api/v1/complaintsandpleadings/cancel': [
    'Cancela um pedido de protocolo — NÃO pode ser desfeito. Confirme qual petição (idpeticoes).',
    'Erros desta rota vêm com HTTP 200 e "status":"error" no corpo: leia o campo status.',
    'O reenvio, se houver, é feito pela cópia em rascunho devolvida em idpeticoes_rascunho.',
  ],
  'POST /api/v1/lawsuit/delete': [
    'Exclui o processo do workspace. Cada chamada consome uma das 3 exclusões permitidas por processo.',
    'block_process=true bloqueia a reimportação futura — avise o humano se for usar.',
    'Se responder 409 por petição em andamento, mostre as petições ao humano; NÃO cancele nenhuma por conta própria.',
  ],
  'DELETE /api/v1/party': ['Exclui uma parte (dados pessoais). Confirme com o humano antes.'],
  'POST /api/v1/users': [
    'Cria um usuário com acesso ao workspace. `senha` deve ser enviada como hash MD5, nunca em texto puro.',
    'Confirme com o humano, principalmente se o perfil for administrador.',
  ],
  'PUT /api/v1/users': ['Altera um usuário do workspace. `senha`, se enviada, deve ser hash MD5.'],
  'DELETE /api/v1/users': ['Remove um usuário do workspace. Confirme com o humano antes.'],
  'PUT /api/v1/workspace/certificates/authorized': [
    'A lista enviada SUBSTITUI a atual: quem ficar de fora perde o acesso ao certificado.',
    'Leia `autorizados` em GET /api/v1/workspace/certificates, mostre ao humano como a lista ficará e confirme.',
  ],
  'DELETE /api/v1/courts-systems': ['Desabilita sistema(s) de tribunal de um usuário — interrompe a captura de intimações desse sistema.'],
};

/** Escritas que consomem créditos: papel operador, mas com confirmação. */
const CONFIRM_BECAUSE_PAID = new Set<string>([
  'POST /api/v1/uploads/request',
  'POST /api/v1/lawsuit/case-files/update',
  'POST /api/v1/lawsuit/case-files/download/request',
]);

/** Preços padrão publicados; o preço vigente do workspace está no Painel da API. */
const DEFAULT_COSTS: Record<string, string> = {
  'POST /api/v1/complaint/send': 'R$ 0,85 por protocolo aceito (inclusive agendado); estornado se cancelado antes de protocolar',
  'POST /api/v1/uploads/request': 'R$ 0,05 a R$ 1,00 por processo, conforme o tamanho (R$ 0,05 sem os autos); debitado na conclusão',
  'POST /api/v1/pleading/send': 'R$ 0,25 por protocolo aceito; estornado se cancelado antes de protocolar',
  'POST /api/v1/lawsuit/case-files/update': 'R$ 0,15 por atualização enfileirada',
  'GET /api/v1/lawsuit/search': 'R$ 0,07 por requisição (por página, independente da quantidade de resultados)',
  'GET /api/v1/lawsuit/detail': 'R$ 0,05 por requisição',
  'GET /api/v1/notices': 'R$ 0,05 por requisição (por página)',
  'GET /api/v1/lawsuit/docket-entry/url': 'R$ 0,02 por documento',
  'POST /api/v1/lawsuit/case-files/download/request': 'R$ 0,02 POR AUTO do processo (um processo volumoso custa muito mais que uma chamada)',
};

/** Armadilhas conhecidas, exibidas junto da descrição e do pedido de confirmação. */
const EXTRA_WARNINGS: Record<string, string[]> = {
  'POST /api/v1/uploads/request': [
    'Pedido em LOTE: HTTP 200 não significa que todos entraram — percorra `resultados[]` e trate cada item com status "error".',
    '`tribunal` e `sistema` devem ser exatamente os valores de GET /api/v1/uploads/allowed-systems (ex.: "TRT-2", "pje_trt").',
  ],
  'POST /api/v1/lawsuit/case-files/download/request': [
    'Para poucas peças, GET /api/v1/lawsuit/docket-entry/url (R$ 0,02 por documento) costuma sair muito mais barato.',
  ],
  'GET /api/v1/lawsuit/case-files/download/status': [
    'Use `output_url` preenchido como critério de conclusão (o texto do status varia entre FINISHED e COMPLETED). Não consulte em laço.',
  ],
  'POST /api/v1/complaintsandpleadings/status': [
    'Limite próprio: no máximo 1 consulta a cada 5 segundos para a MESMA petição. Não consulte em laço.',
  ],
  'POST /api/v1/complaint': [
    'Cria um novo processo/petição inicial. Nunca reenvie este POST para "corrigir" — use PUT /api/v1/complaint; reenvio cria duplicata.',
  ],
  'POST /api/v1/party': [
    'Com um `documento` já cadastrado, este POST SOBRESCREVE a parte existente (campos omitidos ficam vazios). Para corrigir um campo, use PUT /api/v1/party.',
  ],
  'POST /api/v1/lawsuit/archive': ['Arquivar remove automaticamente o prazo do processo.'],
  'POST /api/v1/lawsuit/assign': ['Com o módulo Gestor de Tarefas ativo esta rota responde 409; o encarregamento passa a ser feito pelas tarefas.'],
  'POST /api/v1/tasks': [
    'Encarregar alguém dá a essa pessoa visibilidade do processo da tarefa.',
    '`idusuarios` define o CRIADOR da tarefa — na plataforma, só o criador edita.',
    'Só vincule processo que já tenha número (fk_processo de inicial não protocolada responde 422).',
  ],
  'PUT /api/v1/tasks': [
    '`encarregados` e `etiquetas` são o estado FINAL, não um acréscimo: leia a tarefa antes e reenvie a lista completa.',
    'Encarregar alguém dá a essa pessoa visibilidade do processo da tarefa.',
  ],
  'GET /api/v1/filings/receipt': ['409 significa apenas que ainda não há recibo; não use esta rota para acompanhar o protocolo em laço.'],
  'POST /api/v1/complaintsandpleadings/attachments': [
    'Consulte antes GET /api/v1/complaintsandpleadings/attachments/rules para saber extensões e tamanhos aceitos.',
    'Um anexo com o mesmo nome de outro já ativo responde 409 — isso confirma que ele já foi salvo; não renomeie para forçar.',
  ],
  'POST /api/v1/complaintsandpleadings/file': ['Somente PDF. Um novo envio SUBSTITUI o arquivo principal anterior.'],
};

function methodOf(id: string): string {
  return id.slice(0, id.indexOf(' '));
}

export function policyFor(id: string): OperationPolicy {
  const avisos = [...(SENSITIVE[id] ?? []), ...(EXTRA_WARNINGS[id] ?? [])];
  const custo_padrao = DEFAULT_COSTS[id];
  const base = { avisos, ...(custo_padrao ? { custo_padrao } : {}) };

  const blocked = BLOCKED[id];
  if (blocked) {
    return { ...base, classe: 'bloqueada', papel_minimo: 'admin', exige_confirmacao: false, motivo_bloqueio: blocked };
  }
  if (id in SENSITIVE) {
    return { ...base, classe: 'sensivel', papel_minimo: 'admin', exige_confirmacao: true };
  }
  const method = methodOf(id);
  if (method === 'GET' || READ_ONLY_POSTS.has(id)) {
    return { ...base, classe: 'leitura', papel_minimo: 'leitura', exige_confirmacao: false };
  }
  return {
    ...base,
    classe: 'escrita',
    papel_minimo: 'operador',
    exige_confirmacao: method === 'DELETE' || CONFIRM_BECAUSE_PAID.has(id),
  };
}

/** Todos os identificadores citados nas tabelas acima (usado nos testes para detectar rotas renomeadas). */
export function referencedOperationIds(): string[] {
  return [
    ...Object.keys(BLOCKED),
    ...READ_ONLY_POSTS,
    ...Object.keys(SENSITIVE),
    ...CONFIRM_BECAUSE_PAID,
    ...Object.keys(DEFAULT_COSTS),
    ...Object.keys(EXTRA_WARNINGS),
  ];
}
