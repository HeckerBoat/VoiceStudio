"""M5-TTS engine adapter (absorbed from AbsorbedFunc/M5-TTS).

Pins the integration seam: the registry entry, the project-relative local-only
weights policy (never download from code), and the tensor shape the rest of the
pipeline expects from the upstream ``m5_infer`` API.
"""

from __future__ import annotations

import sys
import types
from pathlib import Path

import numpy as np
import pytest

from engines.m5_tts import backend as m5


@pytest.fixture(autouse=True)
def _reset_notice(monkeypatch):
    monkeypatch.setattr(m5, "_missing_notice_printed", False)


def _fake_runtime(tmp_path: Path) -> Path:
    space = tmp_path / "space"
    (space / "grpo_m5").mkdir(parents=True)
    (space / "m5_infer.py").write_text("# stub\n", encoding="utf-8")
    (space / "model").mkdir()
    (space / "model" / "model.safetensors").write_bytes(b"stub")
    codec = tmp_path / "speech_tokenizer"
    codec.mkdir()
    return space


def _assume_deps(monkeypatch):
    import importlib.util

    real = importlib.util.find_spec
    monkeypatch.setattr(
        importlib.util,
        "find_spec",
        lambda name, *a, **k: object()
        if name in ("qwen_tts", "torch", "soundfile")
        else real(name, *a, **k),
    )


def test_engine_is_registered_with_docs():
    from services import tts_backend

    assert "m5-tts" in tts_backend._REGISTRY
    assert tts_backend._REGISTRY["m5-tts"] is m5.M5TTSBackend
    assert m5.M5TTSBackend.id == "m5-tts"
    assert tts_backend._ENGINE_DOCS["m5-tts"] == "docs/engines/m5-tts.md"
    assert Path("docs/engines/m5-tts.md").is_file()


def test_unavailable_without_qwen_tts(monkeypatch):
    import importlib.util

    real = importlib.util.find_spec
    monkeypatch.setattr(
        importlib.util,
        "find_spec",
        lambda name, *a, **k: None if name == "qwen_tts" else real(name, *a, **k),
    )
    ok, message = m5.M5TTSBackend.is_available()
    assert ok is False
    assert "uv pip install qwen-tts" in message


def test_missing_assets_are_reported_not_downloaded(monkeypatch, tmp_path, capsys):
    _assume_deps(monkeypatch)
    monkeypatch.setenv("OMNIVOICE_M5_TTS_DIR", str(tmp_path / "missing"))
    monkeypatch.setenv("OMNIVOICE_M5_TTS_MODEL", str(tmp_path / "missing.safetensors"))
    monkeypatch.setenv("OMNIVOICE_M5_TTS_CODEC", str(tmp_path / "missing-codec"))

    ok, message = m5.M5TTSBackend.is_available()

    assert ok is False
    assert str(tmp_path / "missing") in message
    out = capsys.readouterr().out
    assert "huggingface.co/ASLP-lab/M5-TTS" in out
    assert "modelscope.cn/models/ASLP-lab/M5-TTS" in out

    # One notice per process: the engine list probes repeatedly.
    m5.M5TTSBackend.is_available()
    assert capsys.readouterr().out == ""


def test_available_with_local_assets(monkeypatch, tmp_path):
    _assume_deps(monkeypatch)
    space = _fake_runtime(tmp_path)
    monkeypatch.setenv("OMNIVOICE_M5_TTS_DIR", str(space))
    monkeypatch.setenv("OMNIVOICE_M5_TTS_CODEC", str(tmp_path / "speech_tokenizer"))

    assert m5.M5TTSBackend.is_available() == (True, "ready")
    assert m5.M5TTSBackend().supported_languages[:2] == ["zh", "yue"]


def test_generate_maps_synthesize_audio_to_a_batched_tensor(monkeypatch, tmp_path):
    from services.tts_backend import TTSInputError

    _assume_deps(monkeypatch)
    space = _fake_runtime(tmp_path)
    monkeypatch.setenv("OMNIVOICE_M5_TTS_DIR", str(space))
    monkeypatch.setenv("OMNIVOICE_M5_TTS_CODEC", str(tmp_path / "speech_tokenizer"))
    reference = tmp_path / "ref.wav"
    reference.write_bytes(b"stub")

    calls = {}

    class FakeM5TTS:
        def __init__(self, checkpoint, codec, *, device="cpu", runtime_root=None):
            calls["load"] = (checkpoint, codec, device)

        def synthesize(self, text, reference_audio, reference_text, **kwargs):
            calls["synth"] = (text, reference_audio, reference_text, kwargs)
            return {"audio": np.zeros(2400, dtype=np.float32), "sample_rate": 24000}

    module = types.ModuleType("m5_infer")
    module.M5TTS = FakeM5TTS
    module.GenerationOptions = lambda **kw: types.SimpleNamespace(**kw)
    monkeypatch.setitem(sys.modules, "m5_infer", module)

    backend = m5.M5TTSBackend()
    wav = backend.generate("你好", ref_audio=str(reference), ref_text="参考", language="zh")

    assert tuple(wav.shape) == (1, 2400)
    assert wav.dtype.is_floating_point
    assert calls["load"][0].endswith("model.safetensors")
    text, audio, ref_text, kwargs = calls["synth"]
    assert (text, audio, ref_text) == ("你好", str(reference), "参考")
    assert kwargs["language"] == "zh"
    assert kwargs["tn"] == "none"

    with pytest.raises(TTSInputError):
        backend.generate("你好", language="zh")
    with pytest.raises(TTSInputError):
        m5.M5TTSBackend().generate("   ", ref_audio=str(reference))
