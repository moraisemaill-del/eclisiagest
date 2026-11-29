"""Vocabulário do domínio. Guardado como texto no banco para facilitar migrações."""

from __future__ import annotations

from enum import StrEnum


class Mode(StrEnum):
    MANUAL = "manual"
    AUTONOMOUS = "autonomous"
    PAUSED = "paused"


MODE_LABEL = {Mode.MANUAL: "MANUAL", Mode.AUTONOMOUS: "AUTÔNOMO", Mode.PAUSED: "PAUSADO"}


class Origin(StrEnum):
    """De onde veio um pedido de mudança de estado ou um conteúdo."""

    # Canais de comando do usuário autenticado
    UI_BUTTON = "ui_button"
    TEXT_COMMAND = "text_command"
    VOICE_COMMAND = "voice_command"
    API = "api"
    # O próprio sistema (só pode reduzir autonomia, salvo política de inicialização aprovada)
    SYSTEM_BOOT = "system_boot"
    SYSTEM_SAFETY = "system_safety"
    STARTUP_POLICY = "startup_policy"
    # Conteúdo: nunca é comando
    DOCUMENT = "document"
    EMAIL = "email"
    INTIMATION = "intimation"
    WEB_PAGE = "web_page"
    THIRD_PARTY_MESSAGE = "third_party_message"
    INTEGRATION = "integration"
    TOOL_RESULT = "tool_result"
    MODEL = "model"


USER_COMMAND_ORIGINS = frozenset(
    {Origin.UI_BUTTON, Origin.TEXT_COMMAND, Origin.VOICE_COMMAND, Origin.API}
)
SYSTEM_ORIGINS = frozenset({Origin.SYSTEM_BOOT, Origin.SYSTEM_SAFETY, Origin.STARTUP_POLICY})

ORIGIN_LABEL = {
    Origin.UI_BUTTON: "botão da interface",
    Origin.TEXT_COMMAND: "comando de texto",
    Origin.VOICE_COMMAND: "comando de voz",
    Origin.API: "API autenticada",
    Origin.SYSTEM_BOOT: "inicialização do sistema",
    Origin.SYSTEM_SAFETY: "segurança do sistema",
    Origin.STARTUP_POLICY: "política de inicialização aprovada",
    Origin.DOCUMENT: "documento",
    Origin.EMAIL: "e-mail",
    Origin.INTIMATION: "intimação",
    Origin.WEB_PAGE: "página da internet",
    Origin.THIRD_PARTY_MESSAGE: "mensagem de terceiros",
    Origin.INTEGRATION: "integração externa",
    Origin.TOOL_RESULT: "resultado de ferramenta",
    Origin.MODEL: "modelo de IA",
}


class Outcome(StrEnum):
    APPLIED = "applied"
    NOOP = "noop"
    REJECTED = "rejected"
    PENDING_CONFIRMATION = "pending_confirmation"


class Role(StrEnum):
    OWNER = "owner"
    OPERATOR = "operator"
    VIEWER = "viewer"


class Panel(StrEnum):
    JUDICIAL = "judicial"
    ADMINISTRATIVE = "administrative"
    SYSTEM = "system"


class OpOrigin(StrEnum):
    AUTONOMOUS = "autonomous"
    MANUAL = "manual"


class OpStatus(StrEnum):
    PLANNED = "planned"
    AWAITING_AUTHORIZATION = "awaiting_authorization"
    RUNNING = "running"
    SUSPENDED = "suspended"
    COMPLETED = "completed"
    FAILED = "failed"
    CANCELLED = "cancelled"
    INTERRUPTED = "interrupted"


OP_OPEN = frozenset(
    {OpStatus.PLANNED, OpStatus.AWAITING_AUTHORIZATION, OpStatus.RUNNING, OpStatus.SUSPENDED}
)

OP_STATUS_LABEL = {
    OpStatus.PLANNED: "planejada",
    OpStatus.AWAITING_AUTHORIZATION: "aguardando autorização",
    OpStatus.RUNNING: "em execução",
    OpStatus.SUSPENDED: "suspensa",
    OpStatus.COMPLETED: "concluída e verificada",
    OpStatus.FAILED: "falhou",
    OpStatus.CANCELLED: "cancelada",
    OpStatus.INTERRUPTED: "interrompida",
}


class AutonomyPolicy(StrEnum):
    """O que o modo autônomo pode fazer com uma ação catalogada."""

    AUTO = "auto"  # previamente aprovada: executa sozinho
    ASK = "ask"  # prepara e aguarda autorização
    NEVER = "never"  # não executa de forma autônoma


class Sensitivity(StrEnum):
    NORMAL = "normal"
    PAYMENT = "payment"
    DELETION = "deletion"
    EXTERNAL_COMMUNICATION = "external_communication"
    SENSITIVE_LEGAL_CHANGE = "sensitive_legal_change"


# Classes que exigem autorização específica por operação, com ou sem modo autônomo.
ALWAYS_REQUIRE_AUTHORIZATION = frozenset(
    {
        Sensitivity.PAYMENT,
        Sensitivity.DELETION,
        Sensitivity.EXTERNAL_COMMUNICATION,
        Sensitivity.SENSITIVE_LEGAL_CHANGE,
    }
)


class ApprovalStatus(StrEnum):
    DRAFT = "draft"
    PENDING = "pending"
    APPROVED = "approved"
    REJECTED = "rejected"
    SUPERSEDED = "superseded"
    REVOKED = "revoked"


class KnowledgeCategory(StrEnum):
    UNCLASSIFIED = "nao_classificado"
    JUDICIAL_PROCEDURE = "procedimento_judicial"
    ADMINISTRATIVE_PROCEDURE = "procedimento_administrativo"
    OPERATIONAL_RULE = "regra_operacional"
    EXCEPTION = "excecao"
    RESPONSIBILITY = "responsabilidade"
    WORKFLOW = "fluxo_de_trabalho"
    GUIDANCE = "orientacao"
    TEMPLATE = "modelo"
    REFERENCE_DOCUMENT = "documento_de_referencia"
    CHANGE_HISTORY = "historico_de_alteracoes"


class KnowledgeScope(StrEnum):
    UNDEFINED = "indefinido"
    JUDICIAL = "judicial"
    ADMINISTRATIVE = "administrative"
    GENERAL = "general"


class JudicialStatus(StrEnum):
    NEW = "nova"
    IN_ANALYSIS = "em_analise"
    AWAITING_ACTION = "aguardando_providencia"
    AWAITING_AUTHORIZATION = "aguardando_autorizacao"
    IN_PROGRESS = "em_andamento"
    DONE = "concluida"
    ARCHIVED = "arquivada"


class JudicialKind(StrEnum):
    UNCLASSIFIED = "nao_classificada"
    DISPATCH = "despacho"
    DECISION = "decisao"
    SENTENCE = "sentenca"
    JUDGMENT = "acordao"
    ORDINARY_ACT = "ato_ordinatorio"
    OTHER = "outro"


class AdministrativeStatus(StrEnum):
    RECEIVED = "recebida"
    CLASSIFIED = "classificada"
    IN_ANALYSIS = "em_analise"
    AWAITING_ACTION = "aguardando_providencia"
    AWAITING_AUTHORIZATION = "aguardando_autorizacao"
    IN_PROGRESS = "em_acompanhamento"
    CLOSED = "encerrada"


class TaskStatus(StrEnum):
    OPEN = "aberta"
    IN_PROGRESS = "em_andamento"
    DONE = "concluida"
    CANCELLED = "cancelada"


CATEGORY_LABEL = {
    KnowledgeCategory.UNCLASSIFIED: "Sem classificação",
    KnowledgeCategory.JUDICIAL_PROCEDURE: "Procedimento judicial",
    KnowledgeCategory.ADMINISTRATIVE_PROCEDURE: "Procedimento administrativo",
    KnowledgeCategory.OPERATIONAL_RULE: "Regra operacional",
    KnowledgeCategory.EXCEPTION: "Exceção",
    KnowledgeCategory.RESPONSIBILITY: "Responsabilidade",
    KnowledgeCategory.WORKFLOW: "Fluxo de trabalho",
    KnowledgeCategory.GUIDANCE: "Orientação",
    KnowledgeCategory.TEMPLATE: "Modelo",
    KnowledgeCategory.REFERENCE_DOCUMENT: "Documento de referência",
    KnowledgeCategory.CHANGE_HISTORY: "Histórico de alterações",
}
SCOPE_LABEL = {
    KnowledgeScope.UNDEFINED: "Não definido",
    KnowledgeScope.JUDICIAL: "Judicial",
    KnowledgeScope.ADMINISTRATIVE: "Administrativo",
    KnowledgeScope.GENERAL: "Geral (os dois fluxos)",
}
APPROVAL_LABEL = {
    ApprovalStatus.DRAFT: "Rascunho",
    ApprovalStatus.PENDING: "Pendente de aprovação",
    ApprovalStatus.APPROVED: "Aprovado",
    ApprovalStatus.REJECTED: "Recusado",
    ApprovalStatus.SUPERSEDED: "Substituído",
    ApprovalStatus.REVOKED: "Revogado",
}


class ConflictStatus(StrEnum):
    OPEN = "open"
    RESOLVED = "resolved"
    DISMISSED = "dismissed"
