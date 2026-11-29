"""Registro de operações: o que foi planejado, o que está rodando, o que parou e por quê.

A admissão de uma operação autônoma confere a autorização e grava a operação
na mesma transação. Não existe janela em que uma operação nasce depois de a
autonomia ter sido retirada.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any

from sqlalchemy import func, select, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from claudio.audit import AuditLog
from claudio.auth.service import Actor
from claudio.autonomy.errors import AutonomyRevoked, OperationError, StopRequested
from claudio.core.clock import iso, utcnow
from claudio.core.db import Database
from claudio.core.events import EventBus
from claudio.models.autonomy import AutonomyState
from claudio.models.enums import OP_OPEN, OP_STATUS_LABEL, Mode, OpOrigin, OpStatus, Role
from claudio.models.operation import Operation


@dataclass(frozen=True)
class Verification:
    """Evidência de que o resultado real foi conferido (ex.: releitura no sistema externo)."""

    ok: bool
    evidence: str
    details: dict[str, Any] | None = None


@dataclass
class OperationsReport:
    """O que aconteceu com as operações autônomas numa mudança de modo."""

    cancelled: list[dict] = field(default_factory=list)
    suspended: list[dict] = field(default_factory=list)
    stopping: list[dict] = field(default_factory=list)
    resumed: list[dict] = field(default_factory=list)
    awaiting_decision: list[dict] = field(default_factory=list)
    needs_treatment: list[dict] = field(default_factory=list)

    def to_dict(self) -> dict:
        return {k: getattr(self, k) for k in
                ("cancelled", "suspended", "stopping", "resumed", "awaiting_decision", "needs_treatment")}

    def summary_pt(self) -> str:
        parts: list[str] = []
        if self.stopping:
            parts.append(f"{_n(len(self.stopping), 'operação em andamento está sendo interrompida', 'operações em andamento estão sendo interrompidas')} no próximo ponto seguro")
        if self.cancelled:
            parts.append(_n(len(self.cancelled), "operação planejada foi cancelada sem ser iniciada", "operações planejadas foram canceladas sem serem iniciadas"))
        if self.suspended:
            parts.append(_n(len(self.suspended), "operação planejada ficou suspensa", "operações planejadas ficaram suspensas"))
        if self.awaiting_decision:
            parts.append(_n(len(self.awaiting_decision), "operação preparada continua aguardando a sua autorização", "operações preparadas continuam aguardando a sua autorização"))
        if self.needs_treatment:
            parts.append(_n(len(self.needs_treatment), "operação precisa de tratamento", "operações precisam de tratamento"))
        if self.resumed:
            parts.append(_n(len(self.resumed), "operação suspensa voltou à fila", "operações suspensas voltaram à fila"))
        return ("; ".join(parts) + ".") if parts else ""


def _n(count: int, singular: str, plural: str) -> str:
    return f"{count} {singular if count == 1 else plural}"


def op_brief(op: Operation) -> dict:
    return {"id": op.id, "title": op.title, "panel": op.panel, "kind": op.kind,
            "status": op.status, "steps_done": op.steps_done, "steps_total": op.steps_total}


def op_dict(op: Operation) -> dict:
    return {
        **op_brief(op),
        "status_label": OP_STATUS_LABEL.get(OpStatus(op.status), op.status),
        "origin": op.origin,
        "grant_epoch": op.grant_epoch,
        "stop_requested": op.stop_requested,
        "current_step": op.current_step,
        "status_note": op.status_note,
        "requires_treatment": op.requires_treatment,
        "treated_at": iso(op.treated_at),
        "treatment_note": op.treatment_note,
        "authorized": op.authorized_by_user_id is not None,
        "verification": op.verification,
        "created_at": iso(op.created_at),
        "started_at": iso(op.started_at),
        "finished_at": iso(op.finished_at),
    }


class OperationRegistry:
    def __init__(self, db: Database, audit: AuditLog, bus: EventBus):
        self.db = db
        self.audit = audit
        self.bus = bus
        self.boot_id: str | None = None

    # ---- admissão ----------------------------------------------------------
    def plan_autonomous(self, grant, *, kind: str, panel: str, title: str, idempotency_key: str,
                        payload: dict | None = None, steps_total: int = 0,
                        awaiting_authorization: bool = False) -> tuple[Operation, bool]:
        """Registra uma operação autônoma. Devolve ``(operação, criada_agora)``.

        Levanta ``AutonomyRevoked`` se a autorização não valer mais. Repetir a
        mesma ``idempotency_key`` devolve a operação já existente.
        """
        try:
            with self.db.session() as s:
                existing = s.scalar(select(Operation).where(Operation.idempotency_key == idempotency_key))
                if existing is not None:
                    return existing, False
                self._admit(s, grant)
                op = Operation(
                    idempotency_key=idempotency_key, kind=kind, panel=panel, title=title,
                    origin=OpOrigin.AUTONOMOUS, grant_epoch=grant.epoch, payload=payload,
                    steps_total=steps_total, boot_id=self.boot_id,
                    status=OpStatus.AWAITING_AUTHORIZATION if awaiting_authorization else OpStatus.PLANNED,
                )
                s.add(op)
                s.flush()
                self.audit.record(s, action="operation.planned", entity="operation", entity_id=op.id,
                                  data={"kind": kind, "panel": panel, "title": title, "origem": "autônoma",
                                        "epoch": grant.epoch, "aguarda_autorizacao": awaiting_authorization})
        except IntegrityError:
            with self.db.session() as s:
                existing = s.scalar(select(Operation).where(Operation.idempotency_key == idempotency_key))
                if existing is None:
                    raise
                return existing, False
        self.bus.publish("operations.changed", {"id": op.id})
        return op, True

    def create_manual(self, actor: Actor, *, kind: str, panel: str, title: str, idempotency_key: str,
                      payload: dict | None = None, steps_total: int = 0) -> tuple[Operation, bool]:
        """Operação pedida diretamente pelo usuário. Não depende do modo autônomo."""
        if actor.kind != "user" or actor.role == Role.VIEWER:
            raise OperationError("Usuário sem permissão para executar operações.", "forbidden")
        with self.db.session() as s:
            existing = s.scalar(select(Operation).where(Operation.idempotency_key == idempotency_key))
            if existing is not None:
                return existing, False
            op = Operation(idempotency_key=idempotency_key, kind=kind, panel=panel, title=title,
                           origin=OpOrigin.MANUAL, payload=payload, steps_total=steps_total,
                           requested_by_user_id=actor.user_id, authorized_by_user_id=actor.user_id,
                           authorized_at=utcnow(), boot_id=self.boot_id)
            s.add(op)
            s.flush()
            self.audit.record(s, action="operation.planned", actor_kind="user", actor_id=actor.user_id,
                              actor_name=actor.name, entity="operation", entity_id=op.id,
                              data={"kind": kind, "panel": panel, "title": title, "origem": "comando do usuário"})
        self.bus.publish("operations.changed", {"id": op.id})
        return op, True

    @staticmethod
    def _admit(s: Session, grant) -> None:
        """Confere a autorização e segura a linha de estado até o commit."""
        admitted = s.execute(
            update(AutonomyState)
            .where(AutonomyState.id == 1, AutonomyState.mode == Mode.AUTONOMOUS,
                   AutonomyState.epoch == grant.epoch)
            .values(admissions=AutonomyState.admissions + 1)
        )
        if admitted.rowcount != 1:
            raise AutonomyRevoked("A autorização de autonomia não está mais em vigor.")

    # ---- ciclo de vida -----------------------------------------------------
    def begin(self, op_id: str, grant=None) -> Operation:
        with self.db.session() as s:
            op = self._get(s, op_id)
            if op.status != OpStatus.PLANNED:
                raise OperationError(f"A operação não está planejada (situação: {op.status}).", "bad_status")
            if self._needs_grant(op):
                if grant is None or op.grant_epoch != grant.epoch:
                    raise AutonomyRevoked("Operação planejada sob uma autorização que não vale mais.")
                self._admit(s, grant)
            started = s.execute(
                update(Operation).where(Operation.id == op_id, Operation.status == OpStatus.PLANNED)
                .values(status=OpStatus.RUNNING, started_at=utcnow(), updated_at=utcnow(), boot_id=self.boot_id)
            )
            if started.rowcount != 1:  # outro executor pegou primeiro
                raise OperationError("A operação já foi iniciada por outro executor.", "concurrent")
            self.audit.record(s, action="operation.started", entity="operation", entity_id=op_id,
                              data={"title": op.title})
            s.refresh(op)
        self.bus.publish("operations.changed", {"id": op_id})
        return op

    def checkpoint(self, op_id: str, grant=None) -> None:
        """Chamado antes de cada etapa. Levanta ``StopRequested`` se a operação deve parar."""
        with self.db.session() as s:
            op = self._get(s, op_id)
            if op.stop_requested:
                raise StopRequested(op.status_note or "parada solicitada")
            if self._needs_grant(op):
                state = s.get(AutonomyState, 1)
                if (grant is None or state is None or state.mode != Mode.AUTONOMOUS
                        or state.epoch != grant.epoch or op.grant_epoch != grant.epoch):
                    raise StopRequested("modo autônomo desativado")

    def step_started(self, op_id: str, name: str) -> None:
        with self.db.session() as s:
            s.execute(update(Operation).where(Operation.id == op_id)
                      .values(current_step=name, updated_at=utcnow()))

    def step_done(self, op_id: str) -> None:
        with self.db.session() as s:
            s.execute(update(Operation).where(Operation.id == op_id)
                      .values(steps_done=Operation.steps_done + 1, updated_at=utcnow()))
        self.bus.publish("operations.changed", {"id": op_id})

    def complete(self, op_id: str, verification: Verification, result: dict | None = None) -> Operation:
        """Encerra a operação. Sem verificação positiva do resultado real, ela NÃO é concluída."""
        with self.db.session() as s:
            op = self._get(s, op_id)
            if op.status != OpStatus.RUNNING:
                raise OperationError(f"A operação não está em execução (situação: {op.status}).", "bad_status")
            op.result = result
            op.verification = {"ok": verification.ok, "evidence": verification.evidence,
                               "details": verification.details, "at": iso(utcnow())}
            op.finished_at = op.updated_at = utcnow()
            op.current_step = None
            if verification.ok:
                op.status = OpStatus.COMPLETED
                op.status_note = None
            else:
                op.status = OpStatus.FAILED
                op.requires_treatment = True
                op.status_note = f"Resultado não confirmado na verificação: {verification.evidence}"
            self.audit.record(s, action=f"operation.{op.status}", entity="operation", entity_id=op.id,
                              data={"title": op.title, "verificacao": op.verification})
        self.bus.publish("operations.changed", {"id": op_id})
        return op

    def interrupt(self, op_id: str, note: str) -> Operation:
        with self.db.session() as s:
            op = self._get(s, op_id)
            if op.status != OpStatus.RUNNING:
                return op
            partial = op.steps_done > 0
            op.status = OpStatus.INTERRUPTED
            op.finished_at = op.updated_at = utcnow()
            op.requires_treatment = partial
            if partial:
                op.status_note = (f"Interrompida com segurança após {op.steps_done} de {op.steps_total} etapas "
                                  f"({note}). Execução parcial: confira o que já foi feito.")
            else:
                op.status_note = f"Interrompida antes de qualquer etapa ({note}). Nada foi executado."
            self.audit.record(s, action="operation.interrupted", entity="operation", entity_id=op.id,
                              data={"title": op.title, "etapas_concluidas": op.steps_done,
                                    "etapas_total": op.steps_total, "motivo": note, "parcial": partial})
        self.bus.publish("operations.changed", {"id": op_id})
        return op

    def fail(self, op_id: str, error: str) -> Operation:
        with self.db.session() as s:
            op = self._get(s, op_id)
            if op.status not in (OpStatus.RUNNING, OpStatus.PLANNED):
                return op
            op.status = OpStatus.FAILED
            op.finished_at = op.updated_at = utcnow()
            op.requires_treatment = True
            op.status_note = (f"Falhou na etapa “{op.current_step}” após {op.steps_done} de {op.steps_total} "
                              f"etapas: {error}" if op.current_step else f"Falhou: {error}")
            self.audit.record(s, action="operation.failed", entity="operation", entity_id=op.id,
                              data={"title": op.title, "erro": error, "etapas_concluidas": op.steps_done})
        self.bus.publish("operations.changed", {"id": op_id})
        return op

    # ---- decisões do usuário ----------------------------------------------
    def authorize(self, op_id: str, actor: Actor) -> Operation:
        self._require_operator(actor)
        with self.db.session() as s:
            op = self._get(s, op_id)
            if op.status != OpStatus.AWAITING_AUTHORIZATION:
                raise OperationError("A operação não está aguardando autorização.", "bad_status")
            op.status = OpStatus.PLANNED
            op.authorized_by_user_id = actor.user_id
            op.authorized_at = op.updated_at = utcnow()
            self.audit.record(s, action="operation.authorized", actor_kind="user", actor_id=actor.user_id,
                              actor_name=actor.name, entity="operation", entity_id=op.id, data={"title": op.title})
        self.bus.publish("operations.changed", {"id": op_id})
        return op

    def reject(self, op_id: str, actor: Actor, note: str | None = None) -> Operation:
        self._require_operator(actor)
        with self.db.session() as s:
            op = self._get(s, op_id)
            if op.status not in (OpStatus.AWAITING_AUTHORIZATION, OpStatus.PLANNED, OpStatus.SUSPENDED):
                raise OperationError("A operação não pode mais ser recusada.", "bad_status")
            op.status = OpStatus.CANCELLED
            op.finished_at = op.updated_at = utcnow()
            op.status_note = f"Recusada por {actor.name}." + (f" {note}" if note else "")
            self.audit.record(s, action="operation.rejected", actor_kind="user", actor_id=actor.user_id,
                              actor_name=actor.name, entity="operation", entity_id=op.id,
                              data={"title": op.title, "nota": note})
        self.bus.publish("operations.changed", {"id": op_id})
        return op

    def resolve_treatment(self, op_id: str, actor: Actor, note: str) -> Operation:
        self._require_operator(actor)
        if not note or not note.strip():
            raise OperationError("Descreva o tratamento dado.", "invalid")
        with self.db.session() as s:
            op = self._get(s, op_id)
            if not op.requires_treatment:
                raise OperationError("A operação não tem tratamento pendente.", "bad_status")
            op.requires_treatment = False
            op.treated_at = op.updated_at = utcnow()
            op.treated_by_user_id = actor.user_id
            op.treatment_note = note.strip()
            self.audit.record(s, action="operation.treated", actor_kind="user", actor_id=actor.user_id,
                              actor_name=actor.name, entity="operation", entity_id=op.id,
                              data={"title": op.title, "tratamento": note.strip()})
        self.bus.publish("operations.changed", {"id": op_id})
        return op

    # ---- reações a mudanças de modo (chamadas pelo Control Center, na transação dele) ----
    def on_mode_change(self, s: Session, to_mode: Mode, new_epoch: int) -> OperationsReport:
        report = OperationsReport()
        now = utcnow()
        auto = select(Operation).where(Operation.origin == OpOrigin.AUTONOMOUS)

        if to_mode == Mode.AUTONOMOUS:
            for op in s.scalars(auto.where(Operation.status == OpStatus.SUSPENDED)):
                op.status = OpStatus.PLANNED
                op.grant_epoch = new_epoch
                op.status_note = "Retomada com a reativação do modo autônomo."
                op.updated_at = now
                report.resumed.append(op_brief(op))
            return report

        # Saindo da autonomia. Operações que o usuário autorizou pessoalmente seguem o comando dele.
        unauthorized = auto.where(Operation.authorized_by_user_id.is_(None))
        for op in s.scalars(unauthorized.where(Operation.status == OpStatus.RUNNING)):
            op.stop_requested = True
            op.status_note = "Parada solicitada: modo autônomo " + ("pausado." if to_mode == Mode.PAUSED else "desativado.")
            op.updated_at = now
            report.stopping.append(op_brief(op))
        waiting = [OpStatus.PLANNED] if to_mode == Mode.PAUSED else [OpStatus.PLANNED, OpStatus.SUSPENDED]
        for op in s.scalars(unauthorized.where(Operation.status.in_(waiting))):
            if to_mode == Mode.PAUSED:
                op.status = OpStatus.SUSPENDED
                op.status_note = "Suspensa: operações autônomas pausadas."
                report.suspended.append(op_brief(op))
            else:
                op.status = OpStatus.CANCELLED
                op.finished_at = now
                op.status_note = "Cancelada antes de iniciar: modo autônomo desativado."
                report.cancelled.append(op_brief(op))
            op.updated_at = now
        for op in s.scalars(auto.where(Operation.status == OpStatus.AWAITING_AUTHORIZATION)):
            report.awaiting_decision.append(op_brief(op))
        for op in s.scalars(select(Operation).where(Operation.requires_treatment.is_(True))):
            report.needs_treatment.append(op_brief(op))
        return report

    def recover_after_restart(self, s: Session) -> OperationsReport:
        """No início do processo: nada que estava 'em execução' está de fato em execução."""
        report = OperationsReport()
        now = utcnow()
        for op in s.scalars(select(Operation).where(Operation.status == OpStatus.RUNNING)):
            op.status = OpStatus.INTERRUPTED
            op.finished_at = op.updated_at = now
            op.requires_treatment = True
            op.status_note = (f"Interrompida pelo encerramento do sistema após {op.steps_done} de "
                              f"{op.steps_total} etapas. Confira o estado real antes de repetir.")
            report.needs_treatment.append(op_brief(op))
            self.audit.record(s, action="operation.interrupted", entity="operation", entity_id=op.id,
                              data={"title": op.title, "motivo": "reinicialização",
                                    "etapas_concluidas": op.steps_done})
        for op in s.scalars(select(Operation).where(
                Operation.origin == OpOrigin.AUTONOMOUS, Operation.authorized_by_user_id.is_(None),
                Operation.status.in_([OpStatus.PLANNED, OpStatus.SUSPENDED]))):
            op.status = OpStatus.CANCELLED
            op.finished_at = op.updated_at = now
            op.status_note = "Cancelada: o sistema foi reiniciado e voltou ao modo manual."
            report.cancelled.append(op_brief(op))
        return report

    # ---- consulta ----------------------------------------------------------
    def get(self, op_id: str) -> Operation:
        with self.db.session() as s:
            return self._get(s, op_id)

    def list(self, *, panel: str | None = None, open_only: bool = False,
             needs_treatment: bool = False, limit: int = 100) -> list[Operation]:
        q = select(Operation).order_by(Operation.created_at.desc()).limit(limit)
        if panel:
            q = q.where(Operation.panel == panel)
        if open_only:
            q = q.where(Operation.status.in_(list(OP_OPEN)))
        if needs_treatment:
            q = q.where(Operation.requires_treatment.is_(True))
        with self.db.session() as s:
            return list(s.scalars(q))

    def counts(self) -> dict:
        with self.db.session() as s:
            by_status = dict(s.execute(select(Operation.status, func.count()).group_by(Operation.status)).all())
            treatment = s.scalar(select(func.count()).select_from(Operation)
                                 .where(Operation.requires_treatment.is_(True)))
        return {
            "planned": by_status.get(OpStatus.PLANNED, 0),
            "running": by_status.get(OpStatus.RUNNING, 0),
            "suspended": by_status.get(OpStatus.SUSPENDED, 0),
            "awaiting_authorization": by_status.get(OpStatus.AWAITING_AUTHORIZATION, 0),
            "needs_treatment": treatment or 0,
        }

    # ---- internos ----------------------------------------------------------
    @staticmethod
    def _needs_grant(op: Operation) -> bool:
        return op.origin == OpOrigin.AUTONOMOUS and op.authorized_by_user_id is None

    @staticmethod
    def _get(s: Session, op_id: str) -> Operation:
        op = s.get(Operation, op_id)
        if op is None:
            raise OperationError("Operação não encontrada.", "not_found")
        return op

    @staticmethod
    def _require_operator(actor: Actor) -> None:
        if actor.kind != "user" or actor.role == Role.VIEWER:
            raise OperationError("Usuário sem permissão para decidir sobre operações.", "forbidden")
