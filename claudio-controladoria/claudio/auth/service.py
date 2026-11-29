"""Identidade: quem está comandando o Cláudio.

Senhas com scrypt (biblioteca padrão). O token de sessão nunca é gravado:
só o seu SHA-256.
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import secrets
from dataclasses import dataclass
from datetime import timedelta

from sqlalchemy import func, select

from claudio.audit import AuditLog
from claudio.config import Settings
from claudio.core.clock import as_utc, utcnow
from claudio.core.db import Database
from claudio.models.enums import Role
from claudio.models.user import AuthSession, User

_SCRYPT = {"n": 2**14, "r": 8, "p": 1, "dklen": 32}
MIN_PASSWORD = 8


class AuthError(Exception):
    def __init__(self, message: str, code: str = "auth"):
        super().__init__(message)
        self.message = message
        self.code = code


@dataclass(frozen=True)
class Actor:
    """Quem pede uma ação. Só o serviço de autenticação cria atores do tipo ``user``."""

    kind: str  # user | system | anonymous
    user_id: str | None = None
    name: str | None = None
    role: str | None = None
    can_control_autonomy: bool = False
    session_id: str | None = None

    @staticmethod
    def system() -> "Actor":
        return Actor(kind="system", name="sistema")

    @staticmethod
    def anonymous() -> "Actor":
        return Actor(kind="anonymous")


def hash_password(password: str) -> str:
    salt = secrets.token_bytes(16)
    dk = hashlib.scrypt(password.encode("utf-8"), salt=salt, **_SCRYPT)
    return "scrypt$" + base64.b64encode(salt).decode() + "$" + base64.b64encode(dk).decode()


def verify_password(password: str, stored: str) -> bool:
    try:
        scheme, salt_b64, dk_b64 = stored.split("$")
        if scheme != "scrypt":
            return False
        salt = base64.b64decode(salt_b64)
        expected = base64.b64decode(dk_b64)
    except ValueError:
        return False
    dk = hashlib.scrypt(password.encode("utf-8"), salt=salt, **_SCRYPT)
    return hmac.compare_digest(dk, expected)


def _token_hash(token: str) -> str:
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


class AuthService:
    def __init__(self, db: Database, audit: AuditLog, settings: Settings):
        self.db = db
        self.audit = audit
        self.settings = settings

    # ---- primeira execução -------------------------------------------------
    def needs_setup(self) -> bool:
        with self.db.session() as s:
            return s.scalar(select(func.count()).select_from(User)) == 0

    def setup_owner(self, username: str, display_name: str, password: str) -> User:
        username = username.strip().lower()
        if not username or not display_name.strip():
            raise AuthError("Informe usuário e nome.", "invalid")
        if len(password) < MIN_PASSWORD:
            raise AuthError(f"A senha precisa de pelo menos {MIN_PASSWORD} caracteres.", "weak_password")
        with self.db.session() as s:
            if s.scalar(select(func.count()).select_from(User)) != 0:
                raise AuthError("O Cláudio já foi configurado.", "already_setup")
            user = User(
                username=username, display_name=display_name.strip(),
                password_hash=hash_password(password), role=Role.OWNER, can_control_autonomy=True,
            )
            s.add(user)
            s.flush()
            self.audit.record(s, action="auth.owner_created", actor_kind="user", actor_id=user.id,
                              actor_name=user.display_name, entity="user", entity_id=user.id)
            return user

    def create_user(self, actor: Actor, username: str, display_name: str, password: str,
                    role: str = Role.OPERATOR, can_control_autonomy: bool = False) -> User:
        if actor.role != Role.OWNER:
            raise AuthError("Somente o titular pode criar usuários.", "forbidden")
        if len(password) < MIN_PASSWORD:
            raise AuthError(f"A senha precisa de pelo menos {MIN_PASSWORD} caracteres.", "weak_password")
        with self.db.session() as s:
            if s.scalar(select(User).where(User.username == username.strip().lower())):
                raise AuthError("Já existe um usuário com esse nome.", "duplicate")
            user = User(username=username.strip().lower(), display_name=display_name.strip(),
                        password_hash=hash_password(password), role=Role(role),
                        can_control_autonomy=can_control_autonomy)
            s.add(user)
            s.flush()
            self.audit.record(s, action="auth.user_created", actor_kind="user", actor_id=actor.user_id,
                              actor_name=actor.name, entity="user", entity_id=user.id,
                              data={"role": user.role, "can_control_autonomy": can_control_autonomy})
            return user

    # ---- sessão ------------------------------------------------------------
    def login(self, username: str, password: str) -> tuple[str, Actor]:
        now = utcnow()
        with self.db.session() as s:
            user = s.scalar(select(User).where(User.username == username.strip().lower()))
            if user is None:
                self.audit.record(s, action="auth.login_failed", actor_kind="anonymous",
                                  data={"username": username.strip().lower()[:64], "motivo": "usuário inexistente"})
                s.commit()
                raise AuthError("Usuário ou senha incorretos.", "invalid_credentials")
            locked = as_utc(user.locked_until)
            if locked and locked > now:
                raise AuthError("Acesso bloqueado temporariamente por tentativas incorretas.", "locked")
            if not user.is_active or not verify_password(password, user.password_hash):
                user.failed_logins += 1
                if user.failed_logins >= self.settings.login_max_failures:
                    user.locked_until = now + timedelta(minutes=self.settings.login_lock_minutes)
                    user.failed_logins = 0
                self.audit.record(s, action="auth.login_failed", actor_kind="anonymous", entity="user",
                                  entity_id=user.id, data={"bloqueado": user.locked_until is not None})
                s.commit()
                raise AuthError("Usuário ou senha incorretos.", "invalid_credentials")
            user.failed_logins = 0
            user.locked_until = None
            token = secrets.token_urlsafe(32)
            sess = AuthSession(user_id=user.id, token_hash=_token_hash(token),
                               expires_at=now + timedelta(hours=self.settings.session_hours))
            s.add(sess)
            s.flush()
            self.audit.record(s, action="auth.login", actor_kind="user", actor_id=user.id,
                              actor_name=user.display_name, entity="session", entity_id=sess.id)
            return token, self._actor(user, sess.id)

    def logout(self, token: str) -> None:
        with self.db.session() as s:
            sess = s.scalar(select(AuthSession).where(AuthSession.token_hash == _token_hash(token)))
            if sess and sess.revoked_at is None:
                sess.revoked_at = utcnow()
                self.audit.record(s, action="auth.logout", actor_kind="user", actor_id=sess.user_id,
                                  entity="session", entity_id=sess.id)

    def resolve(self, token: str | None) -> Actor | None:
        """Devolve o ator de um token válido; ``None`` se ausente, expirado ou revogado."""
        if not token:
            return None
        now = utcnow()
        with self.db.session() as s:
            sess = s.scalar(select(AuthSession).where(AuthSession.token_hash == _token_hash(token)))
            if sess is None or sess.revoked_at is not None or as_utc(sess.expires_at) <= now:
                return None
            user = s.get(User, sess.user_id)
            if user is None or not user.is_active:
                return None
            return self._actor(user, sess.id)

    @staticmethod
    def _actor(user: User, session_id: str) -> Actor:
        return Actor(kind="user", user_id=user.id, name=user.display_name, role=user.role,
                     can_control_autonomy=bool(user.can_control_autonomy), session_id=session_id)
