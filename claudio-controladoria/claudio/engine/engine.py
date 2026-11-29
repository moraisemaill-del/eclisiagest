"""Motor operacional autônomo.

Um laço simples: a cada batida, pergunta ao Control Center se há autorização
em vigor. Sem autorização, não faz nada. Com autorização, roda as rotinas
vencidas, conferindo a autorização de novo antes de cada uma.

O motor nunca muda o modo de operação. Falha de rotina (rede, API, token)
é registrada e a rotina recua; o estado de autonomia permanece o que o
usuário definiu.
"""

from __future__ import annotations

import threading
import time
from dataclasses import dataclass, field
from typing import Protocol

from claudio.audit import AuditLog
from claudio.autonomy.control_center import ControlCenter, Grant
from claudio.autonomy.errors import AutonomyRevoked
from claudio.autonomy.operations import OperationRegistry
from claudio.core.clock import iso, utcnow
from claudio.core.db import Database
from claudio.core.events import EventBus
from claudio.engine.runner import OperationRunner

MIN_BACKOFF_SECONDS = 5.0
MAX_BACKOFF_SECONDS = 300.0


@dataclass
class RoutineContext:
    grant: Grant
    control: ControlCenter
    operations: OperationRegistry
    runner: OperationRunner

    def still_authorized(self) -> bool:
        return self.control.is_grant_valid(self.grant)


class Routine(Protocol):
    key: str
    panel: str
    title: str
    interval_seconds: float

    def tick(self, ctx: RoutineContext) -> None: ...


@dataclass
class _Slot:
    routine: Routine
    next_due: float = 0.0
    runs: int = 0
    consecutive_failures: int = 0
    last_run_at: str | None = None
    last_ok_at: str | None = None
    last_error: str | None = None


@dataclass
class TickReport:
    authorized: bool
    ran: list[str] = field(default_factory=list)
    failed: list[str] = field(default_factory=list)
    skipped_revoked: list[str] = field(default_factory=list)


class AutonomyEngine:
    def __init__(self, db: Database, control: ControlCenter, operations: OperationRegistry,
                 audit: AuditLog, bus: EventBus, tick_seconds: float = 5.0):
        self.db = db
        self.control = control
        self.operations = operations
        self.audit = audit
        self.bus = bus
        self.tick_seconds = tick_seconds
        self.runner = OperationRunner(operations)
        self._slots: dict[str, _Slot] = {}
        self._lock = threading.Lock()
        self._wake = threading.Event()
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None
        self._last_epoch_seen: int | None = None
        control.monitored_panels = self.monitored_panels
        bus.subscribe(self._on_event)

    # ---- rotinas -----------------------------------------------------------
    def register(self, routine: Routine) -> None:
        with self._lock:
            if routine.key in self._slots:
                raise ValueError(f"Rotina já registrada: {routine.key}")
            self._slots[routine.key] = _Slot(routine)

    def monitored_panels(self) -> set[str]:
        with self._lock:
            return {slot.routine.panel for slot in self._slots.values()}

    # ---- ciclo -------------------------------------------------------------
    def run_once(self, now: float | None = None) -> TickReport:
        now = time.monotonic() if now is None else now
        grant = self.control.current_grant()
        if grant is None:
            self._last_epoch_seen = None
            return TickReport(authorized=False)
        if self._last_epoch_seen != grant.epoch:
            # Nova autorização: todas as rotinas ficam vencidas imediatamente.
            self._last_epoch_seen = grant.epoch
            with self._lock:
                for slot in self._slots.values():
                    slot.next_due = 0.0
        report = TickReport(authorized=True)
        with self._lock:
            due = [slot for slot in self._slots.values() if slot.next_due <= now]
        for slot in due:
            if self._stop.is_set() or not self.control.is_grant_valid(grant):
                report.skipped_revoked.append(slot.routine.key)
                continue
            self._run_routine(slot, grant, now, report)
        return report

    def _run_routine(self, slot: _Slot, grant: Grant, now: float, report: TickReport) -> None:
        routine = slot.routine
        slot.runs += 1
        slot.last_run_at = iso(utcnow())
        ctx = RoutineContext(grant, self.control, self.operations, self.runner)
        try:
            routine.tick(ctx)
        except AutonomyRevoked:
            report.skipped_revoked.append(routine.key)
            slot.next_due = now
            return
        except Exception as exc:  # noqa: BLE001 - a rotina falhou; o motor e o estado seguem intactos
            slot.consecutive_failures += 1
            slot.last_error = f"{type(exc).__name__}: {exc}"
            # Recuo exponencial: 5 s, 10 s, 20 s... até 5 min. Fonte fora do ar não é martelada.
            base = max(routine.interval_seconds, MIN_BACKOFF_SECONDS)
            slot.next_due = now + min(base * (2 ** (slot.consecutive_failures - 1)), MAX_BACKOFF_SECONDS)
            report.failed.append(routine.key)
            if slot.consecutive_failures == 1:  # registra a virada para "falhando", não cada repetição
                self._audit("engine.routine_failing", routine, {"erro": slot.last_error})
                self.bus.publish("engine.changed", {})
            return
        if slot.consecutive_failures:
            self._audit("engine.routine_recovered", routine, {"falhas_seguidas": slot.consecutive_failures})
            self.bus.publish("engine.changed", {})
        slot.consecutive_failures = 0
        slot.last_error = None
        slot.last_ok_at = iso(utcnow())
        slot.next_due = now + routine.interval_seconds
        report.ran.append(routine.key)

    def _audit(self, action: str, routine: Routine, data: dict) -> None:
        try:
            with self.db.session() as s:
                self.audit.record(s, action=action, entity="routine", entity_id=routine.key,
                                  data={"rotina": routine.title, "painel": routine.panel, **data})
        except Exception:  # noqa: BLE001 - auditoria indisponível não derruba o motor
            pass

    # ---- serviço de segundo plano -----------------------------------------
    def start(self) -> None:
        if self._thread and self._thread.is_alive():
            return
        self._stop.clear()
        self._thread = threading.Thread(target=self._loop, name="claudio-autonomy-engine", daemon=True)
        self._thread.start()

    def stop(self, timeout: float = 5.0) -> None:
        self._stop.set()
        self._wake.set()
        if self._thread:
            self._thread.join(timeout)

    def _loop(self) -> None:
        while not self._stop.is_set():
            try:
                self.run_once()
            except Exception:  # noqa: BLE001 - banco indisponível etc.: tenta de novo na próxima batida
                pass
            self._wake.wait(self.tick_seconds)
            self._wake.clear()

    def _on_event(self, topic: str, _payload: dict) -> None:
        if topic == "autonomy.changed":
            self._wake.set()  # reage na hora à ativação ou desativação

    def status(self) -> dict:
        grant = self.control.current_grant()
        with self._lock:
            routines = [{
                "key": slot.routine.key, "title": slot.routine.title, "panel": slot.routine.panel,
                "interval_seconds": slot.routine.interval_seconds, "runs": slot.runs,
                "last_run_at": slot.last_run_at, "last_ok_at": slot.last_ok_at,
                "last_error": slot.last_error, "failing": slot.consecutive_failures > 0,
            } for slot in self._slots.values()]
        return {
            "service_running": bool(self._thread and self._thread.is_alive()),
            "authorized": grant is not None,
            "working": grant is not None and bool(routines),
            "routines": routines,
        }
