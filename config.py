"""Configurarea aplicației. Totul se poate suprascrie prin variabile de mediu."""
import hashlib
import os
import secrets
import tempfile
from datetime import timedelta
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent
DATA_DIR = BASE_DIR / "data"
INSTANCE_DIR = Path(os.environ.get("IMPOSTOR_INSTANCE_DIR", BASE_DIR / "instance"))


def _live_dir():
    """Un folder temporar al acestei instalări, separat de alte aplicații."""
    name = hashlib.sha256(str(INSTANCE_DIR).encode()).hexdigest()[:12]
    return Path(os.environ.get("IMPOSTOR_LIVE_DIR", Path(tempfile.gettempdir()) / f"impostor-{name}"))


def _secret_key():
    """Cheia din IMPOSTOR_SECRET_KEY sau una generată o singură dată, pe disc."""
    from_env = os.environ.get("IMPOSTOR_SECRET_KEY")
    if from_env:
        return from_env
    INSTANCE_DIR.mkdir(parents=True, exist_ok=True)
    path = INSTANCE_DIR / "secret_key"
    if not path.exists():
        tmp = INSTANCE_DIR / f"secret_key.{os.getpid()}.{secrets.token_hex(4)}"
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, "w") as handle:
            handle.write(secrets.token_hex(32))
        try:
            os.link(tmp, path)  # atomic: primul proces câștigă
        except FileExistsError:
            pass
        except OSError:  # sistem de fișiere fără hard link-uri
            if not path.exists():
                os.replace(tmp, path)
        finally:
            tmp.unlink(missing_ok=True)
    return path.read_text().strip()


class Config:
    SECRET_KEY = _secret_key()
    DATABASE = str(INSTANCE_DIR / "impostor.db")
    LIVE_DATABASE = str(_live_dir() / "live.db")
    LANGUAGE = os.environ.get("IMPOSTOR_LANGUAGE", "ro")

    PERMANENT_SESSION_LIFETIME = timedelta(days=365)
    SESSION_REFRESH_EACH_REQUEST = False
    SESSION_COOKIE_NAME = "impostor"
    SESSION_COOKIE_HTTPONLY = True
    SESSION_COOKIE_SAMESITE = "Lax"
    SESSION_COOKIE_SECURE = os.environ.get("IMPOSTOR_HTTPS") == "1"

    MAX_CONTENT_LENGTH = 32 * 1024
    SEND_FILE_MAX_AGE_DEFAULT = timedelta(days=30)
