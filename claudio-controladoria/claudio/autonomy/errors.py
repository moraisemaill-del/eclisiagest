from __future__ import annotations


class AutonomyRevoked(Exception):
    """A autorização de autonomia usada não vale mais (modo mudou ou epoch é outro)."""


class StopRequested(Exception):
    """A operação deve parar no próximo ponto seguro."""


class OperationError(Exception):
    def __init__(self, message: str, code: str = "operation"):
        super().__init__(message)
        self.message = message
        self.code = code
