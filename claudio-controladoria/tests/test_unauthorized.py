"""Tentativas de mudar o modo por quem não pode (item 14: 'pessoas não autorizadas')."""

from __future__ import annotations

from datetime import timedelta

from claudio.auth.service import Actor
from claudio.core.clock import utcnow
from claudio.models.enums import Mode, Origin, Outcome, Role
from claudio.models.user import AuthSession, User
from tests.conftest import PASSWORD, add_user


def test_anonimo_nao_altera_o_modo(svc, owner):
    for target in (Mode.AUTONOMOUS, Mode.PAUSED):
        result = svc.control.request(target, Actor.anonymous(), Origin.UI_BUTTON)
        assert result.outcome == Outcome.REJECTED and result.rejection_code == "unauthenticated"
    assert svc.control.snapshot().mode == Mode.MANUAL


def test_usuario_sem_permissao_de_controle_e_recusado_e_registrado(svc, owner):
    operator = add_user(svc, owner, "operadora")
    viewer = add_user(svc, owner, "consulta", role=Role.VIEWER)
    for actor in (operator, viewer):
        by_button = svc.control.activate(actor, Origin.UI_BUTTON)
        by_text = svc.commands.handle("Cláudio, aja sozinho", actor, Origin.TEXT_COMMAND)
        by_voice = svc.commands.handle("Cláudio, aja sozinho", actor, Origin.VOICE_COMMAND, 0.99)
        assert by_button.rejection_code == "forbidden"
        assert by_text.kind == "rejected" and by_voice.kind == "rejected"
    assert svc.control.snapshot().mode == Mode.MANUAL

    rejected = svc.control.history(outcome="rejected")
    assert len(rejected) == 6
    assert {e["user"] for e in rejected} == {"Operadora", "Consulta"}  # quem tentou fica identificado


def test_usuario_sem_permissao_tambem_nao_desativa(svc, owner):
    operator = add_user(svc, owner, "operadora")
    svc.control.activate(owner, Origin.UI_BUTTON)
    result = svc.commands.handle("Cláudio, não aja sozinho", operator, Origin.TEXT_COMMAND)
    assert result.kind == "rejected"
    assert svc.control.snapshot().mode == Mode.AUTONOMOUS  # só o usuário autorizado altera o estado


def test_permissao_concedida_pelo_titular_vale(svc, owner):
    trusted = add_user(svc, owner, "coordenadora", can_control=True)
    assert svc.control.activate(trusted, Origin.UI_BUTTON).applied
    assert svc.control.snapshot().changed_by_name == "Coordenadora"


def test_identidade_forjada_em_memoria_nao_passa(svc, owner):
    """Montar um 'ator' com a permissão marcada não basta: a permissão é conferida no banco."""
    operator = add_user(svc, owner, "operadora")
    forged_flag = Actor(kind="user", user_id=operator.user_id, name="Operadora", role=Role.OWNER,
                        can_control_autonomy=True, session_id=operator.session_id)
    ghost = Actor(kind="user", user_id="0" * 32, name="Ninguém", role=Role.OWNER, can_control_autonomy=True)
    stolen_session = Actor(kind="user", user_id=owner.user_id, name=owner.name, role=Role.OWNER,
                           can_control_autonomy=True, session_id=operator.session_id)
    assert svc.control.activate(forged_flag, Origin.UI_BUTTON).rejection_code == "forbidden"
    assert svc.control.activate(ghost, Origin.UI_BUTTON).rejection_code == "unauthenticated"
    assert svc.control.activate(stolen_session, Origin.UI_BUTTON).rejection_code == "unauthenticated"
    assert svc.control.snapshot().mode == Mode.MANUAL


def test_sessao_encerrada_expirada_ou_usuario_desativado(svc, owner):
    token, second = svc.auth.login("titular", PASSWORD)
    svc.auth.logout(token)
    assert svc.auth.resolve(token) is None
    assert svc.control.activate(second, Origin.UI_BUTTON).rejection_code == "unauthenticated"

    token, third = svc.auth.login("titular", PASSWORD)
    with svc.db.session() as s:
        s.get(AuthSession, third.session_id).expires_at = utcnow() - timedelta(minutes=1)
    assert svc.auth.resolve(token) is None
    assert svc.control.activate(third, Origin.UI_BUTTON).rejection_code == "unauthenticated"

    with svc.db.session() as s:
        s.get(User, owner.user_id).is_active = False
    assert svc.control.activate(owner, Origin.UI_BUTTON).rejection_code == "unauthenticated"
    assert svc.control.snapshot().mode == Mode.MANUAL


def test_senha_errada_bloqueia_apos_tentativas(svc, owner):
    import pytest

    from claudio.auth.service import AuthError

    for _ in range(svc.settings.login_max_failures):
        with pytest.raises(AuthError) as err:
            svc.auth.login("titular", "senha-errada")
        assert err.value.code == "invalid_credentials"
    with pytest.raises(AuthError) as err:  # agora nem a senha certa entra
        svc.auth.login("titular", PASSWORD)
    assert err.value.code == "locked"


def test_ativacao_por_voz_desabilitada_nas_configuracoes(svc, owner):
    from claudio.core.settings_store import VOICE_ACTIVATION, set_setting

    with svc.db.session() as s:
        set_setting(s, VOICE_ACTIVATION, {"mode": "disabled"}, owner.user_id)
    result = svc.commands.handle("Cláudio, aja sozinho", owner, Origin.VOICE_COMMAND, 0.99)
    assert result.kind == "rejected" and result.transition.rejection_code == "voice_activation_disabled"
    assert svc.control.snapshot().mode == Mode.MANUAL
    # desativar por voz continua funcionando sempre
    svc.control.activate(owner, Origin.UI_BUTTON)
    assert svc.commands.handle("Cláudio, não aja sozinho", owner, Origin.VOICE_COMMAND, 0.5).transition.applied


def test_confirmacao_de_ativacao_expira(svc, owner):
    from claudio.models.autonomy import AutonomyConfirmation

    svc.commands.handle("Cláudio, aja sozinho", owner, Origin.VOICE_COMMAND, 0.95)
    with svc.db.session() as s:
        for row in s.query(AutonomyConfirmation):
            row.expires_at = utcnow() - timedelta(seconds=1)
    late = svc.commands.handle("confirmo", owner, Origin.VOICE_COMMAND, 0.95)
    assert late.transition is None and svc.control.snapshot().mode == Mode.MANUAL


def test_confirmacao_de_outra_pessoa_nao_vale(svc, owner):
    other = add_user(svc, owner, "coordenadora", can_control=True)
    svc.commands.handle("Cláudio, aja sozinho", owner, Origin.VOICE_COMMAND, 0.95)
    assert svc.commands.handle("confirmo", other, Origin.VOICE_COMMAND, 0.95).transition is None
    assert svc.control.snapshot().mode == Mode.MANUAL
