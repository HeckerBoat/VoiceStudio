"""Contract tests for the task-queue output-file router (``api.routers.output_files``).

Mounts ONLY the router on a bare FastAPI app and points the module's
``OUTPUTS_DIR`` at a tmpdir, so nothing touches real app state.
"""
from __future__ import annotations

import io
import os
import zipfile

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from api.routers import output_files


@pytest.fixture()
def outputs_dir(tmp_path, monkeypatch):
    root = tmp_path / "outputs"
    root.mkdir()
    monkeypatch.setattr(output_files, "OUTPUTS_DIR", str(root))
    return root


@pytest.fixture()
def client(outputs_dir):
    app = FastAPI()
    app.include_router(output_files.router)
    return TestClient(app)


def _write(root, name: str, data: bytes = b"RIFF") -> str:
    path = root / name
    path.write_bytes(data)
    return name


def test_dir_reports_absolute_outputs_path(client, outputs_dir):
    res = client.get("/outputs/dir")
    assert res.status_code == 200
    assert res.json()["dir"] == os.path.abspath(str(outputs_dir))


def test_save_copies_take_under_user_name(client, outputs_dir):
    _write(outputs_dir, "abcd1234.wav", b"audio")

    res = client.post("/outputs/save", json={"source": "abcd1234.wav", "name": "My take"})

    assert res.status_code == 200
    body = res.json()
    assert body["output_file_name"] == "My take.wav"
    assert (outputs_dir / "My take.wav").read_bytes() == b"audio"
    # The original take stays for generation history.
    assert (outputs_dir / "abcd1234.wav").exists()


def test_save_adds_suffix_on_collision(client, outputs_dir):
    _write(outputs_dir, "abcd1234.wav", b"one")
    client.post("/outputs/save", json={"source": "abcd1234.wav", "name": "voice"})
    res = client.post("/outputs/save", json={"source": "abcd1234.wav", "name": "voice"})

    assert res.status_code == 200
    assert res.json()["output_file_name"] == "voice (2).wav"


def test_save_keeps_the_render_container(client, outputs_dir):
    _write(outputs_dir, "audiobook_abc123.m4b", b"m4b")

    res = client.post("/outputs/save", json={"source": "audiobook_abc123.m4b", "name": "My Book"})

    assert res.status_code == 200
    body = res.json()
    assert body["output_file_name"] == "My Book.m4b"
    assert (outputs_dir / "My Book.m4b").read_bytes() == b"m4b"
    # A name that already carries the extension is not doubled up.
    again = client.post(
        "/outputs/save", json={"source": "audiobook_abc123.m4b", "name": "Second.m4b"}
    )
    assert again.json()["output_file_name"] == "Second.m4b"


def test_save_rejects_path_traversal(client, outputs_dir, tmp_path):
    outside = tmp_path / "secret.wav"
    outside.write_bytes(b"secret")

    res = client.post(
        "/outputs/save",
        json={"source": "../secret.wav", "name": "stolen"},
    )

    assert res.status_code == 404
    assert not (outputs_dir / "stolen.wav").exists()


def test_save_sanitizes_invalid_filename_characters(client, outputs_dir):
    _write(outputs_dir, "abcd1234.wav")

    res = client.post(
        "/outputs/save",
        json={"source": "abcd1234.wav", "name": 'bad:name?*.wav'},
    )

    assert res.status_code == 200
    assert res.json()["output_file_name"] == "bad_name__.wav"


def test_zip_skips_unsafe_entries(client, outputs_dir):
    _write(outputs_dir, "keep.wav", b"keep")

    res = client.get("/outputs/zip", params={"files": ["keep.wav", "../escape.wav"]})

    assert res.status_code == 200
    with zipfile.ZipFile(io.BytesIO(res.content)) as archive:
        assert archive.namelist() == ["keep.wav"]


def test_zip_404_when_nothing_valid(client):
    res = client.get("/outputs/zip", params={"files": ["missing.wav"]})
    assert res.status_code == 404


def test_delete_only_touches_outputs_dir(client, outputs_dir, tmp_path):
    _write(outputs_dir, "drop.wav")
    outside = tmp_path / "outside.wav"
    outside.write_bytes(b"x")

    res = client.post("/outputs/delete", json={"files": ["drop.wav", "../outside.wav"]})

    assert res.status_code == 200
    assert res.json()["deleted"] == 1
    assert not (outputs_dir / "drop.wav").exists()
    assert outside.exists()


def test_delete_missing_file_is_idempotent(client):
    res = client.post("/outputs/delete", json={"files": ["missing.wav"]})

    assert res.status_code == 200
    assert res.json() == {"deleted": 0, "failed": []}


def test_delete_reports_files_that_cannot_be_removed(client, outputs_dir, monkeypatch):
    _write(outputs_dir, "drop.wav")
    _write(outputs_dir, "locked.wav")
    real_remove = os.remove

    def remove_with_failure(path):
        if os.path.basename(path) == "locked.wav":
            raise PermissionError("locked")
        real_remove(path)

    monkeypatch.setattr(output_files.os, "remove", remove_with_failure)

    res = client.post("/outputs/delete", json={"files": ["drop.wav", "locked.wav"]})

    assert res.status_code == 200
    assert res.json() == {"deleted": 1, "failed": ["locked.wav"]}
    assert not (outputs_dir / "drop.wav").exists()
    assert (outputs_dir / "locked.wav").exists()
