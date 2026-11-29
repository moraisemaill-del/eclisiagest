"""Leitura de documentos: transforma um arquivo em seções de texto.

Formatos: .txt, .md, .docx e .pdf com texto. PDF digitalizado (só imagem) é
recusado com mensagem clara: o Cláudio não inventa o que não conseguiu ler.
"""

from __future__ import annotations

import io
import re
import zipfile
from dataclasses import dataclass

MAX_BYTES = 25 * 1024 * 1024
MEDIA_TYPES = {
    ".txt": "text/plain",
    ".md": "text/markdown",
    ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    ".pdf": "application/pdf",
}


class ExtractionError(Exception):
    def __init__(self, message: str, code: str = "unreadable"):
        super().__init__(message)
        self.message = message
        self.code = code


@dataclass(frozen=True)
class Section:
    title: str | None  # None = documento sem divisões reconhecíveis
    text: str


def extension(filename: str) -> str:
    match = re.search(r"\.[A-Za-z0-9]+$", filename or "")
    return match.group(0).lower() if match else ""


def extract(filename: str, data: bytes) -> tuple[str, list[Section]]:
    """Devolve ``(tipo, seções)``. Levanta ``ExtractionError`` se não der para ler."""
    ext = extension(filename)
    if ext not in MEDIA_TYPES:
        raise ExtractionError(
            f"Formato “{ext or 'sem extensão'}” não suportado. Envie .txt, .md, .docx ou .pdf.", "unsupported")
    if not data:
        raise ExtractionError("O arquivo está vazio.", "empty")
    if len(data) > MAX_BYTES:
        raise ExtractionError("O arquivo passa de 25 MB.", "too_large")
    sections = {".txt": _plain, ".md": _markdown, ".docx": _docx, ".pdf": _pdf}[ext](data)
    sections = [Section(s.title, _tidy(s.text)) for s in sections]
    sections = [s for s in sections if s.text]
    if not sections:
        raise ExtractionError("Não há texto legível neste arquivo.", "no_text")
    return MEDIA_TYPES[ext], sections


def _tidy(text: str) -> str:
    text = text.replace("\r\n", "\n").replace("\r", "\n").replace("\x00", "")
    text = re.sub(r"[ \t]+\n", "\n", text)
    return re.sub(r"\n{3,}", "\n\n", text).strip()


def _decode(data: bytes) -> str:
    for encoding in ("utf-8-sig", "cp1252"):
        try:
            return data.decode(encoding)
        except UnicodeDecodeError:
            continue
    raise ExtractionError("Não foi possível identificar a codificação do texto.", "encoding")


def _plain(data: bytes) -> list[Section]:
    return [Section(None, _decode(data))]


def _markdown(data: bytes) -> list[Section]:
    """Cada título de nível 1 ou 2 abre uma seção. Texto antes do primeiro título fica sem título."""
    sections: list[Section] = []
    title: str | None = None
    lines: list[str] = []
    for line in _decode(data).splitlines():
        heading = re.match(r"^#{1,2}\s+(.+?)\s*#*\s*$", line)
        if heading:
            if "".join(lines).strip():
                sections.append(Section(title, "\n".join(lines)))
            title, lines = heading.group(1).strip(), []
        else:
            lines.append(line)
    if "".join(lines).strip():
        sections.append(Section(title, "\n".join(lines)))
    return sections


def _docx(data: bytes) -> list[Section]:
    try:
        import docx  # python-docx

        document = docx.Document(io.BytesIO(data))
    except (zipfile.BadZipFile, KeyError, ValueError) as exc:
        raise ExtractionError("O arquivo .docx está corrompido ou não é um documento do Word.", "corrupted") from exc
    except Exception as exc:  # noqa: BLE001 - python-docx levanta tipos variados para arquivo inválido
        raise ExtractionError(f"Não foi possível abrir o .docx: {type(exc).__name__}.", "corrupted") from exc
    sections: list[Section] = []
    title: str | None = None
    lines: list[str] = []
    for paragraph in document.paragraphs:
        style = (paragraph.style.name or "").lower() if paragraph.style is not None else ""
        text = paragraph.text.strip()
        if text and re.fullmatch(r"(heading|t[ií]tulo) [12]|title|t[ií]tulo", style):
            if "".join(lines).strip():
                sections.append(Section(title, "\n".join(lines)))
            title, lines = text, []
        else:
            lines.append(paragraph.text)
    for table in document.tables:
        for row in table.rows:
            lines.append(" | ".join(cell.text.strip() for cell in row.cells))
    if "".join(lines).strip():
        sections.append(Section(title, "\n".join(lines)))
    return sections


def _pdf(data: bytes) -> list[Section]:
    try:
        from pypdf import PdfReader
        from pypdf.errors import PyPdfError

        reader = PdfReader(io.BytesIO(data))
        if reader.is_encrypted:
            raise ExtractionError("O PDF está protegido por senha.", "encrypted")
        pages = [page.extract_text() or "" for page in reader.pages]
    except ExtractionError:
        raise
    except (PyPdfError, ValueError, KeyError, OSError, RecursionError) as exc:
        raise ExtractionError("O arquivo PDF está corrompido ou ilegível.", "corrupted") from exc
    text = "\n\n".join(pages)
    if len(text.strip()) < 20:
        raise ExtractionError(
            "Este PDF não tem texto: parece digitalizado (imagem). O Cláudio ainda não faz leitura óptica (OCR). "
            "Envie a versão com texto ou o arquivo original.", "scanned")
    return [Section(None, text)]
