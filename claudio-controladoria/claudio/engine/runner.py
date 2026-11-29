"""Executor de operações por etapas, com pontos seguros de parada.

Cada etapa é atômica: ou termina, ou não começa. A autorização é conferida
ANTES de cada etapa. Se a autonomia for retirada no meio de uma etapa, ela
termina (interrompê-la deixaria o trabalho inconsistente) e a operação para
em seguida, registrando exatamente até onde chegou.
"""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass

from claudio.autonomy.control_center import Grant
from claudio.autonomy.errors import AutonomyRevoked, OperationError, StopRequested
from claudio.autonomy.operations import OperationRegistry, Verification
from claudio.models.operation import Operation


@dataclass(frozen=True)
class Step:
    name: str
    run: Callable[[], None]


class OperationRunner:
    def __init__(self, registry: OperationRegistry):
        self.registry = registry

    def run(self, op_id: str, steps: list[Step], verify: Callable[[], Verification],
            grant: Grant | None = None) -> Operation:
        try:
            self.registry.begin(op_id, grant)
        except (AutonomyRevoked, OperationError):
            # Autorização retirada, operação já cancelada/suspensa ou tomada por outro executor: não inicia.
            return self.registry.get(op_id)

        for step in steps:
            try:
                self.registry.checkpoint(op_id, grant)
            except StopRequested as stop:
                return self.registry.interrupt(op_id, str(stop))
            self.registry.step_started(op_id, step.name)
            try:
                step.run()
            except Exception as exc:  # noqa: BLE001 - a falha é registrada, não propagada ao motor
                return self.registry.fail(op_id, f"{type(exc).__name__}: {exc}")
            self.registry.step_done(op_id)

        # Todas as etapas feitas: verificar é leitura, então acontece mesmo se a autonomia saiu agora.
        try:
            verification = verify()
        except Exception as exc:  # noqa: BLE001
            verification = Verification(False, f"a verificação falhou: {type(exc).__name__}: {exc}")
        return self.registry.complete(op_id, verification)
