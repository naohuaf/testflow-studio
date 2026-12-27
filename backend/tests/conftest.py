import pytest


@pytest.fixture(autouse=True)
def isolated_vault(tmp_path, monkeypatch):
    monkeypatch.setenv("TESTFLOW_VAULT_BACKEND", "file")
    monkeypatch.setenv("TESTFLOW_VAULT_DIR", str(tmp_path / "vault"))
