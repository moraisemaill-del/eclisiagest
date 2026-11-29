"""Serviço local do Cláudio. Uso: ``claudio-server`` ou ``python -m claudio.server``."""

from __future__ import annotations

import uvicorn

from claudio.app import create_app
from claudio.config import get_settings


def main() -> None:
    settings = get_settings()
    if settings.host not in ("127.0.0.1", "localhost"):
        raise SystemExit("Por segurança, o Cláudio só escuta em 127.0.0.1. Ajuste CLAUDIO_HOST.")
    uvicorn.run(create_app(settings), host=settings.host, port=settings.port, log_level="info")


if __name__ == "__main__":
    main()
