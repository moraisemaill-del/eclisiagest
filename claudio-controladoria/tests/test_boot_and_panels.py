"""Inicialização, política de partida, backup e independência dos dois painéis."""

from __future__ import annotations

from datetime import date, timedelta

from claudio.core.migrate import backup_sqlite, pending_migrations
from claudio.models.administrative import AdministrativeIntimation
from claudio.models.enums import AdministrativeStatus, JudicialStatus, Mode, Origin
from claudio.models.judicial import JudicialIntimation
from claudio.models.user import User
from claudio.services import build_services


def restart(svc, settings):
    svc.shutdown()
    again = build_services(settings)
    again.boot()
    return again


def test_politica_de_inicializacao_aprovada_pelo_usuario(svc, owner, settings):
    svc.control.set_startup_policy(owner, True)
    again = restart(svc, settings)
    try:
        snap = again.control.snapshot()
        assert snap.mode == Mode.AUTONOMOUS and snap.origin == Origin.STARTUP_POLICY
        events = again.control.history(limit=2)
        assert events[0]["origin"] == "startup_policy" and "Titular da Controladoria" in events[0]["reason"]
        assert events[1]["origin"] == "system_boot"  # passou por MANUAL antes
        again.control.set_startup_policy(owner, False)  # revogada
    finally:
        again.shutdown()
    third = build_services(settings)
    third.boot()
    try:
        assert third.control.snapshot().mode == Mode.MANUAL
    finally:
        third.shutdown()


def test_politica_perde_validade_se_quem_aprovou_perde_a_permissao(svc, owner, settings):
    svc.control.set_startup_policy(owner, True)
    with svc.db.session() as s:
        s.get(User, owner.user_id).can_control_autonomy = False
    again = restart(svc, settings)
    try:
        assert again.control.snapshot().mode == Mode.MANUAL
    finally:
        again.shutdown()


def test_usuario_sem_permissao_nao_define_politica(svc, owner):
    import pytest

    from tests.conftest import add_user

    operator = add_user(svc, owner, "operadora")
    with pytest.raises(PermissionError):
        svc.control.set_startup_policy(operator, True)
    assert svc.control.startup_policy() is None


def test_api_de_configuracoes_de_autonomia(logged):
    assert logged.get("/api/autonomy/settings").json() == {"startup_policy": None, "voice_activation": "confirm"}
    r = logged.put("/api/autonomy/settings", json={"start_autonomous": True, "voice_activation": "disabled"})
    body = r.json()
    assert body["voice_activation"] == "disabled" and body["startup_policy"]["approved_by_name"]
    assert logged.put("/api/autonomy/settings", json={"voice_activation": "qualquer"}).status_code == 422


def test_banco_criado_por_migracao_e_backup_integro(svc, owner, settings):
    assert not pending_migrations(svc.db)
    assert svc.last_backup is None  # banco novo: não havia o que copiar
    path = backup_sqlite(settings, "teste")
    assert path is not None and path.exists() and path.stat().st_size > 0

    import sqlite3

    copy = sqlite3.connect(path)
    assert copy.execute("SELECT username FROM users").fetchone() == ("titular",)
    assert copy.execute("PRAGMA integrity_check").fetchone() == ("ok",)
    copy.close()


def test_backups_antigos_sao_removidos(svc, owner, tmp_path):
    from tests.conftest import make_settings

    limited = make_settings(tmp_path, backup_keep=3)
    for n in range(5):
        backup_sqlite(limited, f"n{n}")
    assert len(list(limited.backup_dir.glob("claudio-*.db"))) == 3


def test_modelos_e_migracoes_estao_em_sincronia(svc):
    """Se alguém alterar um modelo sem escrever a migração, este teste acusa."""
    from alembic.autogenerate import compare_metadata
    from alembic.runtime.migration import MigrationContext

    import claudio.models  # noqa: F401
    from claudio.core.db import Base

    with svc.db.engine.connect() as conn:
        context = MigrationContext.configure(conn, opts={
            "include_name": lambda name, type_, _p: not (type_ == "table" and str(name).startswith("knowledge_fts"))})
        diff = compare_metadata(context, Base.metadata)
    assert diff == []


def seed(svc):
    """Registros de teste. O produto não traz nenhuma intimação de exemplo."""
    today = date.today()
    with svc.db.session() as s:
        s.add(JudicialIntimation(id="j1", source="teste", dedupe_hash="j1", content="Teor de teste",
                                 process_number="0000001-11.2026.8.00.0001", court="Tribunal de Teste",
                                 status=JudicialStatus.NEW, deadline=today + timedelta(days=2)))
        s.add(JudicialIntimation(id="j2", source="teste", dedupe_hash="j2", content="Teor de teste",
                                 status=JudicialStatus.AWAITING_ACTION, deadline=today - timedelta(days=1)))
        s.add(JudicialIntimation(id="j3", source="teste", dedupe_hash="j3", content="Teor de teste",
                                 status=JudicialStatus.DONE, responsible="Fulana"))
        s.add(AdministrativeIntimation(id="a1", source="teste", dedupe_hash="a1", content="Teor de teste",
                                       agency="Órgão de Teste", subject="Exigência de teste",
                                       status=AdministrativeStatus.RECEIVED))


def test_paineis_tem_registros_e_indicadores_independentes(logged):
    seed(logged.app.state.services)

    j = logged.get("/api/judicial/summary").json()
    a = logged.get("/api/administrative/summary").json()
    assert (j["open"], j["new"], j["overdue"], j["due_soon"], j["without_process"], j["done"]) == (2, 1, 1, 1, 1, 1)
    assert (a["open"], a["received"], a["without_due_date"], a["unclassified"]) == (1, 1, 1, 1)

    j_ids = {i["id"] for i in logged.get("/api/judicial/intimations").json()["items"]}
    a_ids = {i["id"] for i in logged.get("/api/administrative/intimations").json()["items"]}
    assert j_ids == {"j1", "j2"} and a_ids == {"a1"}  # concluída fica fora da fila aberta
    assert {i["id"] for i in logged.get("/api/judicial/intimations", params={"only_open": False}).json()["items"]} \
        == {"j1", "j2", "j3"}

    # um painel não enxerga o registro do outro
    assert logged.get("/api/judicial/intimations/a1").status_code == 404
    assert logged.get("/api/administrative/intimations/j1").status_code == 404
    assert logged.get("/api/judicial/intimations/j1").json()["process_number"].startswith("0000001")
    assert logged.get("/api/administrative/intimations/a1").json()["agency"] == "Órgão de Teste"
    # a fila judicial vem ordenada por prazo: a vencida primeiro
    assert [i["id"] for i in logged.get("/api/judicial/intimations").json()["items"]] == ["j2", "j1"]

    status = logged.get("/api/status").json()
    assert status["panels"]["judicial"]["open"] == 2 and status["panels"]["administrative"]["open"] == 1


def test_intimacao_duplicada_e_barrada_pelo_banco(svc):
    import pytest
    from sqlalchemy.exc import IntegrityError

    seed(svc)
    with pytest.raises(IntegrityError):
        with svc.db.session() as s:
            s.add(JudicialIntimation(source="teste", dedupe_hash="j1", content="mesmo teor, de novo"))


def test_indicadores_nao_inventam_estado(logged):
    indicators = logged.get("/api/status").json()["indicators"]
    assert indicators["claude"]["state"] == "off"
    assert indicators["microphone"]["state"] == "off"
    assert indicators["integrations"]["state"] == "off"
    assert indicators["services"]["state"] == "ok"


def test_backup_automatico_antes_de_migrar_banco_existente(svc, owner, settings):
    """Simula uma atualização do Cláudio: banco com dados, numa revisão anterior à atual."""
    from sqlalchemy import text

    svc.shutdown()
    import sqlite3

    raw = sqlite3.connect(settings.sqlite_path)
    raw.execute("UPDATE alembic_version SET version_num = 'revisao-antiga'")
    raw.commit()
    raw.close()

    from claudio.core.db import Database
    from claudio.core.migrate import current_revision, prepare_database

    db = Database(settings.db_url)
    try:
        assert current_revision(db) == "revisao-antiga"
        try:
            prepare_database(settings, db)
        except Exception:
            pass  # a revisão fictícia não existe; o que importa é o backup ter sido feito ANTES
        backups = list(settings.backup_dir.glob("claudio-*-pre-migracao.db"))
        assert len(backups) == 1
        copy = sqlite3.connect(backups[0])
        assert copy.execute("SELECT username FROM users").fetchone() == ("titular",)
        copy.close()
    finally:
        db.dispose()
