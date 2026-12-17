"""Regression tests for the mid-audio long-silence bug (.trae/rules/bug.md).

Audio rendered in sentence chunks carries each engine's own lead-in and a
trailing tail of near-silence. Concatenating the raw chunks stacks that padding
at every sentence boundary — a run of a few such tails produces a multi-second
mid-audio stall users hear as a playback pause. The fix trims each chunk's
edge silence before joining (``concat_with_edge_trim``), which is now used by
every multi-chunk synthesis path.
"""
import numpy as np
import torch


def _max_internal_silence_ms(wav, sample_rate, threshold_db: float = -40.0) -> float:
    """Longest *internal* silent run (excluding leading/trailing file edges)."""
    a = wav.detach().cpu()
    if a.dim() > 1:
        a = a.reshape(-1, a.shape[-1]).amax(dim=0)
    a = a.numpy()
    threshold = 10 ** (threshold_db / 20.0)
    silent = np.abs(a) < threshold
    runs = []
    start = None
    for i, is_silent in enumerate(silent):
        if is_silent and start is None:
            start = i
        elif not is_silent and start is not None:
            runs.append((start, i))
            start = None
    if start is not None:
        runs.append((start, len(silent)))
    internal = [(s, e) for s, e in runs if s != 0 and e != len(silent)]
    if not internal:
        return 0.0
    return max(e - s for s, e in internal) / sample_rate * 1000.0


def test_concat_with_edge_trim_eliminates_long_mid_audio_silence():
    from services.chunked_tts import concat_with_edge_trim, concatenate_audio_chunks

    sr = 1000
    # Two engine renders: 0.5 s of speech each, separated by 4 s of engine
    # padding (tail on chunk 1 + lead-in on chunk 2).
    chunk1 = torch.cat([torch.full((1, 500), 0.5), torch.zeros(1, 4000)], dim=1)
    chunk2 = torch.cat([torch.zeros(1, 4000), torch.full((1, 500), 0.5)], dim=1)

    # Raw join reproduces the reported bug: ~8 s of mid-audio silence.
    raw = concatenate_audio_chunks([chunk1, chunk2], sr, crossfade_ms=0)
    assert _max_internal_silence_ms(raw, sr) > 3000

    # Trimmed join keeps only ~40 ms of edge context per side.
    fixed = concat_with_edge_trim([chunk1, chunk2], sr, crossfade_ms=0)
    assert _max_internal_silence_ms(fixed, sr) < 300


def test_run_backend_inference_joins_chunks_without_long_silence(monkeypatch):
    """End-to-end: a model that pads every render with a 3.5 s silent tail must
    not produce a multi-second gap between two sentences."""
    from services import chunked_tts
    from api.routers.generation import _run_backend_inference

    monkeypatch.setattr(chunked_tts, "split_text_into_chunks",
                        lambda text, *a, **kw: ["First sentence.", "Second sentence."])

    sr = 16000
    tail_samples = int(3.5 * sr)  # 3.5 s trailing silence per render

    class PaddedEngine:
        sample_rate = sr
        applies_own_mastering = True

        def generate(self, text, **kwargs):
            return torch.cat([torch.full((1, sr), 0.5), torch.zeros(1, tail_samples)], dim=1)

    audio_out = _run_backend_inference(
        PaddedEngine(), "First sentence. Second sentence.",
        "English", None, None, None, None, 32, 2, 1, True, True,
        42, "raw", max_chunk_chars=30, crossfade_ms=0,
    )

    # Without the fix the two 3.5 s tails would stack into a ~7 s mid-file gap.
    assert _max_internal_silence_ms(audio_out, sr) < 500
