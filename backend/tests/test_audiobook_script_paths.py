"""API tests for the in-app script picker that browser builds rely on.

A browser file input hands the page no absolute path, so Audiobook/Stories list
the host through ``GET /audiobook/browse`` and read the picked script through
``POST /audiobook/import-path`` — that path is what lets the page fill the
script's sibling output folder. Mounts only the audiobook router (same hermetic
setup as ``test_audiobook_resume_api.py``).
"""
from __future__ import annotations

import os
from pathlib import Path

import pytest

from fastapi import FastAPI  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

from core.db import init_db  # noqa: E402
from api.routers import audiobook as ab  # noqa: E402

init_db()


@pytest.fixture(scope="module")
def client():
    app = FastAPI()
    app.include_router(ab.router)
    return TestClient(app)


@pytest.fixture()
def scripts(tmp_path: Path) -> Path:
    (tmp_path / "ch1.md").write_text("# 第一章\n正文\n", encoding="utf-8")
    (tmp_path / "notes.txt").write_text("hello", encoding="utf-8")
    (tmp_path / "cover.jpg").write_bytes(b"\x89PNG")
    (tmp_path / "sub").mkdir()
    return tmp_path


def test_browse_lists_folders_first_then_scripts_only(client, scripts):
    body = client.get("/audiobook/browse", params={"path": str(scripts)}).json()
    assert [entry["name"] for entry in body["entries"]] == ["sub", "ch1.md", "notes.txt"]
    assert body["path"] == os.path.realpath(scripts)
    assert body["parent"] == os.path.realpath(scripts.parent)


def test_browse_without_a_path_lists_the_roots(client):
    body = client.get("/audiobook/browse").json()
    assert body["path"] == ""
    assert body["parent"] is None
    assert body["entries"] and all(entry["dir"] for entry in body["entries"])


def test_browse_rejects_relative_and_unknown_folders(client, scripts):
    assert client.get("/audiobook/browse", params={"path": "relative/dir"}).status_code == 400
    assert (
        client.get("/audiobook/browse", params={"path": str(scripts / "missing")}).status_code
        == 404
    )


def test_import_path_returns_the_script_and_its_absolute_path(client, scripts):
    body = client.post("/audiobook/import-path", json={"path": str(scripts / "ch1.md")}).json()
    assert body["name"] == "ch1.md"
    assert body["path"] == os.path.realpath(scripts / "ch1.md")
    assert "第一章" in body["text"]
    assert body["chapters"] >= 1


def test_import_path_can_keep_raw_text(client, scripts):
    body = client.post(
        "/audiobook/import-path",
        json={"path": str(scripts / "notes.txt"), "chapterize": False},
    ).json()
    assert body["text"].strip() == "hello"


def test_import_path_rejects_non_scripts_missing_files_and_relative_paths(client, scripts):
    assert (
        client.post("/audiobook/import-path", json={"path": str(scripts / "cover.jpg")}).status_code
        == 400
    )
    assert (
        client.post("/audiobook/import-path", json={"path": str(scripts / "nope.md")}).status_code
        == 404
    )
    assert client.post("/audiobook/import-path", json={"path": "ch1.md"}).status_code == 400


def test_ensure_folder_creates_the_auto_filled_output_folder(client, scripts):
    target = scripts / "有声书"
    body = client.post("/audiobook/ensure-folder", json={"path": str(target)}).json()
    assert body["path"] == os.path.realpath(target)
    assert target.is_dir()


def test_ensure_folder_does_not_create_relative_paths(client, scripts):
    assert client.post("/audiobook/ensure-folder", json={"path": "有声书"}).json()["path"] is None
