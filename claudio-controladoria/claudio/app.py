"""Aplicação FastAPI do Cláudio: API local + interface."""

from __future__ import annotations

from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import FastAPI
from fastapi.staticfiles import StaticFiles

from claudio import __version__
from claudio.api import routes_auth, routes_autonomy, routes_system
from claudio.api.security import LocalOnlyMiddleware
from claudio.config import Settings, get_settings
from claudio.knowledge import routes as knowledge_routes
from claudio.panels.administrative import routes as administrative_routes
from claudio.panels.judicial import routes as judicial_routes
from claudio.services import Services, build_services

UI_DIR = Path(__file__).resolve().parent / "ui"


def create_app(settings: Settings | None = None, services: Services | None = None,
               extra_hosts: tuple[str, ...] = ()) -> FastAPI:
    settings = settings or get_settings()
    svc = services or build_services(settings)

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        svc.boot()
        try:
            yield
        finally:
            svc.shutdown()

    app = FastAPI(title="CLÁUDIO — Controladoria Inteligente", version=__version__, lifespan=lifespan,
                  docs_url="/api/docs", redoc_url=None, openapi_url="/api/openapi.json")
    app.state.services = svc
    app.add_middleware(LocalOnlyMiddleware, port=settings.port, extra_hosts=extra_hosts)

    for module in (routes_auth, routes_autonomy, routes_system, judicial_routes, administrative_routes,
                   knowledge_routes):
        app.include_router(module.router)

    if UI_DIR.exists():
        app.mount("/", StaticFiles(directory=UI_DIR, html=True), name="ui")
    return app
