"""Local single-server vault. A colocated key deters casual inspection only.
Per-session records also pin the backend so outages never revive stale values.
"""
import base64
from contextlib import suppress
import hashlib
import json
import os
from pathlib import Path
import secrets
import subprocess
import tempfile
import threading

import playwright

from .db import DB_PATH

SERVICE = "TestFlowStudio"
_lock = threading.RLock()


def _backend():
    if os.getenv("TESTFLOW_VAULT_BACKEND") == "file":
        return None
    try:
        import keyring
        backend = keyring.get_keyring()
        candidates = [backend]
        if type(backend).__module__ == "keyring.backends.chainer":
            candidates = keyring.backend.get_all_keyring()
        for candidate in candidates:
            if type(candidate).__module__ in {
                "keyring.backends.Windows", "keyring.backends.macOS",
                "keyring.backends.SecretService", "keyring.backends.kwallet",
            } and candidate.priority > 0:
                return candidate
    except Exception:
        pass
    return None


def _record(sid):
    root = Path(os.getenv("TESTFLOW_VAULT_DIR") or DB_PATH.parent)
    return root / (".credential-vault-" + hashlib.sha256(sid.encode()).hexdigest() + ".json")


def _write(path, data):
    # mkstemp uses 0600 on POSIX. Windows inherits the directory ACL.
    fd, name = tempfile.mkstemp(dir=path.parent, prefix=".credential-vault-")
    try:
        with os.fdopen(fd, "wb") as stream:
            stream.write(data)
        os.chmod(name, 0o600)
        os.replace(name, path)
    finally:
        Path(name).unlink(missing_ok=True)


def _crypto(path, sid, **fields):
    key = path.parent / ".credential-vault.key"
    if not key.exists() and "password" in fields:
        with os.fdopen(os.open(key, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600), "wb") as out:
            out.write(secrets.token_bytes(32))
    if key.is_symlink():
        raise ValueError
    raw = key.read_bytes()
    if len(raw) != 32:
        raise ValueError
    node = Path(playwright.__file__).parent / "driver" / ("node.exe" if os.name == "nt" else "node")
    payload = json.dumps(dict(key=base64.b64encode(raw).decode(), sid=sid, **fields))
    result = subprocess.run([os.getenv("PLAYWRIGHT_NODEJS_PATH") or node, Path(__file__).with_name("vault_crypto.cjs")],
                            input=payload.encode(), stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                            env={k: os.environ[k] for k in ("SystemRoot", "WINDIR") if k in os.environ},
                            creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0,
                            timeout=5, check=True)
    return result.stdout.decode()


def _metadata(path):
    try:
        data = json.loads(path.read_bytes())
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError, RecursionError):
        return {}


def _account(sid, record):
    slot = record.get("slot")
    if isinstance(slot, str) and len(slot) == 32 and all(c in "0123456789abcdef" for c in slot):
        return f"{sid}:{slot}"
    return None


def _valid_origin(origin):
    return bool(origin and len(origin) == 3 and origin[0] in ("http", "https")
                and isinstance(origin[1], str) and origin[1] and type(origin[2]) is int
                and 0 <= origin[2] <= 65535)


def _matches(record, origin):
    return _valid_origin(origin) and record.get("version") == 2 and record.get("origin") == list(origin)


class OriginChanged(Exception):
    pass


def _load(sid, origin):
    path = _record(sid)
    record = _metadata(path)
    if not _matches(record, origin):
        if origin and record.get("origin") and record["origin"] != list(origin):
            raise OriginChanged
        return None
    if record.get("storage") == "keyring":
        backend = _backend()
        account = _account(sid, record)
        if backend is None or not account:
            return None
        payload = json.loads(backend.get_password(SERVICE, account))
        if payload["origin"] != list(origin):
            return None
        password = payload["password"]
        return password if isinstance(password, str) else None
    if record.get("storage") == "encrypted-file":
        return _crypto(path, sid, origin=origin, token=record["token"])


def read(sid, origin=None, *, diagnose=False):
    with _lock:
        try:
            return _load(sid, origin)
        except OriginChanged:
            if diagnose:
                raise
        except Exception:
            return None


def status(sid, origin=None):
    with _lock:
        path = _record(sid)
        record = _metadata(path)
        storage = record.get("storage")
        if _matches(record, origin):
            if storage == "keyring" and _account(sid, record) and _backend() is not None:
                return dict(saved=True, storage=storage)
            if storage == "encrypted-file":
                key = path.parent / ".credential-vault.key"
                with suppress(OSError, ValueError, TypeError):
                    if (len(base64.b64decode(record.get("token"), validate=True)) > 28
                            and not key.is_symlink() and key.is_file() and key.stat().st_size == 32):
                        return dict(saved=True, storage=storage)
        return dict(saved=False, storage="none")


def _delete(backend, account):
    if backend is not None and account:
        with suppress(Exception):
            backend.delete_password(SERVICE, account)


def save(sid, password, origin=None):
    if not _valid_origin(origin):
        raise ValueError("请先填写被测网页地址再保存测试密码")
    record = dict(version=2, origin=list(origin))
    with _lock:
        path = _record(sid)
        path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        previous = _metadata(path)
        backend = _backend()
        staged = None
        payload = json.dumps(dict(origin=origin, password=password), ensure_ascii=False)
        if backend is not None and len(payload.encode("utf-16-le")) <= 2400:
            slot = secrets.token_hex(16)
            account = f"{sid}:{slot}"
            try:
                backend.set_password(SERVICE, account, payload)
                if backend.get_password(SERVICE, account) != payload:
                    raise ValueError
            except Exception:
                _delete(backend, account)
            else:
                staged = account
                record.update(storage="keyring", slot=slot)
        if not staged:
            token = _crypto(path, sid, origin=origin, password=password)
            record.update(storage="encrypted-file", token=token)
        try:
            _write(path, json.dumps(record).encode())
        except Exception:
            _delete(backend, staged)
            raise
        if previous.get("storage") == "keyring":
            _delete(backend, _account(sid, previous) or sid)
        return dict(saved=True, storage=record["storage"])


def clear(sid):
    with _lock:
        path = _record(sid)
        record = _metadata(path)
        path.unlink(missing_ok=True)
        if record.get("storage") == "keyring":
            _delete(_backend(), _account(sid, record) or sid)
        return dict(saved=False, storage="none")


def configured(sid, origin=None):
    return bool(sid and status(sid, origin)["saved"])


def api_sid(origin):
    return "api-" + hashlib.sha256(json.dumps(origin).encode()).hexdigest()
