"""Interpretação determinística dos comandos de autonomia.

Estes comandos NÃO passam pelo Claude: são reconhecidos aqui, por regra, para
que o controle de autonomia não dependa de um modelo de linguagem.

Assimetria proposital:

* DESATIVAR e PAUSAR são reconhecidos de forma ampla. Na dúvida, o Cláudio para.
* ATIVAR exige a frase inteira ser o comando. Qualquer coisa a mais ou a menos
  vira "ambíguo" e nada muda.
"""

from __future__ import annotations

import re
import unicodedata
from dataclasses import dataclass
from enum import StrEnum


class Intent(StrEnum):
    ACTIVATE = "activate"
    DEACTIVATE = "deactivate"
    PAUSE = "pause"
    AMBIGUOUS_ACTIVATION = "ambiguous_activation"
    STATUS = "status"
    CONFIRM = "confirm"
    DENY = "deny"
    NONE = "none"


@dataclass(frozen=True)
class Interpretation:
    intent: Intent
    normalized: str

    @property
    def is_control(self) -> bool:
        return self.intent in (Intent.ACTIVATE, Intent.DEACTIVATE, Intent.PAUSE, Intent.AMBIGUOUS_ACTIVATION)


def normalize(text: str) -> str:
    text = unicodedata.normalize("NFKD", text.lower())
    text = "".join(c for c in text if not unicodedata.combining(c))
    text = re.sub(r"[^a-z0-9 ]+", " ", text)
    return re.sub(r"\s+", " ", text).strip()


# Palavras que não mudam o sentido do comando (vocativo e cortesia).
_FILLER = re.compile(r"\b(claudio|por favor|por gentileza|agora|ja|entao|ok|certo|ei|oi|ola|obrigado|obrigada)\b")

_ACT = r"(?:aja|haja|age|agir|agindo|atue|atuar|trabalhe|trabalhar|opere|operar)"
_ALONE = r"(?:sozinho|sozinha|por conta propria|de forma autonoma|autonomamente|com autonomia)"

_DEACTIVATE = [
    re.compile(rf"\bnao\b.{{0,30}}\b{_ACT}\b.{{0,15}}\b{_ALONE}\b"),
    re.compile(rf"\b{_ACT}\b.{{0,15}}\b{_ALONE} nao\b"),
    re.compile(rf"\b(?:pare|para|parar|deixe|deixa|chega)\b.{{0,10}}\b{_ACT}\b.{{0,15}}\b{_ALONE}\b"),
    re.compile(r"\b(?:desativ\w+|deslig\w+|encerr\w+|cancel\w+|saia|sair)\b.{0,25}\b(?:autonomia|autonomo)\b"),
    re.compile(r"\b(?:volt\w+|ativ\w+|entr\w+|fique|ficar|passe|passar|mude|mudar)\b.{0,20}\bmodo manual\b"),
    re.compile(r"^modo manual$"),
    re.compile(r"\bnao\b.{0,20}\b(?:faca|execute|inicie)\b.{0,15}\b(?:nada|tarefas?|atividades?)\b.{0,15}"
               r"\b(?:sozinho|por conta propria)\b"),
]
_PAUSE = [
    re.compile(r"\b(?:paus\w+|suspend\w+|interromp\w+)\b.{0,40}"
               r"\b(?:autonom\w+|tudo|todas as operacoes|as operacoes|as atividades)\b"),
]
_ACTIVATE_EXACT = [
    re.compile(rf"(?:pode |voce pode |quero que voce )?(?:aja|haja|agir|atue|atuar|trabalhe|trabalhar) {_ALONE}"),
    re.compile(r"(?:ative|ativar|ligue|ligar|inicie|iniciar|habilite|habilitar) (?:o |a )?(?:modo autonomo|autonomia)"),
    re.compile(r"(?:retome|retomar|reative|reativar|continue|continuar) (?:o |a |as )?"
               r"(?:modo autonomo|autonomia|operacoes autonomas)"),
    re.compile(r"modo autonomo"),
]
_ACTIVATE_HINT = [
    re.compile(rf"\b{_ACT}\b.{{0,15}}\b{_ALONE}\b"),
    re.compile(r"\b(?:ativ\w+|lig\w+|retom\w+|reativ\w+|habilit\w+)\b.{0,25}\bautonom\w+"),
]
_STATUS = [
    re.compile(r"\b(?:qual|em que)\b.{0,20}\b(?:modo|estado)\b"),
    re.compile(r"\besta\b.{0,12}\b(?:agindo sozinho|em modo|no modo|autonomo|pausado)\b"),
    re.compile(r"^(?:status|estado|modo)( atual)?$"),
]
_CONFIRM = re.compile(r"(?:sim )?(?:confirmo|confirmado|confirma|pode confirmar|sim|sim pode|pode|isso|isso mesmo)")
_DENY = re.compile(r"(?:nao|cancela|cancelar|cancele|negativo|deixa|deixa pra la|esquece)\b.*")


def interpret(text: str) -> Interpretation:
    raw = text or ""
    norm = normalize(raw)
    core = re.sub(r"\s+", " ", _FILLER.sub(" ", norm)).strip()
    is_question = "?" in raw

    if any(p.search(core) for p in _DEACTIVATE):
        return Interpretation(Intent.DEACTIVATE, norm)
    if any(p.search(core) for p in _PAUSE):
        return Interpretation(Intent.PAUSE, norm)
    if any(p.search(core) for p in _STATUS):
        return Interpretation(Intent.STATUS, norm)
    if any(p.fullmatch(core) for p in _ACTIVATE_EXACT):
        # Uma pergunta ("aja sozinho?") não é uma ordem.
        return Interpretation(Intent.AMBIGUOUS_ACTIVATION if is_question else Intent.ACTIVATE, norm)
    if any(p.search(core) for p in _ACTIVATE_HINT):
        return Interpretation(Intent.AMBIGUOUS_ACTIVATION, norm)
    if _CONFIRM.fullmatch(core):
        return Interpretation(Intent.CONFIRM, norm)
    if _DENY.fullmatch(core):
        return Interpretation(Intent.DENY, norm)
    return Interpretation(Intent.NONE, norm)
