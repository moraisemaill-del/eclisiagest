"""Testes de interface: servidor real do Cláudio + Chromium real.

Requer um Chromium do Playwright (``playwright install chromium``). Para usar
outro executável, defina ``CLAUDIO_CHROMIUM``. Sem navegador, estes testes são pulados.
"""

from __future__ import annotations

import os
import socket
import threading
import time
from contextlib import contextmanager
from pathlib import Path

import httpx
import pytest
import uvicorn

from claudio.app import create_app
from tests.conftest import PASSWORD, make_settings

pytestmark = pytest.mark.e2e


def _free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


class LiveServer:
    def __init__(self, tmp_path):
        self.port = _free_port()
        self.url = f"http://127.0.0.1:{self.port}"
        self.app = create_app(make_settings(tmp_path, port=self.port, engine_enabled=True))
        self.svc = self.app.state.services
        self._server = uvicorn.Server(uvicorn.Config(self.app, host="127.0.0.1", port=self.port, log_level="error"))
        self._thread = threading.Thread(target=self._server.run, daemon=True)

    def start(self) -> None:
        self._thread.start()
        deadline = time.time() + 15
        while time.time() < deadline:
            try:
                if httpx.get(f"{self.url}/api/health", timeout=1).status_code == 200:
                    return
            except httpx.HTTPError:
                time.sleep(0.05)
        raise RuntimeError("o servidor de teste não subiu")

    def stop(self) -> None:
        self._server.should_exit = True
        self._thread.join(10)

    @contextmanager
    def api(self, username: str = "titular"):
        """Um segundo cliente autenticado, para agir 'por fora' da página aberta."""
        with httpx.Client(base_url=self.url) as client:
            r = client.post("/api/auth/login", json={"username": username, "password": PASSWORD})
            assert r.status_code == 200, r.text
            yield client


@pytest.fixture
def live(tmp_path):
    server = LiveServer(tmp_path)
    server.start()
    yield server
    server.stop()


@pytest.fixture(scope="session")
def browser():
    sync_api = pytest.importorskip("playwright.sync_api")
    executable = os.environ.get("CLAUDIO_CHROMIUM")
    if not executable and Path("/opt/pw-browsers/chromium").exists():
        executable = "/opt/pw-browsers/chromium"
    with sync_api.sync_playwright() as p:
        try:
            b = p.chromium.launch(executable_path=executable, args=["--no-sandbox"])
        except Exception as exc:  # noqa: BLE001
            pytest.skip(f"Chromium indisponível para os testes de interface: {exc}")
        yield b
        b.close()


@pytest.fixture
def page(browser, live):
    context = browser.new_context(viewport={"width": 1366, "height": 800}, locale="pt-BR")
    page = context.new_page()
    page.problems = []
    page.on("pageerror", lambda e: page.problems.append(f"erro de script: {e}"))
    page.on("console", lambda m: page.problems.append(f"console: {m.text}") if m.type == "error" else None)
    page.on("dialog", lambda d: (page.problems.append(f"diálogo inesperado: {d.message}"), d.dismiss()))
    yield page
    context.close()


@pytest.fixture
def signed_in(page, live):
    """Primeiro acesso feito pela própria tela: cria o titular e entra."""
    page.goto(live.url)
    page.fill("input[name=display_name]", "Titular da Controladoria")
    page.fill("input[name=username]", "titular")
    page.fill("input[name=password]", PASSWORD)
    page.click("button[type=submit]")
    page.wait_for_selector(".switch")
    return page
