"""Use installed checkpoints without rewriting upstream configs (#2097)."""
import importlib.util
import io
from pathlib import Path
import sys
import types
from contextlib import nullcontext

from omegaconf import OmegaConf
import pytest


@pytest.fixture
def sidecar(monkeypatch):
    path = Path(__file__).resolve().parents[1] / "backend/engines/indextts/main.py"
    spec = importlib.util.spec_from_file_location("_indextts_paths_test", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    monkeypatch.setenv("OMNIVOICE_INDEXTTS_FP16", "0")
    monkeypatch.setattr(module, "_heartbeat", lambda *args: nullcontext())
    return module


def install_fake(monkeypatch, tmp_path, constructor, version="2.5"):
    monkeypatch.setenv("OMNIVOICE_INDEXTTS_DIR", str(tmp_path))
    package = types.ModuleType("indextts")
    package.__path__ = []
    monkeypatch.setitem(sys.modules, "indextts", package)
    module = types.ModuleType("indextts.infer_v2_5" if version == "2.5" else "indextts.infer_v2")
    module.IndexTTS2 = constructor
    monkeypatch.setitem(sys.modules, module.__name__, module)
    if version == "2":
        monkeypatch.setitem(sys.modules, "indextts.infer_v2_5", None)


def write_config(tmp_path, **values):
    directory = tmp_path / "checkpoints"
    directory.mkdir()
    path = directory / "config.yaml"
    OmegaConf.save(OmegaConf.create(values), path)
    return path


@pytest.mark.parametrize("version", ["2", "2.5"])
@pytest.mark.parametrize("foreign", ["/cubefs/cluster/missing.pth", r"Z:\cluster\missing.pth"])
def test_model_load_uses_local_weights_and_keeps_config(sidecar, monkeypatch, tmp_path, version, foreign):
    config = write_config(tmp_path, gpt_checkpoint=foreign, s2mel_checkpoint=foreign, untouched="${gpt_checkpoint}")
    original = config.read_bytes()
    for name in ("gpt.pth", "s2mel.pth"):
        (config.parent / name).write_bytes(name.encode())
    seen = []
    def constructor(*, cfg_path, model_dir, **kwargs):
        seen.append(Path(cfg_path))
        cfg = OmegaConf.load(cfg_path)
        for key, filename in (("gpt_checkpoint", "gpt.pth"), ("s2mel_checkpoint", "s2mel.pth")):
            actual = Path(model_dir) / cfg[key]
            assert actual.read_bytes() == filename.encode()
        assert OmegaConf.to_container(cfg, resolve=False)["untouched"] == "${gpt_checkpoint}"
        return object()
    install_fake(monkeypatch, tmp_path, constructor, version)
    assert sidecar._load_model(io.BytesIO()) is sidecar._model
    assert config.read_bytes() == original
    assert seen[0] != config and not seen[0].exists()


@pytest.mark.parametrize("absolute", [False, True])
def test_valid_custom_checkpoint_is_not_replaced(sidecar, monkeypatch, tmp_path, absolute):
    custom = tmp_path / "custom.pth"
    custom.write_bytes(b"custom")
    value = str(custom) if absolute else "../custom.pth"
    config = write_config(tmp_path, gpt_checkpoint=value, s2mel_checkpoint=value)
    (config.parent / "gpt.pth").write_bytes(b"wrong default")
    def constructor(*, cfg_path, model_dir, **kwargs):
        assert Path(cfg_path) == config
        cfg = OmegaConf.load(cfg_path)
        assert cfg.gpt_checkpoint == value
        assert (Path(model_dir) / cfg.gpt_checkpoint).read_bytes() == b"custom"
        return object()
    install_fake(monkeypatch, tmp_path, constructor)
    sidecar._load_model(io.BytesIO())


@pytest.mark.parametrize("relative", [False, True])
def test_unrepairable_config_keeps_original_error(sidecar, monkeypatch, tmp_path, relative):
    missing = "custom-missing.pth" if relative else str(tmp_path / "missing.pth")
    config = write_config(tmp_path, gpt_checkpoint=missing)
    if relative:
        (config.parent / "gpt.pth").write_bytes(b"do not replace a custom relative path")
    def constructor(*, cfg_path, model_dir, **kwargs):
        assert Path(cfg_path) == config
        return (Path(model_dir) / OmegaConf.load(cfg_path).gpt_checkpoint).read_bytes()
    install_fake(monkeypatch, tmp_path, constructor)
    with pytest.raises(FileNotFoundError):
        sidecar._load_model(io.BytesIO())
    assert sidecar._model is None


def test_temporary_config_is_removed_when_constructor_fails(sidecar, monkeypatch, tmp_path):
    config = write_config(tmp_path, gpt_checkpoint="/cubefs/missing.pth")
    original = config.read_bytes()
    (config.parent / "gpt.pth").write_bytes(b"weights")
    seen = []
    def constructor(*, cfg_path, **kwargs):
        seen.append(Path(cfg_path))
        assert OmegaConf.load(cfg_path).gpt_checkpoint == "gpt.pth"
        raise RuntimeError("model failed")
    install_fake(monkeypatch, tmp_path, constructor)
    with pytest.raises(RuntimeError, match="model failed"):
        sidecar._load_model(io.BytesIO())
    assert config.read_bytes() == original
    assert not seen[0].exists()
    assert sidecar._model is None


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX permits literal Windows-path filenames")
def test_foreign_path_cwd_literal_does_not_hide_fallback(sidecar, monkeypatch, tmp_path):
    foreign = r"Z:\cluster\missing.pth"
    config = write_config(tmp_path, gpt_checkpoint=foreign)
    (config.parent / "gpt.pth").write_bytes(b"weights")
    cwd = tmp_path / "cwd"
    cwd.mkdir()
    (cwd / foreign).write_bytes(b"unrelated cwd file")
    monkeypatch.chdir(cwd)
    def constructor(*, cfg_path, model_dir, **kwargs):
        cfg = OmegaConf.load(cfg_path)
        assert (Path(model_dir) / cfg.gpt_checkpoint).read_bytes() == b"weights"
        return object()
    install_fake(monkeypatch, tmp_path, constructor)
    sidecar._load_model(io.BytesIO())


# ── spurious PreTrainedModel/GenerationMixin banner ───────────────────────
#
# IndexTTS 2.5 vendors an old transformers ``modeling_utils`` whose
# ``can_generate`` still prints the "this model will lose the ability to call
# generate" banner. It is a false positive — the vendored PreTrainedModel DOES
# inherit GenerationMixin — but it floods the operator log on every model load
# of a healthy install, so the sidecar drops exactly that record.


def test_generation_banner_is_dropped_and_real_warnings_survive(sidecar, caplog):
    import logging

    sidecar._silence_generation_banner()
    vendor = logging.getLogger("indextts.gpt.transformers_modeling_utils")
    with caplog.at_level(logging.WARNING, logger=vendor.name):
        vendor.warning(
            "GPT2InferenceModel has generative capabilities, as "
            "`prepare_inputs_for_generation` is explicitly overwritten. "
            "However, it doesn't directly inherit from `GenerationMixin`. "
            "From v4.50 onwards, ..."
        )
        vendor.warning("some unrelated, genuine transformers warning")

    messages = [record.getMessage() for record in caplog.records]
    assert not any("doesn't directly inherit" in text for text in messages), messages
    assert "some unrelated, genuine transformers warning" in messages


def test_banner_filter_is_installed_before_the_model_is_constructed(sidecar, monkeypatch, tmp_path):
    """The banner fires INSIDE IndexTTS2(...) via PreTrainedModel.__init__, so
    the filter has to be attached before the constructor runs — installing it
    after the import (or never) leaves every cold load noisy."""
    import logging

    write_config(tmp_path, gpt_checkpoint="gpt.pth")
    vendor = logging.getLogger("indextts.gpt.transformers_modeling_utils")
    vendor.filters.clear()
    installed_at_construction = []

    def constructor(**kwargs):
        installed_at_construction.append(
            any(isinstance(f, sidecar._DropGenerationBanner) for f in vendor.filters)
        )
        return object()

    install_fake(monkeypatch, tmp_path, constructor)
    sidecar._load_model(io.BytesIO())
    assert installed_at_construction == [True]


def test_banner_filter_is_idempotent(sidecar):
    sidecar._silence_generation_banner()
    sidecar._silence_generation_banner()
    import logging

    vendor = logging.getLogger("indextts.gpt.transformers_modeling_utils")
    assert sum(isinstance(f, sidecar._DropGenerationBanner) for f in vendor.filters) == 1
