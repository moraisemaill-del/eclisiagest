"""Modelos de dados. Importar este pacote registra todas as tabelas em ``Base.metadata``."""

from claudio.models.administrative import AdministrativeIntimation, AdministrativeTask
from claudio.models.audit import AuditEntry, AuditHead
from claudio.models.autonomy import AutonomyConfirmation, AutonomyEvent, AutonomyState
from claudio.models.judicial import JudicialIntimation, JudicialTask
from claudio.models.knowledge import KnowledgeConflict, KnowledgeItem, KnowledgeSource, KnowledgeVersion
from claudio.models.operation import Operation
from claudio.models.settings import ActionPermission, AppSetting
from claudio.models.user import AuthSession, User

__all__ = [
    "ActionPermission",
    "AdministrativeIntimation",
    "AdministrativeTask",
    "AppSetting",
    "AuditEntry",
    "AuditHead",
    "AuthSession",
    "AutonomyConfirmation",
    "AutonomyEvent",
    "AutonomyState",
    "JudicialIntimation",
    "JudicialTask",
    "KnowledgeConflict",
    "KnowledgeItem",
    "KnowledgeSource",
    "KnowledgeVersion",
    "Operation",
    "User",
]
