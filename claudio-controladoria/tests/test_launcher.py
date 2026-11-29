"""Inicializador: sobe o serviço, reconhece um Cláudio já em execução e recusa porta alheia.

A janela nativa (pywebview/WebView2) só pode ser validada no Windows do usuário.
"""

from __future__ import annotations

import socket

from claudio.desktop import launcher
from tests.conftest import make_settings


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def test_sobe_o_servico_e_o_reconhece(tmp_path):
    settings = make_settings(tmp_path, port=free_port())
    url = f"http://127.0.0.1:{settings.port}"
    assert not launcher.port_in_use("127.0.0.1", settings.port)
    server = launcher.start_server(settings)
    try:
        assert launcher.wait_ready(url, timeout=15)
        assert launcher.port_in_use("127.0.0.1", settings.port) and launcher.is_claudio(url)
    finally:
        server.should_exit = True


def test_porta_ocupada_por_outro_programa_nao_e_confundida(tmp_path):
    with socket.socket() as other:
        other.bind(("127.0.0.1", 0))
        other.listen(1)
        port = other.getsockname()[1]
        assert launcher.port_in_use("127.0.0.1", port)
        assert not launcher.is_claudio(f"http://127.0.0.1:{port}")


def test_sem_pywebview_cai_para_o_navegador(monkeypatch):
    import builtins

    real_import = builtins.__import__

    def fake_import(name, *args, **kwargs):
        if name == "webview":
            raise ImportError("pywebview ausente")
        return real_import(name, *args, **kwargs)

    monkeypatch.setattr(builtins, "__import__", fake_import)
    assert launcher.open_window("http://127.0.0.1:1") is False
