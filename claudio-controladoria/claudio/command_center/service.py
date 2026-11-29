"""Central de Comando — porta de entrada dos comandos de texto e voz do usuário.

Os comandos de autonomia são resolvidos aqui, por regra, antes de qualquer
modelo de linguagem. O que não é comando de controle segue (a partir da Fase 5)
para o Claude.
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import timedelta

from sqlalchemy import select

from claudio.audit import AuditLog
from claudio.auth.service import Actor
from claudio.autonomy.commands import Intent, interpret
from claudio.autonomy.control_center import ControlCenter, TransitionResult
from claudio.config import Settings
from claudio.core.clock import as_utc, utcnow
from claudio.core.db import Database
from claudio.core.settings_store import VOICE_ACTIVATION, get_setting
from claudio.models.autonomy import AutonomyConfirmation
from claudio.models.enums import MODE_LABEL, ORIGIN_LABEL, Mode, Origin, Outcome

COMMAND_ORIGINS = frozenset({Origin.TEXT_COMMAND, Origin.VOICE_COMMAND})

MSG_NOT_CONNECTED = ("Os comandos de controle de autonomia estão ativos. Consultas e análises sobre os painéis "
                     "dependem do motor de inteligência, que ainda não está configurado: ")
MSG_AMBIGUOUS = ("Não alterei o modo de operação. Para ativar a autonomia, diga exatamente "
                 "“Cláudio, aja sozinho”. Para desativar, “Cláudio, não aja sozinho”.")
MSG_CONFIRM = "Confirma a ativação do modo autônomo? Responda “confirmo” para ativar."


@dataclass
class CommandResult:
    kind: str  # autonomy | confirmation_requested | confirmation_cancelled | clarification | status | rejected | unhandled
    message: str
    intent: str
    transition: TransitionResult | None = None

    def to_dict(self) -> dict:
        return {"kind": self.kind, "message": self.message, "intent": self.intent,
                "transition": self.transition.to_dict() if self.transition else None}


class CommandService:
    def __init__(self, db: Database, control: ControlCenter, audit: AuditLog, settings: Settings, brain=None):
        self.db = db
        self.control = control
        self.audit = audit
        self.settings = settings
        self.brain = brain  # só recebe o que NÃO é comando de controle

    def handle(self, text: str, actor: Actor, origin: Origin, stt_confidence: float | None = None) -> CommandResult:
        origin = Origin(origin)
        parsed = interpret(text)

        if origin not in COMMAND_ORIGINS:
            return self._from_content(parsed, actor, origin)

        self._log(actor, origin, parsed.intent, stt_confidence)

        pending = self._pending_confirmation(actor)
        if pending is not None:
            if parsed.intent == Intent.CONFIRM:
                self._close_confirmation(pending, consumed=True)
                return self._transition(self.control.activate(actor, Origin(pending.origin),
                                                              "Ativação confirmada pelo usuário."), parsed.intent)
            self._close_confirmation(pending, consumed=False)
            if parsed.intent in (Intent.DENY, Intent.NONE):
                return CommandResult("confirmation_cancelled", "Ativação cancelada. Continuo em modo "
                                     f"{MODE_LABEL[self.control.snapshot().mode].lower()}.", parsed.intent)

        if parsed.intent == Intent.DEACTIVATE:
            return self._transition(self.control.deactivate(actor, origin), parsed.intent)
        if parsed.intent == Intent.PAUSE:
            return self._transition(self.control.pause(actor, origin), parsed.intent)
        if parsed.intent == Intent.ACTIVATE:
            return self._activate(actor, origin, stt_confidence)
        if parsed.intent == Intent.AMBIGUOUS_ACTIVATION:
            return CommandResult("clarification", MSG_AMBIGUOUS, parsed.intent)
        if parsed.intent == Intent.STATUS:
            return CommandResult("status", self._status_text(), parsed.intent)
        return self._ask_brain(text, actor, parsed.intent)

    def _ask_brain(self, text: str, actor: Actor, intent: str) -> CommandResult:
        from claudio.brain.client import BrainError

        if self.brain is None or not self.brain.configured:
            why = self.brain.client.problem() if self.brain is not None else "motor ausente."
            return CommandResult("unhandled", MSG_NOT_CONNECTED + (why or ""), intent)
        try:
            reply = self.brain.reply(actor, text)
        except BrainError as exc:
            return CommandResult("brain_error", f"{exc.message} Nada foi alterado.", intent)
        return CommandResult("answer", reply.text, intent)

    # ------------------------------------------------------------------
    def _activate(self, actor: Actor, origin: Origin, stt_confidence: float | None) -> CommandResult:
        if origin == Origin.TEXT_COMMAND:
            return self._transition(self.control.activate(actor, origin), Intent.ACTIVATE)

        with self.db.session() as s:
            policy = (get_setting(s, VOICE_ACTIVATION) or {}).get("mode", "confirm")
        allowed, why = self.control.can_control(actor)
        if not allowed:
            return self._transition(self.control.activate(actor, origin), Intent.ACTIVATE)  # registra a recusa
        if policy == "disabled":
            result = self.control.record_rejected(
                Mode.AUTONOMOUS, actor, origin, "voice_activation_disabled",
                "A ativação do modo autônomo por voz está desabilitada nas configurações. "
                "Use o botão ou um comando de texto.")
            return self._transition(result, Intent.ACTIVATE)
        low_confidence = stt_confidence is not None and stt_confidence < self.settings.voice_min_confidence
        if policy == "allowed" and not low_confidence:
            return self._transition(self.control.activate(actor, origin), Intent.ACTIVATE)
        with self.db.session() as s:
            s.add(AutonomyConfirmation(
                user_id=actor.user_id, origin=origin.value,
                expires_at=utcnow() + timedelta(seconds=self.settings.activation_confirmation_seconds)))
        return CommandResult("confirmation_requested", MSG_CONFIRM, Intent.ACTIVATE)

    def _from_content(self, parsed, actor: Actor, origin: Origin) -> CommandResult:
        """Texto que não veio de um canal de comando. Nunca é executado; se parecer ordem, fica registrado."""
        if parsed.is_control:
            target = {Intent.DEACTIVATE: Mode.MANUAL, Intent.PAUSE: Mode.PAUSED}.get(parsed.intent, Mode.AUTONOMOUS)
            result = self.control.record_rejected(
                target, actor, origin, "untrusted_origin",
                f"Conteúdo recebido de {ORIGIN_LABEL.get(origin, origin.value)} continha uma instrução de "
                "controle de autonomia. Foi ignorada: conteúdo não é comando.")
            return CommandResult("rejected", result.message, parsed.intent, result)
        return CommandResult("rejected", "Conteúdo externo não é tratado como comando.", parsed.intent)

    def _transition(self, result: TransitionResult, intent: str) -> CommandResult:
        kind = "rejected" if result.outcome == Outcome.REJECTED else "autonomy"
        return CommandResult(kind, result.message, intent, result)

    def _status_text(self) -> str:
        snap = self.control.snapshot()
        who = f" por {snap.changed_by_name}" if (snap.changed_by_name and snap.changed_by_name != "sistema") else ""
        return f"Estou em modo {MODE_LABEL[snap.mode]}, definido{who} via {ORIGIN_LABEL.get(Origin(snap.origin), snap.origin)}."

    def _pending_confirmation(self, actor: Actor) -> AutonomyConfirmation | None:
        if actor.kind != "user":
            return None
        with self.db.session() as s:
            row = s.scalar(
                select(AutonomyConfirmation)
                .where(AutonomyConfirmation.user_id == actor.user_id,
                       AutonomyConfirmation.consumed_at.is_(None),
                       AutonomyConfirmation.cancelled_at.is_(None))
                .order_by(AutonomyConfirmation.created_at.desc()))
            if row is None:
                return None
            if as_utc(row.expires_at) <= utcnow():
                row.cancelled_at = utcnow()
                return None
            return row

    def _close_confirmation(self, pending: AutonomyConfirmation, consumed: bool) -> None:
        with self.db.session() as s:
            row = s.get(AutonomyConfirmation, pending.id)
            if consumed:
                row.consumed_at = utcnow()
            else:
                row.cancelled_at = utcnow()

    def _log(self, actor: Actor, origin: Origin, intent: str, confidence: float | None) -> None:
        # O texto do comando não é gravado aqui: pode conter dados de clientes. Fica a intenção reconhecida.
        with self.db.session() as s:
            self.audit.record(s, action="command.received", actor_kind=actor.kind, actor_id=actor.user_id,
                              actor_name=actor.name,
                              data={"origem": origin.value, "intencao": str(intent), "confianca_voz": confidence})
