"""AUTONOMY CONTROL CENTER.

Único lugar do sistema que muda o modo operacional. Todo o resto pergunta.
"""

from claudio.autonomy.control_center import ControlCenter, Grant, Snapshot, TransitionResult
from claudio.autonomy.operations import OperationRegistry, OperationsReport, Verification
from claudio.autonomy.errors import AutonomyRevoked, StopRequested

__all__ = [
    "AutonomyRevoked",
    "ControlCenter",
    "Grant",
    "OperationRegistry",
    "OperationsReport",
    "Snapshot",
    "StopRequested",
    "TransitionResult",
    "Verification",
]
