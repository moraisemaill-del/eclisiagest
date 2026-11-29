"""Inicializador desktop do Cláudio.

Sobe o serviço local e abre a interface numa janela própria (WebView2 no
Windows, via pywebview). Sem o pywebview instalado, abre no navegador padrão.

Uso: ``claudio`` ou ``python -m claudio.desktop.launcher``.
"""

from __future__ import annotations

import socket
import threading
import time
import urllib.request
import webbrowser

import uvicorn

from claudio.app import create_app
from claudio.config import Settings, get_settings


def port_in_use(host: str, port: int) -> bool:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.settimeout(0.5)
        return s.connect_ex((host, port)) == 0


def is_claudio(url: str) -> bool:
    try:
        with urllib.request.urlopen(f"{url}/api/health", timeout=2) as r:  # noqa: S310 - endereço local fixo
            return r.status == 200 and b'"version"' in r.read()
    except OSError:
        return False


def wait_ready(url: str, timeout: float = 30.0) -> bool:
    deadline = time.time() + timeout
    while time.time() < deadline:
        if is_claudio(url):
            return True
        time.sleep(0.1)
    return False


def start_server(settings: Settings) -> uvicorn.Server:
    server = uvicorn.Server(uvicorn.Config(create_app(settings), host="127.0.0.1", port=settings.port,
                                           log_level="warning"))
    threading.Thread(target=server.run, name="claudio-server", daemon=True).start()
    return server


def open_window(url: str) -> bool:
    """Abre a janela nativa. Devolve False se o pywebview não estiver disponível."""
    try:
        import webview  # type: ignore[import-not-found]
    except ImportError:
        return False
    webview.create_window("Cláudio — Controladoria Inteligente", url, width=1440, height=900, min_size=(1024, 680))
    webview.start()  # bloqueia até a janela ser fechada
    return True


def main() -> None:
    settings = get_settings()
    url = f"http://127.0.0.1:{settings.port}"
    server = None
    if port_in_use("127.0.0.1", settings.port):
        # Já existe um Cláudio rodando: só abre a janela. Dois serviços no mesmo banco não sobem.
        if not is_claudio(url):
            raise SystemExit(f"A porta {settings.port} está ocupada por outro programa. "
                             "Defina CLAUDIO_PORT com outra porta.")
    else:
        server = start_server(settings)
        if not wait_ready(url):
            raise SystemExit("O serviço local do Cláudio não respondeu. Veja a mensagem de erro acima.")

    if not open_window(url):
        webbrowser.open(url)
        print(f"Cláudio em execução: {url}\nFeche esta janela (Ctrl+C) para encerrar.")
        try:
            while server is None or not server.should_exit:
                time.sleep(0.5)
        except KeyboardInterrupt:
            pass
    if server is not None:
        server.should_exit = True
        time.sleep(0.5)


if __name__ == "__main__":
    main()
