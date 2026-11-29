"""Montagem dos serviços do Cláudio (um conjunto por processo)."""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path

from claudio.audit import AuditLog
from claudio.auth.service import AuthService
from claudio.autonomy.control_center import ControlCenter
from claudio.autonomy.gate import ExecutionGate
from claudio.autonomy.operations import OperationRegistry
from claudio.brain.client import BrainClient
from claudio.brain.conversation import Brain
from claudio.brain.tools import ToolBox
from claudio.command_center.service import CommandService
from claudio.config import Settings
from claudio.core.db import Database
from claudio.core.events import EventBus
from claudio.core.migrate import prepare_database
from claudio.engine.engine import AutonomyEngine
from claudio.knowledge.manager import KnowledgeManager


@dataclass
class Services:
    settings: Settings
    db: Database
    bus: EventBus
    audit: AuditLog
    auth: AuthService
    operations: OperationRegistry
    control: ControlCenter
    gate: ExecutionGate
    engine: AutonomyEngine
    commands: CommandService
    knowledge: KnowledgeManager
    brain_client: BrainClient
    brain: Brain
    last_backup: Path | None = None

    def boot(self) -> None:
        """Sequência de partida: banco pronto, estado em MANUAL, motor de pé (ocioso sem autorização)."""
        self.last_backup = prepare_database(self.settings, self.db)
        self.control.on_boot()
        if self.settings.engine_enabled:
            self.engine.start()

    def shutdown(self) -> None:
        self.engine.stop()
        self.db.dispose()


def build_services(settings: Settings) -> Services:
    db = Database(settings.db_url)
    bus = EventBus()
    audit = AuditLog()
    operations = OperationRegistry(db, audit, bus)
    control = ControlCenter(db, audit, bus, operations)
    engine = AutonomyEngine(db, control, operations, audit, bus, settings.engine_tick_seconds)
    knowledge = KnowledgeManager(db, audit, bus, control)
    brain_client = BrainClient(settings, db, audit, bus)
    brain = Brain(brain_client, ToolBox(db, control, operations, knowledge), control)
    return Services(
        settings=settings, db=db, bus=bus, audit=audit,
        auth=AuthService(db, audit, settings),
        operations=operations, control=control,
        gate=ExecutionGate(db, control),
        engine=engine,
        commands=CommandService(db, control, audit, settings, brain),
        knowledge=knowledge, brain_client=brain_client, brain=brain,
    )
