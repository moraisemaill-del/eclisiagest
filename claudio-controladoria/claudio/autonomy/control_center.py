"""AUTONOMY CONTROL CENTER — o único componente que muda o modo operacional.

Regras que este arquivo garante, independentemente de interface, voz ou Claude:

* O estado vive no banco. Interface e prompt apenas o exibem.
* Só um usuário autenticado, ativo e com permissão de controle muda o estado,
  e só por um canal de comando (botão, texto, voz, API autenticada).
* Conteúdo (documento, e-mail, intimação, página, resposta do modelo) nunca é comando.
* O sistema, sozinho, só pode REDUZIR a autonomia. A única exceção é a política
  de inicialização aprovada explicitamente pelo usuário, aplicada no boot.
* Cada mudança aplicada e cada tentativa recusada ficam no histórico e na auditoria.
* Sair do modo autônomo cancela ou suspende, na mesma transação, tudo o que foi
  planejado e ainda não começou.
"""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass, field
from datetime import datetime

from sqlalchemy import select, update
from sqlalchemy.orm import Session

from claudio.audit import AuditLog
from claudio.auth.service import Actor
from claudio.autonomy.errors import AutonomyRevoked
from claudio.autonomy.operations import OperationRegistry, OperationsReport
from claudio.core.clock import as_utc, iso, new_id, utcnow
from claudio.core.db import Database
from claudio.core.events import EventBus
from claudio.core.settings_store import STARTUP_POLICY, get_setting, set_setting
from claudio.models.autonomy import AutonomyEvent, AutonomyState
from claudio.models.enums import (
    MODE_LABEL,
    ORIGIN_LABEL,
    SYSTEM_ORIGINS,
    USER_COMMAND_ORIGINS,
    Mode,
    Origin,
    Outcome,
    Panel,
)
from claudio.models.user import AuthSession, User

MSG_ACTIVATED = ("Modo autônomo ativado. Estou acompanhando os painéis judiciais e administrativos, "
                 "seguindo os procedimentos aprovados e respeitando as permissões configuradas.")
MSG_DEACTIVATED = ("Modo autônomo desativado. Não iniciarei novas atividades por conta própria. "
                   "Continuarei disponível para receber seus comandos.")
MSG_PAUSED = ("Operações autônomas pausadas. Não iniciarei novas atividades até você retomar o modo "
              "autônomo. Os registros foram preservados e continuo disponível para comandos manuais.")

_PANEL_NAME = {Panel.JUDICIAL: "judicial", Panel.ADMINISTRATIVE: "administrativo"}


@dataclass(frozen=True)
class Snapshot:
    mode: Mode
    epoch: int
    changed_at: datetime
    changed_by_user_id: str | None
    changed_by_name: str | None
    origin: str
    reason: str | None
    boot_id: str | None

    def to_dict(self) -> dict:
        return {
            "mode": self.mode.value,
            "label": MODE_LABEL[self.mode],
            "epoch": self.epoch,
            "changed_at": iso(self.changed_at),
            "changed_by": self.changed_by_name,
            "origin": self.origin,
            "origin_label": ORIGIN_LABEL.get(Origin(self.origin), self.origin),
            "reason": self.reason,
        }


@dataclass(frozen=True)
class Grant:
    """Autorização de autonomia em vigor. Vale só enquanto o epoch for o mesmo."""

    epoch: int


@dataclass
class TransitionResult:
    outcome: Outcome
    requested: Mode
    snapshot: Snapshot
    message: str
    rejection_code: str | None = None
    report: OperationsReport = field(default_factory=OperationsReport)

    @property
    def applied(self) -> bool:
        return self.outcome == Outcome.APPLIED

    def to_dict(self) -> dict:
        return {
            "outcome": self.outcome.value,
            "requested": self.requested.value,
            "message": self.message,
            "rejection_code": self.rejection_code,
            "state": self.snapshot.to_dict(),
            "operations": self.report.to_dict(),
        }


class ControlCenter:
    def __init__(self, db: Database, audit: AuditLog, bus: EventBus, operations: OperationRegistry):
        self.db = db
        self.audit = audit
        self.bus = bus
        self.operations = operations
        self.boot_id: str | None = None
        # Informado pelo motor: quais painéis têm rotina de acompanhamento registrada.
        self.monitored_panels: Callable[[], set[str]] = lambda: set()

    # ------------------------------------------------------------------ leitura
    def snapshot(self) -> Snapshot:
        with self.db.session() as s:
            return self._snap(self._state(s))

    def current_grant(self) -> Grant | None:
        snap = self.snapshot()
        return Grant(snap.epoch) if snap.mode == Mode.AUTONOMOUS else None

    def is_grant_valid(self, grant: Grant | None) -> bool:
        if grant is None:
            return False
        snap = self.snapshot()
        return snap.mode == Mode.AUTONOMOUS and snap.epoch == grant.epoch

    def assert_grant(self, grant: Grant | None) -> None:
        if not self.is_grant_valid(grant):
            raise AutonomyRevoked("A autorização de autonomia não está mais em vigor.")

    def history(self, limit: int = 100, outcome: str | None = None) -> list[dict]:
        q = select(AutonomyEvent).order_by(AutonomyEvent.id.desc()).limit(limit)
        if outcome:
            q = q.where(AutonomyEvent.outcome == outcome)
        with self.db.session() as s:
            return [self._event_dict(e) for e in s.scalars(q)]

    # ------------------------------------------------------------------ comandos
    def activate(self, actor: Actor, origin: Origin, reason: str | None = None) -> TransitionResult:
        return self.request(Mode.AUTONOMOUS, actor, origin, reason)

    def deactivate(self, actor: Actor, origin: Origin, reason: str | None = None) -> TransitionResult:
        return self.request(Mode.MANUAL, actor, origin, reason)

    def pause(self, actor: Actor, origin: Origin, reason: str | None = None) -> TransitionResult:
        return self.request(Mode.PAUSED, actor, origin, reason)

    def safety_pause(self, reason: str) -> TransitionResult:
        """O próprio sistema suspende a autonomia (nunca o contrário)."""
        return self.request(Mode.PAUSED, Actor.system(), Origin.SYSTEM_SAFETY, reason)

    def request(self, target: Mode, actor: Actor, origin: Origin, reason: str | None = None,
                *, _boot: bool = False, _detail: dict | None = None) -> TransitionResult:
        target = Mode(target)
        origin = Origin(origin)
        for _attempt in range(6):
            result = self._try(target, actor, origin, reason, _boot, _detail)
            if result is not None:
                self.bus.publish("autonomy.event", result.to_dict())
                if result.applied:
                    self.bus.publish("autonomy.changed", result.snapshot.to_dict())
                    self.bus.publish("operations.changed", {})
                return result
        raise RuntimeError("Não foi possível gravar a mudança de estado (concorrência persistente).")

    def record_rejected(self, target: Mode, actor: Actor, origin: Origin, code: str, message: str,
                        reason: str | None = None) -> TransitionResult:
        """Registra uma tentativa barrada antes de chegar à transição (ex.: comando embutido em documento)."""
        with self.db.session() as s:
            state = self._state(s)
            self._event(s, state, target, state.mode, Outcome.REJECTED, actor, origin, reason,
                        {"code": code, "message": message})
            snap = self._snap(state)
        result = TransitionResult(Outcome.REJECTED, target, snap, message, rejection_code=code)
        self.bus.publish("autonomy.event", result.to_dict())
        return result

    # ------------------------------------------------------------------ inicialização
    def on_boot(self) -> Snapshot:
        """Todo início de processo cai em MANUAL, salvo política de inicialização aprovada."""
        self.boot_id = new_id()
        self.operations.boot_id = self.boot_id
        with self.db.session() as s:
            state = self._state(s)
            previous = Mode(state.mode)
            recovery = self.operations.recover_after_restart(s)
            if previous != Mode.MANUAL:
                state.mode = Mode.MANUAL
                state.epoch += 1
                state.changed_at = utcnow()
                state.changed_by_user_id = None
                state.changed_by_name = "sistema"
                state.origin = Origin.SYSTEM_BOOT
                state.reason = "Reinicialização: o Cláudio sempre inicia em modo manual."
            state.boot_id = self.boot_id
            self._event(
                s, state, Mode.MANUAL, previous,
                Outcome.APPLIED if previous != Mode.MANUAL else Outcome.NOOP,
                Actor.system(), Origin.SYSTEM_BOOT,
                "Inicialização do sistema em modo manual.",
                {"modo_anterior": previous.value, "operacoes": recovery.to_dict()},
            )
        self.bus.publish("autonomy.changed", self.snapshot().to_dict())
        self._apply_startup_policy()
        return self.snapshot()

    def _apply_startup_policy(self) -> None:
        with self.db.session() as s:
            policy = get_setting(s, STARTUP_POLICY)
            if not policy or policy.get("mode") != Mode.AUTONOMOUS.value:
                return
            approver = s.get(User, policy.get("approved_by_user_id") or "")
            valid = approver is not None and approver.is_active and approver.can_control_autonomy
            approver_name = approver.display_name if approver else None
        if not valid:
            with self.db.session() as s:
                self.audit.record(s, action="autonomy.startup_policy_ignored",
                                  data={"motivo": "quem aprovou a política não tem mais permissão de controle"})
            return
        self.request(
            Mode.AUTONOMOUS, Actor.system(), Origin.STARTUP_POLICY,
            f"Política de inicialização aprovada por {approver_name}.",
            _boot=True, _detail={"politica": policy},
        )

    def set_startup_policy(self, actor: Actor, autonomous_on_startup: bool) -> dict | None:
        """Aprovação (ou revogação) explícita, pelo usuário, de iniciar já em modo autônomo."""
        with self.db.session() as s:
            denial = self._check_user(s, actor)
            if denial:
                raise PermissionError(denial[1])
            value = None
            if autonomous_on_startup:
                value = {"mode": Mode.AUTONOMOUS.value, "approved_by_user_id": actor.user_id,
                         "approved_by_name": actor.name, "approved_at": iso(utcnow())}
            set_setting(s, STARTUP_POLICY, value, actor.user_id)
            self.audit.record(s, action="autonomy.startup_policy_set", actor_kind="user",
                              actor_id=actor.user_id, actor_name=actor.name,
                              data={"iniciar_em_modo_autonomo": autonomous_on_startup})
            return value

    def startup_policy(self) -> dict | None:
        with self.db.session() as s:
            return get_setting(s, STARTUP_POLICY)

    def can_control(self, actor: Actor) -> tuple[bool, str | None]:
        with self.db.session() as s:
            denial = self._check_user(s, actor)
        return (denial is None, denial[1] if denial else None)

    # ------------------------------------------------------------------ internos
    def _try(self, target: Mode, actor: Actor, origin: Origin, reason: str | None,
             boot: bool, detail: dict | None) -> TransitionResult | None:
        s = self.db.new_session()
        try:
            state = self._state(s)
            current = Mode(state.mode)
            seen_epoch = state.epoch

            denial = self._authorize(s, target, actor, origin, boot)
            if denial is not None:
                code, message = denial
                self._event(s, state, target, current, Outcome.REJECTED, actor, origin, reason,
                            {"code": code, "message": message})
                s.commit()
                return TransitionResult(Outcome.REJECTED, target, self._snap(state), message, rejection_code=code)

            if current == target:
                self._event(s, state, target, current, Outcome.NOOP, actor, origin, reason, None)
                s.commit()
                return TransitionResult(Outcome.NOOP, target, self._snap(state), self._noop_message(target))

            now = utcnow()
            changed = s.execute(
                update(AutonomyState)
                .where(AutonomyState.id == 1, AutonomyState.epoch == seen_epoch)
                .values(mode=target.value, epoch=seen_epoch + 1, changed_at=now,
                        changed_by_user_id=actor.user_id, changed_by_name=actor.name or "sistema",
                        origin=origin.value, reason=reason, boot_id=self.boot_id)
            )
            if changed.rowcount != 1:  # alguém mudou o estado no meio: reavaliar do zero
                s.rollback()
                return None
            s.expire(state)
            state = self._state(s)
            report = self.operations.on_mode_change(s, target, state.epoch)
            self._event(s, state, target, current, Outcome.APPLIED, actor, origin, reason,
                        {**(detail or {}), "operacoes": report.to_dict()})
            s.commit()
            return TransitionResult(Outcome.APPLIED, target, self._snap(state),
                                    self._applied_message(target, report), report=report)
        except BaseException:
            s.rollback()
            raise
        finally:
            s.close()

    def _authorize(self, s: Session, target: Mode, actor: Actor, origin: Origin,
                   boot: bool) -> tuple[str, str] | None:
        if origin in USER_COMMAND_ORIGINS:
            return self._check_user(s, actor)
        if origin in SYSTEM_ORIGINS:
            if actor.kind != "system":
                return ("invalid_actor", "Origem de sistema usada por quem não é o sistema.")
            if target == Mode.AUTONOMOUS and not (boot and origin == Origin.STARTUP_POLICY):
                return ("system_cannot_escalate",
                        "O sistema não ativa o modo autônomo por conta própria.")
            return None
        return ("untrusted_origin",
                f"Conteúdo recebido de {ORIGIN_LABEL.get(origin, origin.value)} não é um comando. "
                "Somente o usuário autorizado altera o modo de operação.")

    @staticmethod
    def _check_user(s: Session, actor: Actor) -> tuple[str, str] | None:
        """Confere no banco, no momento do pedido, se quem pede ainda pode pedir."""
        if actor.kind != "user" or not actor.user_id:
            return ("unauthenticated", "É preciso estar identificado para alterar o modo de operação.")
        user = s.get(User, actor.user_id)
        if user is None or not user.is_active:
            return ("unauthenticated", "Usuário inexistente ou inativo.")
        if actor.session_id is not None:
            sess = s.get(AuthSession, actor.session_id)
            if (sess is None or sess.user_id != user.id or sess.revoked_at is not None
                    or as_utc(sess.expires_at) <= utcnow()):
                return ("unauthenticated", "Sessão encerrada ou expirada.")
        if not user.can_control_autonomy:
            return ("forbidden", f"{user.display_name} não tem permissão para alterar o modo de operação.")
        return None

    def _applied_message(self, target: Mode, report: OperationsReport) -> str:
        extra = report.summary_pt()
        if target == Mode.MANUAL:
            return MSG_DEACTIVATED + (f" {extra[0].upper()}{extra[1:]}" if extra else "")
        if target == Mode.PAUSED:
            return MSG_PAUSED + (f" {extra[0].upper()}{extra[1:]}" if extra else "")
        panels = self.monitored_panels()
        covered = {Panel.JUDICIAL.value, Panel.ADMINISTRATIVE.value} & panels
        if len(covered) == 2:
            message = MSG_ACTIVATED
        elif covered:
            has = _PANEL_NAME[Panel(next(iter(covered)))]
            missing = "administrativo" if has == "judicial" else "judicial"
            message = (f"Modo autônomo ativado. Estou acompanhando o painel {has}, seguindo os procedimentos "
                       f"aprovados e respeitando as permissões configuradas. O painel {missing} ainda não tem "
                       "rotina de acompanhamento configurada.")
        else:
            message = ("Modo autônomo ativado. Ainda não há rotinas de acompanhamento configuradas para os "
                       "painéis judicial e administrativo: nenhuma atividade autônoma será iniciada até que "
                       "as fontes de intimações estejam conectadas.")
        return message + (f" {extra[0].upper()}{extra[1:]}" if extra else "")

    @staticmethod
    def _noop_message(target: Mode) -> str:
        return {
            Mode.AUTONOMOUS: "O modo autônomo já está ativado.",
            Mode.MANUAL: "Já estou em modo manual. Não inicio atividades por conta própria.",
            Mode.PAUSED: "As operações autônomas já estão pausadas.",
        }[target]

    @staticmethod
    def _state(s: Session) -> AutonomyState:
        state = s.get(AutonomyState, 1)
        if state is None:
            state = AutonomyState(id=1, mode=Mode.MANUAL, epoch=0, origin=Origin.SYSTEM_BOOT,
                                  changed_by_name="sistema", reason="Estado inicial.")
            s.add(state)
            s.flush()
        return state

    @staticmethod
    def _snap(state: AutonomyState) -> Snapshot:
        return Snapshot(Mode(state.mode), state.epoch, as_utc(state.changed_at), state.changed_by_user_id,
                        state.changed_by_name, state.origin, state.reason, state.boot_id)

    def _event(self, s: Session, state: AutonomyState, requested: Mode, from_mode: Mode | str,
               outcome: Outcome, actor: Actor, origin: Origin, reason: str | None,
               detail: dict | None) -> None:
        to_mode = state.mode if outcome == Outcome.APPLIED else from_mode
        s.add(AutonomyEvent(
            requested_mode=Mode(requested).value, from_mode=Mode(from_mode).value, to_mode=Mode(to_mode).value,
            outcome=outcome.value, epoch=state.epoch, actor_kind=actor.kind, user_id=actor.user_id,
            user_name=actor.name, session_id=actor.session_id, origin=origin.value, reason=reason,
            detail=detail, boot_id=self.boot_id,
        ))
        self.audit.record(
            s, action=f"autonomy.{outcome.value}", actor_kind=actor.kind, actor_id=actor.user_id,
            actor_name=actor.name, entity="autonomy_state", entity_id="1",
            data={"pedido": Mode(requested).value, "de": Mode(from_mode).value, "para": Mode(to_mode).value,
                  "origem": origin.value, "epoch": state.epoch, "motivo": reason, "detalhe": detail},
        )

    @staticmethod
    def _event_dict(e: AutonomyEvent) -> dict:
        return {
            "id": e.id,
            "at": iso(e.at),
            "requested": e.requested_mode,
            "requested_label": MODE_LABEL[Mode(e.requested_mode)],
            "from": e.from_mode,
            "to": e.to_mode,
            "to_label": MODE_LABEL[Mode(e.to_mode)],
            "outcome": e.outcome,
            "epoch": e.epoch,
            "actor_kind": e.actor_kind,
            "user": e.user_name,
            "origin": e.origin,
            "origin_label": ORIGIN_LABEL.get(Origin(e.origin), e.origin),
            "reason": e.reason,
            "detail": e.detail,
        }
