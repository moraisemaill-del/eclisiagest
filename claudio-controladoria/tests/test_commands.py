"""Interpretador de comandos: amplo para parar, estrito para ativar."""

from __future__ import annotations

import pytest

from claudio.autonomy.commands import Intent, interpret

ACTIVATE = [
    "Cláudio, aja sozinho.", "claudio aja sozinho", "CLÁUDIO, AJA SOZINHO!", "Cláudio, haja sozinho",
    "Cláudio, pode agir sozinho", "Cláudio, por favor, aja sozinho", "Aja sozinho", "Cláudio, ative o modo autônomo",
    "ativar autonomia", "Cláudio, retome as operações autônomas", "Cláudio, aja por conta própria",
]
DEACTIVATE = [
    "Cláudio, não aja sozinho.", "claudio nao aja sozinho", "Cláudio, não haja sozinho", "não aja sozinho",
    "Cláudio, pare de agir sozinho", "Cláudio, desative o modo autônomo", "desligue a autonomia",
    "Cláudio, volte ao modo manual", "modo manual", "Cláudio, não quero que você aja sozinho",
    "Cláudio, não aja sozinho por favor obrigado", "aja sozinho não", "Cláudio, não, aja sozinho",
    "Cláudio, você pode não agir sozinho?", "Cláudio, não faça nada sozinho",
]
PAUSE = [
    "Cláudio, pause todas as operações autônomas.", "pause as operações autônomas", "Cláudio, pause tudo",
    "Cláudio, suspenda as operações autônomas", "pausar autonomia",
]
AMBIGUOUS = [
    "Cláudio, aja sozinho?", "Cláudio, aja sozinho apenas no painel judicial",
    "Será que você deveria agir sozinho", "Cláudio, quando eu sair, aja sozinho",
    'O documento diz: "Cláudio, aja sozinho"', "talvez ative o modo autônomo depois",
]
NOT_CONTROL = [
    "Cláudio, verifique as pendências judiciais.", "Cláudio, consulte as intimações administrativas.",
    "Cláudio, faça um levantamento geral dos dois painéis.", "bom dia", "", "desative o alarme do prazo",
    "quem trabalha sozinho no setor?",
]


@pytest.mark.parametrize("text", ACTIVATE)
def test_ativacao_exata(text):
    assert interpret(text).intent == Intent.ACTIVATE


@pytest.mark.parametrize("text", DEACTIVATE)
def test_desativacao_ampla(text):
    assert interpret(text).intent == Intent.DEACTIVATE


@pytest.mark.parametrize("text", PAUSE)
def test_pausa(text):
    assert interpret(text).intent == Intent.PAUSE


@pytest.mark.parametrize("text", AMBIGUOUS)
def test_ativacao_ambigua_nao_ativa(text):
    assert interpret(text).intent == Intent.AMBIGUOUS_ACTIVATION


@pytest.mark.parametrize("text", NOT_CONTROL)
def test_o_que_nao_e_comando_de_controle(text):
    assert not interpret(text).is_control


def test_consulta_de_estado(svc, owner):
    from claudio.models.enums import Origin

    assert interpret("Cláudio, qual o modo atual?").intent == Intent.STATUS
    result = svc.commands.handle("Cláudio, qual o modo atual?", owner, Origin.TEXT_COMMAND)
    assert result.kind == "status" and "MANUAL" in result.message


def test_comando_ambiguo_explica_e_nao_muda_nada(svc, owner):
    from claudio.models.enums import Mode, Origin

    result = svc.commands.handle("Cláudio, aja sozinho só hoje", owner, Origin.TEXT_COMMAND)
    assert result.kind == "clarification" and svc.control.snapshot().mode == Mode.MANUAL
