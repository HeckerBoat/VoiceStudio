"""Phonon engine adapter (absorbed from AbsorbedFunc/phonon-godot-TTS).

Pins the contract that matters at the integration seam: the registry entry,
the local-only weights policy (never download from code), and the tensor shape
the rest of the pipeline expects from ``ptts``'s NumPy PCM.
"""

from __future__ import annotations

import sys
import types

import pytest

from engines.phonon import backend as phonon


@pytest.fixture(autouse=True)
def _reset_notice(monkeypatch):
    monkeypatch.setattr(phonon, "_missing_notice_printed", False)


def test_engine_is_registered_with_docs():
    from services import tts_backend

    assert "phonon" in tts_backend._REGISTRY
    assert tts_backend._REGISTRY["phonon"] is phonon.PhononBackend
    assert phonon.PhononBackend.id == "phonon"
    assert phonon.PhononBackend.display_name.startswith("phonon-godot-TTS")


def test_unavailable_without_ptts(monkeypatch):
    monkeypatch.setitem(sys.modules, "ptts", None)
    ok, message = phonon.PhononBackend.is_available()
    assert ok is False
    assert "uv pip install ptts" in message


def test_missing_weights_are_reported_not_downloaded(monkeypatch, tmp_path, capsys):
    monkeypatch.setitem(sys.modules, "ptts", types.ModuleType("ptts"))
    missing = tmp_path / "phonon-31m-en"
    monkeypatch.setenv("OMNIVOICE_PHONON_MODEL", str(missing))

    ok, message = phonon.PhononBackend.is_available()

    assert ok is False
    assert str(missing) in message
    out = capsys.readouterr().out
    assert "huggingface.co/gradium/phonon-31m-en" in out
    assert "modelscope.cn/models/gradium/phonon-31m-en" in out

    # The notice is one-per-process: the engine list probes repeatedly.
    phonon.PhononBackend.is_available()
    assert capsys.readouterr().out == ""


def test_available_with_local_checkpoint(monkeypatch, tmp_path):
    monkeypatch.setitem(sys.modules, "ptts", types.ModuleType("ptts"))
    checkpoint = tmp_path / "phonon"
    checkpoint.mkdir()
    (checkpoint / "config.json").write_text("{}", encoding="utf-8")
    monkeypatch.setenv("OMNIVOICE_PHONON_MODEL", str(checkpoint))

    assert phonon.PhononBackend.is_available() == (True, "ready")
    assert phonon.PhononBackend().supported_languages == ["multi"]


def test_default_language_is_english(monkeypatch):
    monkeypatch.delenv("OMNIVOICE_PHONON_MODEL", raising=False)
    assert phonon.PhononBackend().supported_languages == ["en"]


def test_generate_maps_ptts_pcm_to_a_batched_tensor(monkeypatch, tmp_path):
    calls = {}

    class FakeTTS:
        sample_rate = 24000

        def __init__(self, model, lang="en"):
            calls["init"] = (model, lang)

        def synth(self, text, **kwargs):
            calls["synth"] = (text, kwargs)
            import numpy as np

            return np.zeros(2400, dtype=np.float32)

    monkeypatch.setitem(
        sys.modules, "ptts", types.SimpleNamespace(TTS=FakeTTS, __version__="test")
    )
    checkpoint = tmp_path / "phonon"
    checkpoint.mkdir()
    (checkpoint / "config.json").write_text("{}", encoding="utf-8")
    monkeypatch.setenv("OMNIVOICE_PHONON_MODEL", str(checkpoint))

    wav = phonon.PhononBackend().generate(
        "Hello world", voice="alice", language="en", speed=1.25
    )

    assert tuple(wav.shape) == (1, 2400)
    assert wav.dtype.is_floating_point
    assert calls["init"] == (str(checkpoint), "en")
    text, kwargs = calls["synth"]
    assert text == "Hello world"
    assert kwargs["voice"] == "alice"
    assert kwargs["conditions"]["duration_delta"] < 0  # faster


def test_empty_text_is_rejected(monkeypatch):
    from services.tts_backend import TTSInputError

    with pytest.raises(TTSInputError):
        phonon.PhononBackend().generate("   ")
