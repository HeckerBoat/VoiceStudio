"""Engines that can ONLY clone must refuse a reference-less render up front.

IndexTTS 2.5, M5-TTS, Confucius4 and GPT-SoVITS have no preset voices of their
own. Before ``requires_ref_audio`` existed, a request without a voice profile
died inside the engine — after a model load, and once per chapter in an
audiobook render (the reported case: every chapter of a book failed with
"IndexTTS2 requires a reference audio"). These tests pin the fail-before /
pass-after contract at the three seams that now refuse it:

  1. ``TTSBackend.generate`` — the shared boundary every caller crosses;
  2. ``generation._conditioning_refusal`` — the REST route's 422;
  3. ``audiobook._longform_missing_reference`` — one refusal per book, not
     one per chapter.
"""
from __future__ import annotations

from types import SimpleNamespace

import pytest

import sys
import os

sys.path.insert(0, os.path.dirname(os.path.dirname(__file__)))

from services import tts_backend  # noqa: E402
from core.db import init_db  # noqa: E402

# The longform resolver checks the profile table (`_voice_profile_exists`), so
# the hermetic DB conftest.py points the data dir at must exist before use.
init_db()


class _CloningOnly(tts_backend.TTSBackend):
    """A stand-in for IndexTTS 2.5: clones, never designs."""

    id = "cloning-only"
    display_name = "Cloning Only"
    requires_ref_audio = True
    supports_voice_design = False

    @property
    def sample_rate(self) -> int:
        return 24_000

    @property
    def supported_languages(self) -> list[str]:
        return ["zh", "en"]

    @classmethod
    def is_available(cls) -> tuple[bool, str]:
        return True, "ok"

    def generate(self, text, *, ref_audio=None, **kw):
        return f"{text}|{ref_audio}"


class _Designer(tts_backend.TTSBackend):
    """An engine with voices of its own: plain requests stay allowed."""

    id = "designer"
    display_name = "Designer"
    supports_voice_design = True

    @property
    def sample_rate(self) -> int:
        return 24_000

    @property
    def supported_languages(self) -> list[str]:
        return ["zh", "en"]

    @classmethod
    def is_available(cls) -> tuple[bool, str]:
        return True, "ok"

    def generate(self, text, *, ref_audio=None, **kw):
        return f"{text}|{ref_audio}"


def test_generate_refuses_without_reference():
    with pytest.raises(tts_backend.TTSInputError) as excinfo:
        _CloningOnly().generate("hello")
    assert "Cloning Only" in str(excinfo.value)
    assert "reference" in str(excinfo.value).lower()


def test_generate_with_reference_still_renders():
    assert _CloningOnly().generate("hello", ref_audio="./ref.wav") == "hello|./ref.wav"


def test_engine_with_own_voices_is_not_guarded():
    assert _Designer().generate("hello") == "hello|None"


def test_conditioning_refusal_names_the_missing_reference():
    from api.routers import generation

    refusal = generation._conditioning_refusal(_CloningOnly)
    assert refusal and "Cloning Only" in refusal


def test_conditioning_refusal_allows_a_reference():
    from api.routers import generation

    assert generation._conditioning_refusal(
        _CloningOnly, has_ref_audio=True
    ) is None


def test_longform_refusal_when_no_profile_resolves(monkeypatch):
    from api.routers import audiobook

    monkeypatch.setattr(tts_backend, "active_backend_id", lambda: _CloningOnly.id)
    monkeypatch.setattr(tts_backend, "get_backend_class", lambda _id: _CloningOnly)
    monkeypatch.setattr(audiobook, "_resolve_voice", lambda _pid: {"ref_audio": None})
    chapters = [SimpleNamespace(spans=[SimpleNamespace(voice_id=None)])]

    refusal = audiobook._longform_missing_reference(chapters, None, None)

    assert refusal and "Cloning Only" in refusal


def test_longform_refusal_skipped_when_a_voice_resolves(monkeypatch):
    from api.routers import audiobook

    monkeypatch.setattr(tts_backend, "active_backend_id", lambda: _CloningOnly.id)
    monkeypatch.setattr(tts_backend, "get_backend_class", lambda _id: _CloningOnly)
    monkeypatch.setattr(
        audiobook, "_resolve_voice", lambda _pid: {"ref_audio": "/tmp/ref.wav"}
    )
    chapters = [SimpleNamespace(spans=[SimpleNamespace(voice_id=None)])]

    assert audiobook._longform_missing_reference(chapters, "profile-1", None) is None


def test_longform_refusal_ignored_for_engines_with_presets(monkeypatch):
    from api.routers import audiobook

    monkeypatch.setattr(tts_backend, "active_backend_id", lambda: _Designer.id)
    monkeypatch.setattr(tts_backend, "get_backend_class", lambda _id: _Designer)
    chapters = [SimpleNamespace(spans=[SimpleNamespace(voice_id=None)])]

    assert audiobook._longform_missing_reference(chapters, None, None) is None
