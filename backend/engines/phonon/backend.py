"""Phonon — Gradium's on-device TTS runtime, absorbed from AbsorbedFunc.

The upstream Godot addon wraps the Rust ``ptts`` runtime. VoiceStudio talks to
the same runtime through its Python bindings (the ``ptts`` PyPI wheel), so no
Godot process, Rust toolchain, or network call is needed at synthesis time.

Weights policy (project rule): never download models from code. The engine only
loads a LOCAL checkpoint directory (``weights/phonon-31m-en`` by default, or
``OMNIVOICE_PHONON_MODEL``); when it is missing, the availability probe prints
the Hugging Face + ModelScope links to the terminal so the user can fetch it
behind their own VPN.
"""

from __future__ import annotations

import logging
import os
from pathlib import Path

from services.tts_backend import TTSBackend, TTSInputError

logger = logging.getLogger("omnivoice.engines.phonon")

#: Upstream default checkpoint. 31M params, English, 24 kHz. The 40M
#: checkpoints (fr/de/es/pt) are gated on Hugging Face; point
#: ``OMNIVOICE_PHONON_MODEL`` at a local copy to use one.
DEFAULT_MODEL = "gradium/phonon-31m-en"
HF_URL = f"https://huggingface.co/{DEFAULT_MODEL}"
MODELSCOPE_URL = f"https://modelscope.cn/models/{DEFAULT_MODEL}"

_REPO_ROOT = Path(__file__).resolve().parents[3]
DEFAULT_MODEL_DIR = _REPO_ROOT / "weights" / "phonon-31m-en"

# One terminal notice per process — the availability probe runs on every
# engine-list request, and repeating the download instructions would flood the
# launcher log.
_missing_notice_printed = False


def model_path() -> Path:
    """The local checkpoint directory this process should load."""
    raw = os.environ.get("OMNIVOICE_PHONON_MODEL", "").strip()
    if raw:
        return Path(raw).expanduser()
    return DEFAULT_MODEL_DIR


def _is_hub_ref(path: Path) -> bool:
    """True for an explicit ``hf://owner/name`` opt-in set by the user."""
    return str(path).startswith("hf://")


def _notice_missing_weights(path: Path) -> None:
    global _missing_notice_printed
    if _missing_notice_printed:
        return
    _missing_notice_printed = True
    message = (
        "Phonon weights not found at %s. Download the checkpoint manually "
        "(VPN may be required) — VoiceStudio never downloads models from code:\n"
        "  Hugging Face : %s\n"
        "  ModelScope   : %s\n"
        "Unpack it into %s (config.json, tokenizer.json, model.safetensors, "
        "default-voice.safetensors)."
    ) % (path, HF_URL, MODELSCOPE_URL, DEFAULT_MODEL_DIR)
    logger.warning(message)
    print(message, flush=True)


class PhononBackend(TTSBackend):
    """Gradium Phonon through the ``ptts`` Python bindings."""

    id = "phonon"
    display_name = "phonon-godot-TTS (Phonon 31m, Gradium, English)"

    # Fixed preset voices from the checkpoint / voice catalog; no reference
    # audio conditioning and no text-driven voice design.
    supports_cloning = False
    supports_voice_design = False
    # Pure CPU runtime (no torch); GPU acceleration is not exposed upstream.
    gpu_compat = ("cpu",)

    def __init__(self):
        self._model = None
        self._lang: str | None = None

    @classmethod
    def is_available(cls) -> tuple[bool, str]:
        try:
            import ptts  # noqa: F401
        except ImportError as exc:
            return False, (
                f"ptts not installed ({exc}). Install with: uv pip install ptts"
            )

        path = model_path()
        if _is_hub_ref(path):
            # Explicit user opt-in to a hub ref: the runtime may download it.
            return True, "ready"
        if not (path / "config.json").is_file():
            _notice_missing_weights(path)
            return False, (
                f"Phonon weights missing at {path}. Download {HF_URL} "
                f"(mirror: {MODELSCOPE_URL}) and place it there, or set "
                "OMNIVOICE_PHONON_MODEL to a local checkpoint directory."
            )
        return True, "ready"

    @property
    def sample_rate(self) -> int:
        model = self._model
        rate = getattr(model, "sample_rate", None)
        return int(rate) if rate else 24000

    @property
    def supported_languages(self) -> list[str]:
        # A custom checkpoint may be multilingual (the 40m fr/de/es/pt line),
        # so defer to the checkpoint itself instead of pinning "en".
        if os.environ.get("OMNIVOICE_PHONON_MODEL", "").strip():
            return ["multi"]
        return ["en"]

    def _lang_for(self, language: object) -> str:
        code = self._normalize_language_code(language)
        if code and code != "multi":
            return code
        return os.environ.get("OMNIVOICE_PHONON_LANG", "en").strip() or "en"

    def _ensure_loaded(self, language: object = None) -> None:
        """Load (or reload, when the normalization language changed) the model.

        ``ptts.TTS`` bakes the text-normalization language in at construction,
        so a per-request ``language`` that differs from the loaded one needs a
        fresh instance. Held in ``self._model`` so the base ``unload()`` frees
        it like every other in-process engine.
        """
        lang = self._lang_for(language)
        if self._model is not None and self._lang == lang:
            return
        import ptts

        path = model_path()
        logger.info("Loading Phonon checkpoint %s (lang=%s)", path, lang)
        self._model = ptts.TTS(str(path), lang=lang)
        self._lang = lang

    def generate(self, text: str, **kw):
        self._check_language(kw.get("language"))
        if not text or not text.strip():
            raise TTSInputError("Phonon: cannot synthesize empty text.")

        import numpy as np
        import torch

        self._ensure_loaded(kw.get("language"))

        kwargs: dict[str, object] = {}
        voice = kw.get("voice")
        if voice:
            kwargs["voice"] = str(voice)
        try:
            speed = float(kw.get("speed", 1.0) or 1.0)
        except (TypeError, ValueError):
            speed = 1.0
        if speed != 1.0:
            # Upstream's speaking-rate knob: negative delta = faster.
            delta = max(-0.5, min(0.5, (1.0 - speed) * 0.3))
            kwargs["conditions"] = {"duration_delta": delta}

        pcm = self._model.synth(text, **kwargs)
        wav = torch.from_numpy(np.asarray(pcm, dtype=np.float32)).float()
        if wav.ndim == 1:
            wav = wav.unsqueeze(0)
        elif wav.ndim == 2 and wav.shape[0] > 1:
            wav = wav.mean(dim=0, keepdim=True)
        return wav
