"""Portão de execução: o que o Claude planeja só vira ação depois de passar por aqui.

O modelo propõe; o backend decide. As sete verificações abaixo são feitas em
código, a cada operação, e o resultado de cada uma fica registrado.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from enum import StrEnum
from typing import Any

from sqlalchemy import or_, select

from claudio.autonomy.control_center import ControlCenter, Grant
from claudio.core.db import Database
from claudio.models.enums import (
    ALWAYS_REQUIRE_AUTHORIZATION,
    ApprovalStatus,
    AutonomyPolicy,
    ConflictStatus,
    KnowledgeScope,
    OpOrigin,
    Panel,
    Sensitivity,
)
from claudio.models.knowledge import KnowledgeConflict, KnowledgeItem
from claudio.models.settings import ActionPermission


class Verdict(StrEnum):
    ALLOW = "allow"
    NEEDS_AUTHORIZATION = "needs_authorization"
    DENY = "deny"


@dataclass(frozen=True)
class Check:
    number: int
    name: str
    passed: bool
    detail: str


@dataclass
class ActionRequest:
    action_key: str
    panel: Panel
    origin: OpOrigin
    grant: Grant | None = None
    # Procedimento aprovado da base de conhecimento que fundamenta a ação.
    procedure_item_id: str | None = None
    # Dados indispensáveis: nome -> valor. Valor vazio reprova.
    required_data: dict[str, Any] = field(default_factory=dict)
    responsible: str | None = None
    conflicts: list[str] = field(default_factory=list)
    # Autorização específica do usuário para ESTA operação.
    user_authorized: bool = False


@dataclass
class GateDecision:
    verdict: Verdict
    checks: list[Check]

    @property
    def allowed(self) -> bool:
        return self.verdict == Verdict.ALLOW

    def explain(self) -> str:
        failed = [c for c in self.checks if not c.passed]
        if not failed:
            return "Todas as verificações foram atendidas."
        return " ".join(c.detail for c in failed)

    def to_dict(self) -> dict:
        return {"verdict": self.verdict.value,
                "checks": [{"n": c.number, "name": c.name, "passed": c.passed, "detail": c.detail}
                           for c in self.checks]}


def _empty(value: Any) -> bool:
    return value is None or (isinstance(value, (str, list, dict, tuple, set)) and len(value) == 0) \
        or (isinstance(value, str) and not value.strip())


class ExecutionGate:
    def __init__(self, db: Database, control: ControlCenter):
        self.db = db
        self.control = control

    def evaluate(self, req: ActionRequest) -> GateDecision:
        checks: list[Check] = []
        deny = False
        needs_auth = False
        autonomous = req.origin == OpOrigin.AUTONOMOUS and not req.user_authorized

        # 1. Modo autônomo ativado
        if autonomous:
            ok = self.control.is_grant_valid(req.grant)
            checks.append(Check(1, "modo autônomo", ok, "Modo autônomo em vigor." if ok
                                else "O modo autônomo não está ativado."))
            deny |= not ok
        else:
            checks.append(Check(1, "modo autônomo", True, "Não se aplica: operação comandada pelo usuário."))

        with self.db.session() as s:
            perm = s.get(ActionPermission, req.action_key)
            item = s.get(KnowledgeItem, req.procedure_item_id) if req.procedure_item_id else None
            # Conflito aberto na base de conhecimento sobre o procedimento usado também é conflito.
            kb_conflicts = [] if item is None else list(s.scalars(
                select(KnowledgeConflict.description).where(
                    KnowledgeConflict.status == ConflictStatus.OPEN,
                    or_(KnowledgeConflict.item_a_id == item.id, KnowledgeConflict.item_b_id == item.id))))

        # 2. Ação permitida
        sensitive = False
        if perm is None:
            checks.append(Check(2, "ação permitida", False,
                                f"A ação “{req.action_key}” não consta do catálogo de ações permitidas."))
            deny = True
        elif perm.panel != req.panel.value:
            checks.append(Check(2, "ação permitida", False,
                                f"A ação “{req.action_key}” pertence ao painel {perm.panel}, não ao {req.panel.value}."))
            deny = True
        else:
            sensitive = Sensitivity(perm.sensitivity) in ALWAYS_REQUIRE_AUTHORIZATION
            policy = AutonomyPolicy(perm.autonomy_policy)
            if autonomous and policy == AutonomyPolicy.NEVER:
                checks.append(Check(2, "ação permitida", False,
                                    "Esta ação não pode ser executada de forma autônoma."))
                deny = True
            else:
                checks.append(Check(2, "ação permitida", True, "Ação catalogada."))
                if autonomous and policy == AutonomyPolicy.ASK:
                    needs_auth = True

        # 3. Regra aprovada
        if item is None:
            checks.append(Check(3, "regra aprovada", False,
                                "Não há procedimento aprovado da Controladoria que fundamente esta ação."))
            deny = True
        elif item.approval_status != ApprovalStatus.APPROVED or item.current_version < 1:
            checks.append(Check(3, "regra aprovada", False,
                                f"O procedimento {item.code} ainda não está aprovado."))
            deny = True
        elif item.scope not in (KnowledgeScope.GENERAL, req.panel.value):
            checks.append(Check(3, "regra aprovada", False,
                                f"O procedimento {item.code} é do fluxo {item.scope} e não vale para o painel "
                                f"{req.panel.value}."))
            deny = True
        else:
            checks.append(Check(3, "regra aprovada", True, f"Procedimento {item.code}, versão {item.current_version}."))

        # 4. Dados suficientes
        missing = [name for name, value in req.required_data.items() if _empty(value)]
        checks.append(Check(4, "dados suficientes", not missing,
                            "Dados completos." if not missing else "Faltam dados: " + ", ".join(missing) + "."))
        deny |= bool(missing)

        # 5. Responsável identificado
        has_resp = not _empty(req.responsible)
        checks.append(Check(5, "responsável identificado", has_resp,
                            f"Responsável: {req.responsible}." if has_resp else "O responsável não foi identificado."))
        deny |= not has_resp

        # 6. Conflito
        conflicts = [*req.conflicts, *kb_conflicts]
        checks.append(Check(6, "sem conflito", not conflicts,
                            "Nenhum conflito." if not conflicts
                            else "Informações conflitantes: " + "; ".join(c.rstrip(".") for c in conflicts) + "."))
        deny |= bool(conflicts)

        # 7. Autorização adicional
        if sensitive and not req.user_authorized:
            checks.append(Check(7, "autorização adicional", False,
                                "Operação sensível: exige autorização específica do usuário."))
            needs_auth = True
        elif needs_auth:
            checks.append(Check(7, "autorização adicional", False,
                                "Esta ação não foi previamente aprovada para execução autônoma."))
        else:
            checks.append(Check(7, "autorização adicional", True, "Não exige autorização adicional."))

        if deny:
            return GateDecision(Verdict.DENY, checks)
        if needs_auth:
            return GateDecision(Verdict.NEEDS_AUTHORIZATION, checks)
        return GateDecision(Verdict.ALLOW, checks)
