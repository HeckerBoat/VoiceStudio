"""M5-TTS — ASLP-lab's 50M language-model TTS, absorbed from AbsorbedFunc/M5-TTS.

The upstream project ships a reusable inference API (``space/m5_infer.py``) plus
the model weights and the Qwen3-TTS speech codec inside its own tree. VoiceStudio
drives that same API in-process, so no FastAPI sidecar or download step is
needed: ``AbsorbedFunc/M5-TTS`` is read from the project-relative path and never
copied to the C drive.

Weights policy (project rule): never download models from code. When a piece is
missing, the availability probe prints the Hugging Face / ModelScope links to the
terminal once per process and the engine stays unavailable.
"""

from __future__ import annotations

import logging
import os
import sys
from pathlib import Path

from services.tts_backend import TTSBackend, TTSInputError

logger = logging.getLogger("omnivoice.engines.m5_tts")

_REPO_ROOT = Path(__file__).resolve().parents[3]
DEFAULT_ROOT = _REPO_ROOT / "AbsorbedFunc" / "M5-TTS"
DEFAULT_SPACE_DIR = DEFAULT_ROOT / "space"

MODEL_REPO = "ASLP-lab/M5-TTS"
CODEC_REPO = "Qwen/Qwen3-TTS-12Hz-1.7B-Base"
MODEL_URL = f"https://huggingface.co/{MODEL_REPO}"
MODEL_MIRROR_URL = f"https://modelscope.cn/models/{MODEL_REPO}"
CODEC_URL = f"https://huggingface.co/{CODEC_REPO}"
CODEC_MIRROR_URL = f"https://modelscope.cn/models/{CODEC_REPO}"

# Languages the checkpoint declares (M5-TTS MODEL_LANGUAGES).
LANGUAGES = ["zh", "yue", "wu", "en", "de", "fr", "ja", "ko"]

# One terminal notice per process: the availability probe runs on every engine
# list request, and repeating the fetch instructions would flood the log.
_missing_notice_printed = False


def space_dir() -> Path:
    """Directory holding ``m5_infer.py``, ``grpo_m5/`` and ``model/``."""
    raw = os.environ.get("OMNIVOICE_M5_TTS_DIR", "").strip()
    return Path(raw).expanduser() if raw else DEFAULT_SPACE_DIR


def checkpoint_path() -> Path:
    raw = os.environ.get("OMNIVOICE_M5_TTS_MODEL", "").strip()
    if raw:
        path = Path(raw).expanduser()
        return path / "model.safetensors" if path.is_dir() else path
    return space_dir() / "model" / "model.safetensors"


def codec_path() -> Path | None:
    """The Qwen3-TTS speech-tokenizer directory.

    Defaults to the project-local Hugging Face cache shipped with the absorbed
    runtime (never ``~/.cache``), resolving the snapshot hash dynamically.
    """
    raw = os.environ.get("OMNIVOICE_M5_TTS_CODEC", "").strip()
    if raw:
        return Path(raw).expanduser()
    snapshots = DEFAULT_ROOT / "hf_cache" / "hub" / f"models--Qwen--Qwen3-TTS-12Hz-1.7B-Base" / "snapshots"
    if not snapshots.is_dir():
        return None
    for snapshot in sorted(snapshots.iterdir(), reverse=True):
        tokenizer = snapshot / "speech_tokenizer"
        if tokenizer.is_dir():
            return tokenizer
    return None


def _notice_missing(detail: str) -> None:
    global _missing_notice_printed
    if _missing_notice_printed:
        return
    _missing_notice_printed = True
    message = (
        "M5-TTS assets are incomplete (%s). Download them manually "
        "(VPN may be required) — VoiceStudio never downloads models from code:\n"
        "  Model : %s\n"
        "  Mirror: %s\n"
        "  Codec : %s\n"
        "  Mirror: %s\n"
        "Place the checkpoint at %s and the codec at "
        "AbsorbedFunc/M5-TTS/hf_cache/hub/models--Qwen--Qwen3-TTS-12Hz-1.7B-Base/"
        "snapshots/<hash>/speech_tokenizer, or set OMNIVOICE_M5_TTS_DIR / "
        "OMNIVOICE_M5_TTS_MODEL / OMNIVOICE_M5_TTS_CODEC."
    ) % (
        detail,
        MODEL_URL,
        MODEL_MIRROR_URL,
        CODEC_URL,
        CODEC_MIRROR_URL,
        checkpoint_path(),
    )
    logger.warning(message)
    print(message, flush=True)


class M5TTSBackend(TTSBackend):
    """M5-TTS zero-shot cloning through the upstream ``m5_infer`` API."""

    id = "m5-tts"
    display_name = "M5-TTS (ASLP, 50M, zero-shot clone)"

    # Cloning needs a reference clip; the checkpoint has no preset voices and
    # no text-driven voice design.
    supports_cloning = True
    supports_voice_design = False
    requires_ref_audio = True
    gpu_compat = ("cuda", "cpu")

    def __init__(self):
        self._model = None
        self._device: str | None = None

    @classmethod
    def is_available(cls) -> tuple[bool, str]:
        import importlib.util

        if importlib.util.find_spec("qwen_tts") is None:
            return False, (
                "qwen-tts not installed. Install with: "
                "uv pip install qwen-tts==0.0.3 transformers==4.57.3 accelerate soundfile"
            )
        if importlib.util.find_spec("soundfile") is None:
            return False, (
                "soundfile not installed (required by the M5-TTS inference API). "
                "Install with: uv pip install soundfile"
            )
        if importlib.util.find_spec("torch") is None:
            return False, "PyTorch is not installed in this environment."

        space = space_dir()
        if not (space / "m5_infer.py").is_file() or not (space / "grpo_m5").is_dir():
            _notice_missing(f"runtime not found under {space}")
            return False, (
                f"M5-TTS runtime missing at {space}. Expected m5_infer.py and "
                "grpo_m5/. Set OMNIVOICE_M5_TTS_DIR to the absorbed space directory."
            )

        checkpoint = checkpoint_path()
        if not checkpoint.is_file():
            _notice_missing(f"checkpoint not found at {checkpoint}")
            return False, (
                f"M5-TTS weights missing at {checkpoint}. Download {MODEL_URL} "
                f"(mirror: {MODEL_MIRROR_URL}) and place model.safetensors there, "
                "or set OMNIVOICE_M5_TTS_MODEL."
            )

        codec = codec_path()
        if codec is None or not codec.is_dir():
            _notice_missing(f"speech codec not found ({codec or 'no snapshot'})")
            return False, (
                f"M5-TTS speech codec missing. Download {CODEC_URL} "
                f"(mirror: {CODEC_MIRROR_URL}) and point OMNIVOICE_M5_TTS_CODEC "
                "at its speech_tokenizer directory."
            )
        return True, "ready"

    @property
    def sample_rate(self) -> int:
        model = self._model
        rate = getattr(getattr(model, "generator", None), "sample_rate", None)
        return int(rate) if rate else 24000

    @property
    def supported_languages(self) -> list[str]:
        return list(LANGUAGES)

    def _ensure_loaded(self) -> None:
        """Load (once) the checkpoint + codec on the best local device."""
        if self._model is not None:
            return

        import torch

        space = space_dir()
        if str(space) not in sys.path:
            sys.path.insert(0, str(space))
        from m5_infer import M5TTS  # noqa: WPS433 — lazy: pulls the LM runtime

        codec = codec_path()
        if codec is None:
            raise TTSInputError("M5-TTS speech codec is not available.")
        device = "cuda:0" if torch.cuda.is_available() else "cpu"
        logger.info("Loading M5-TTS checkpoint %s (device=%s)", checkpoint_path(), device)
        self._model = M5TTS(
            str(checkpoint_path()),
            str(codec),
            device=device,
            runtime_root=str(space),
        )
        self._device = device

    def generate(
        self,
        text: str,
        *,
        ref_audio: str | None = None,
        ref_text: str | None = None,
        instruct: str | None = None,
        language: str | None = None,
        duration: float | None = None,
        description: str | None = None,
        num_step: int = 16,
        guidance_scale: float = 2.0,
        speed: float = 1.0,
        **extras,
    ):
        self._check_language(language)
        if not text or not text.strip():
            raise TTSInputError("M5-TTS: cannot synthesize empty text.")
        if not ref_audio or not os.path.isfile(ref_audio):
            raise TTSInputError(
                "M5-TTS clones a voice and needs a reference clip; "
                "create or select a voice profile first."
            )

        import numpy as np
        import torch

        self._ensure_loaded()
        from m5_infer import GenerationOptions

        code = self._normalize_language_code(language)
        lang = code if code in LANGUAGES else "zh"
        try:
            seed = int(extras.get("seed") or 42)
        except (TypeError, ValueError):
            seed = 42
        options = GenerationOptions(seed=seed)

        # WeTextProcessing is optional upstream; the absorbed tree only ships the
        # lightweight frontend, so normalization stays native.
        result = self._model.synthesize(
            text,
            ref_audio,
            ref_text or "",
            language=lang,
            tn="none",
            options=options,
        )
        samples = np.asarray(result["audio"], dtype=np.float32)
        wav = torch.from_numpy(samples).float()
        if wav.ndim == 1:
            wav = wav.unsqueeze(0)
        elif wav.ndim == 2 and wav.shape[0] > 1:
            wav = wav.mean(dim=0, keepdim=True)
        return wav
