"""A lost accelerator context must not fail every chapter of a render.

Reported symptom: ``all 1 chapters failed to render — indextts2 sidecar
synthesize error: AcceleratorError: CUDA error: unknown error``. A kernel that
dies asynchronously leaves the CUDA context poisoned — the *first* failing call
is the one Python reports, and every later launch in that same process fails
with the same sentence. The IndexTTS sidecar used to treat a per-op error as
recoverable and stay alive, so every chapter of the book hit the same dead
context and the render ended with nothing produced.

The fix, in three parts:

1. the sidecar flags such a failure (``fatal: true``) and exits, so the next
   request gets a fresh process and a fresh context;
2. ``SubprocessBackend`` retires a sidecar that reported a fatal frame instead
   of dispatching to it again;
3. ``IndexTTS2Backend`` retries the request once on that fresh sidecar in full
   precision — the one launch setting known to fault like this on hardware
   that otherwise works (#2372).
"""
from __future__ import annotations

import importlib
import io
import json
import os
import pathlib
import struct
import sys

import pytest
import torch

from engines.indextts import bootstrap as indextts_bootstrap
from services.subprocess_backend import SubprocessBackend
from services.tts_backend import IndexTTS2Backend


REPO_ROOT = pathlib.Path(__file__).resolve().parents[1]
MOCK_SIDECAR = REPO_ROOT / "tests" / "fixtures" / "mock_indextts_sidecar.py"

REPORTED_ERROR = (
    "AcceleratorError: CUDA error: unknown error CUDA kernel errors might be "
    "asynchronously reported at some other API call, so the stacktrace below "
    "might be incorrect."
)


def _load_sidecar(name: str):
    """The real sidecar script, loaded by path (stdlib-only at import time)."""
    path = REPO_ROOT / "backend" / "engines" / "indextts" / "main.py"
    spec = importlib.util.spec_from_file_location(name, path)
    mod = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = mod
    spec.loader.exec_module(mod)
    return mod


@pytest.fixture
def sidecar():
    return _load_sidecar("_indextts_fault_classifier_under_test")


@pytest.fixture
def backend(monkeypatch):
    """An IndexTTS2Backend driving the mock sidecar under this interpreter."""
    indextts_bootstrap.invalidate()
    monkeypatch.setattr(
        IndexTTS2Backend, "venv_python",
        classmethod(lambda cls: pathlib.Path(sys.executable)),
    )
    monkeypatch.setattr(
        IndexTTS2Backend, "sidecar_script",
        classmethod(lambda cls: MOCK_SIDECAR),
    )
    monkeypatch.setattr(
        IndexTTS2Backend, "is_available",
        classmethod(lambda cls: (True, "ok (mocked)")),
    )
    inst = IndexTTS2Backend()
    yield inst
    try:
        inst.shutdown()
    except Exception:
        pass
    indextts_bootstrap.invalidate()


# ── the classifier: what counts as a dead context ─────────────────────────


@pytest.mark.parametrize("reason", [
    REPORTED_ERROR,
    "RuntimeError: CUDA error: device-side assert triggered",
    "cudaErrorIllegalAddress: an illegal memory access was encountered",
    "CUDA error: unspecified launch failure",
    "HIP error: hipErrorIllegalAddress",
    "CUDA error: the launch timed out and was terminated",
])
def test_a_lost_context_is_recognised(sidecar, reason):
    from core.failure import is_accelerator_context_fault

    assert sidecar._is_fatal_accelerator_error(RuntimeError(reason)) is True
    assert is_accelerator_context_fault(reason) is True


@pytest.mark.parametrize("reason", [
    # An OOM leaves the context usable once caches are dropped.
    "torch.OutOfMemoryError: CUDA out of memory. Tried to allocate 2.00 GiB",
    "RuntimeError: CUDA error: out of memory",
    # A build/arch mismatch fails the first launch forever — its own terminal
    # class, and retrying it would only pay for another model load.
    "RuntimeError: CUDA error: no kernel image is available for execution on the device",
    # Ordinary engine failures must keep their existing handling.
    "ValueError: nothing speakable in '   '",
])
def test_recoverable_neighbours_are_not_fatal(sidecar, reason):
    from core.failure import is_accelerator_context_fault

    assert sidecar._is_fatal_accelerator_error(RuntimeError(reason)) is False
    assert is_accelerator_context_fault(reason) is False


def test_the_evidence_is_found_through_the_cause_chain(sidecar):
    """torch raises its own wrapper with the CUDA RuntimeError as the cause."""
    from core.failure import is_accelerator_context_fault

    inner = RuntimeError("CUDA error: an illegal memory access was encountered")
    outer = RuntimeError(f"indextts2 sidecar synthesize error: {inner}")
    outer.__cause__ = inner

    assert sidecar._is_fatal_accelerator_error(outer) is True
    assert is_accelerator_context_fault(outer) is True


def test_the_sidecar_and_the_parent_agree_on_every_signature(sidecar):
    """The sidecar cannot import parent code (separate venv), so the two lists
    are duplicated — this is what stops them drifting apart (#2372's pattern)."""
    from core import failure

    assert set(sidecar._FATAL_ACCELERATOR_SIGNATURES) == set(
        failure._ACCELERATOR_CONTEXT_FAULT_SIGNATURES
    )


# ── the sidecar stops serving a poisoned context ──────────────────────────


def _frame(obj) -> bytes:
    body = json.dumps(obj).encode("utf-8")
    return struct.pack("!I", len(body)) + body


def _run_main_with_stdin(mod, monkeypatch, stdin):
    """Run the sidecar's dispatch loop over a fake stdin/stdout pair.

    ``main()`` duplicates fd 1 to keep the frame stream clean, so the fd calls
    are stubbed and ``_send`` is expected to be monkeypatched by the caller.
    """
    monkeypatch.setattr(sys, "stdin", type("S", (), {"buffer": stdin})())
    monkeypatch.setattr(os, "dup", lambda fd: fd)
    monkeypatch.setattr(os, "dup2", lambda a, b: None)
    monkeypatch.setattr(os, "fdopen", lambda fd, mode: io.BytesIO())
    return mod.main()


def test_the_sidecar_flags_a_lost_context_and_exits(monkeypatch):
    """Fail-before: a plain error frame went out and the doomed process stayed
    alive to fail every remaining chapter."""
    mod = _load_sidecar("_indextts_fault_loop_under_test")
    frames: list[dict] = []

    monkeypatch.setattr(mod, "_send", lambda _stream, obj: frames.append(obj))

    def _boom(_msg, _stdout):
        raise RuntimeError(REPORTED_ERROR)

    monkeypatch.setattr(mod, "_handle_synthesize", _boom)

    code = _run_main_with_stdin(
        mod, monkeypatch, io.BytesIO(_frame({"op": "synthesize", "text": "hello"})),
    )

    assert code == 1, "a dead accelerator context must not keep the sidecar alive"
    errors = [f for f in frames if f.get("op") == "error"]
    assert len(errors) == 1
    assert errors[0]["fatal"] is True
    assert errors[0]["fatal_reason"] == "accelerator_context_lost"
    assert "unknown error" in errors[0]["message"]


def test_an_ordinary_op_error_keeps_the_sidecar_alive(monkeypatch):
    """The per-op recovery contract must survive: a bad input is not a fault."""
    mod = _load_sidecar("_indextts_fault_loop_keepalive_under_test")
    frames: list[dict] = []

    monkeypatch.setattr(mod, "_send", lambda _stream, obj: frames.append(obj))

    def _boom(_msg, _stdout):
        raise ValueError("nothing speakable")

    monkeypatch.setattr(mod, "_handle_synthesize", _boom)

    code = _run_main_with_stdin(
        mod, monkeypatch, io.BytesIO(_frame({"op": "synthesize", "text": "  "})),
    )

    assert code == 0, "the loop must end on EOF, not exit for an ordinary error"
    errors = [f for f in frames if f.get("op") == "error"]
    assert len(errors) == 1
    assert not errors[0].get("fatal")


# ── the parent never reuses a fatal sidecar ───────────────────────────────


def test_the_parent_retires_a_sidecar_that_reported_a_lost_context(backend):
    """Fail-before: an error frame left the doomed process in place.

    The mock keeps running after its fatal frame (what a sidecar wedged in a
    driver call does), so only the parent's own reap can end it — a child that
    exits on its own would prove nothing.
    """
    with pytest.raises(RuntimeError, match="sidecar synthesize error"):
        # The base implementation, so no precision-fallback retry masks the
        # reaping this test is about.
        SubprocessBackend.generate(
            backend, "__cuda_fault__ __wedged__ hello", ref_audio="/tmp/ref.wav",
        )

    proc = backend._proc
    assert proc is not None and proc.poll() is not None, (
        "a sidecar that lost its accelerator context must be killed, not reused"
    )


def test_an_unflagged_cuda_error_frame_also_retires_the_sidecar(backend):
    """Every subprocess engine benefits, not just the one that self-reports.

    The other sidecars (pockettts, cosyvoice, dots, moss, voxcpm, ASR) keep
    CUDA's own sentence in their error frames without knowing what it means, so
    the parent has to recognise it too — otherwise the same cascade survives for
    every engine but IndexTTS.
    """
    with pytest.raises(RuntimeError, match="sidecar synthesize error"):
        SubprocessBackend.generate(
            backend,
            "__cuda_fault__ __unflagged__ __wedged__",
            ref_audio="/tmp/ref.wav",
        )

    proc = backend._proc
    assert proc is not None and proc.poll() is not None, (
        "a CUDA context fault reported without a fatal flag must still retire "
        "the sidecar"
    )


# ── the retry that keeps a render alive ───────────────────────────────────


def test_a_lost_context_is_retried_once_in_full_precision(backend, monkeypatch):
    """One transient kernel fault must not fail the chapter: the retry gets a
    fresh sidecar, launched with ``OMNIVOICE_INDEXTTS_FP16=0``."""
    monkeypatch.delenv("OMNIVOICE_INDEXTTS_FP16", raising=False)
    assert backend._sidecar_env_overrides() == {}

    audio = backend.generate("__cuda_fault__ hello there", ref_audio="/tmp/ref.wav")

    assert isinstance(audio, torch.Tensor)
    assert audio.shape == (1, 24000)
    # The mock only serves audio in full precision, so reaching this point
    # proves the override reached the new process.
    assert backend._force_fp32 is True
    assert backend._sidecar_env_overrides() == {"OMNIVOICE_INDEXTTS_FP16": "0"}

    # Later chapters of the same job spawn fp32 directly — no second fault.
    again = backend.generate("__cuda_fault__ second chapter", ref_audio="/tmp/ref.wav")
    assert again.shape == (1, 24000)


def test_an_ordinary_engine_error_is_not_retried(monkeypatch):
    """Only a lost context earns a retry that reloads the model."""
    calls: list[str] = []

    def _fail(self, text, **kw):
        calls.append(text)
        raise RuntimeError(
            "indextts2 sidecar synthesize error: ValueError: nothing speakable"
        )

    monkeypatch.setattr(SubprocessBackend, "generate", _fail)
    inst = IndexTTS2Backend()
    with pytest.raises(RuntimeError, match="nothing speakable"):
        inst.generate("   ", ref_audio="/tmp/ref.wav")

    assert len(calls) == 1
    assert inst._force_fp32 is False


def test_a_persistent_lost_context_is_not_retried_forever(monkeypatch):
    calls: list[str] = []

    def _fail(self, text, **kw):
        calls.append(text)
        raise RuntimeError(f"indextts2 sidecar synthesize error: {REPORTED_ERROR}")

    monkeypatch.setattr(SubprocessBackend, "generate", _fail)
    inst = IndexTTS2Backend()
    with pytest.raises(RuntimeError, match="sidecar synthesize error"):
        inst.generate("hello", ref_audio="/tmp/ref.wav")

    assert len(calls) == 2, "exactly one retry — a persistent fault must surface"
    assert inst._force_fp32 is True
