"""Infraestrutura de testes. Cada teste usa um banco SQLite próprio, criado pelas migrações reais."""

from __future__ import annotations

import warnings
from dataclasses import dataclass, field

import pytest

from claudio.auth.service import Actor
from claudio.config import Settings
from claudio.models.enums import Panel, Role
from claudio.services import Services, build_services

warnings.filterwarnings("ignore", message="Using `httpx` with `starlette.testclient`")

PASSWORD = "senha-de-teste-123"


def make_settings(tmp_path, **overrides) -> Settings:
    base = dict(data_dir=tmp_path, engine_enabled=False, engine_tick_seconds=0.05, _env_file=None)
    base.update(overrides)
    return Settings(**base)


@pytest.fixture
def settings(tmp_path) -> Settings:
    return make_settings(tmp_path)


@pytest.fixture
def svc(settings) -> Services:
    services = build_services(settings)
    services.boot()
    yield services
    services.shutdown()


@pytest.fixture
def owner(svc) -> Actor:
    svc.auth.setup_owner("titular", "Titular da Controladoria", PASSWORD)
    _token, actor = svc.auth.login("titular", PASSWORD)
    return actor


def add_user(svc: Services, owner: Actor, username: str, role: Role = Role.OPERATOR,
             can_control: bool = False) -> Actor:
    svc.auth.create_user(owner, username, username.title(), PASSWORD, role, can_control)
    _token, actor = svc.auth.login(username, PASSWORD)
    return actor


@dataclass
class RoutineDouble:
    """Rotina de teste. Em produção, as rotinas são registradas pelos painéis (Fases 7, 8 e 12)."""

    key: str
    panel: str = Panel.JUDICIAL.value
    title: str = "rotina de teste"
    interval_seconds: float = 0.0
    calls: int = 0
    fail_with: Exception | None = None
    on_tick: object = None
    seen_epochs: list[int] = field(default_factory=list)

    def tick(self, ctx) -> None:
        self.calls += 1
        self.seen_epochs.append(ctx.grant.epoch)
        if self.fail_with is not None:
            raise self.fail_with
        if self.on_tick is not None:
            self.on_tick(ctx)


@pytest.fixture
def client(tmp_path):
    from fastapi.testclient import TestClient

    from claudio.app import create_app

    app = create_app(make_settings(tmp_path), extra_hosts=("testserver",))
    with TestClient(app) as c:
        yield c


@pytest.fixture
def logged(client):
    """Cliente HTTP já autenticado como titular."""
    r = client.post("/api/auth/setup", json={"username": "titular", "display_name": "Titular da Controladoria",
                                             "password": PASSWORD})
    assert r.status_code == 200, r.text
    return client
