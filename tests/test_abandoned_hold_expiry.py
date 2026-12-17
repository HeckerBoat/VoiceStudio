"""An abandoned hold that never lifts auto-clears after ABANDONED_HOLD_CAP_S.

Python cannot kill an abandoned worker thread, so the drain gate held retries
until the zombie finished on its own — forever, when the job wedged, leaving a
manual Flush caches as the only escape (#730/#1190). A zombie has already
overrun its compute budget, so past the cap the hold now drops itself with
flush semantics (gate cleared, GPU pool rebuilt) and a retry proceeds.

Pinned here:
  * a zombie past the cap no longer refuses the retry, and the pool is reset
    exactly like the manual flush;
  * a recent zombie still holds the gate, and the busy notice names the
    auto-clear;
  * cap = 0 restores the hold-forever behaviour;
  * a zombie that finished on its own is never counted as stale.
"""
from __future__ import annotations

import asyncio
import importlib
import threading
import time
from concurrent.futures import Future, ThreadPoolExecutor

import pytest


@pytest.fixture
def mm(monkeypatch):
    mod = importlib.import_module("services.model_manager")
    monkeypatch.setattr(mod, "MODEL_LOAD_EXTRA_TIMEOUT_S", 2.0)
    monkeypatch.setattr(mod, "GENERATE_PROGRESS_GRACE_S", 1.0)
    monkeypatch.setattr(mod, "ABANDONED_AUTO_RELIEF_DELAY_S", 0.2)
    mod._MODEL_LOAD_ACTIVITY.clear()
    mod._ABANDONED_DRAINS.clear()
    yield mod
    mod._ABANDONED_DRAINS.clear()
    mod._MODEL_LOAD_ACTIVITY.clear()


@pytest.fixture
def pool():
    ex = ThreadPoolExecutor(max_workers=1, thread_name_prefix="test-hold-expiry")
    yield ex
    ex.shutdown(wait=False)


def _register_zombie(mm, age_s: float) -> Future:
    """A never-completing abandoned job, backdated ``age_s`` into the past.

    Uses a bare Future instead of a real worker thread: the pin is about the
    gate's clock, and a real thread would either finish (draining the gate on
    its own, untestable) or wedge the pool worker (slow).
    """
    fut = Future()
    mm._register_abandoned_drain(fut)
    assert mm._ABANDONED_DRAINS[fut] <= time.monotonic()
    mm._ABANDONED_DRAINS[fut] -= age_s
    return fut


@pytest.mark.asyncio
async def test_a_hold_past_the_cap_auto_clears_like_a_flush(mm, pool, monkeypatch):
    """Fail-before/pass-after: a zombie older than the cap held retries
    forever; now the gate drops itself and the pool is reset."""
    monkeypatch.setattr(mm, "ABANDONED_HOLD_CAP_S", 0.1)
    monkeypatch.setattr(mm, "ABANDONED_DRAIN_GRACE_S", 0.4)
    resets: list[str] = []

    class _StubPool:
        def reset(self):
            resets.append("reset")

    monkeypatch.setattr(mm, "_get_gpu_pool", lambda: _StubPool())
    _register_zombie(mm, age_s=0.5)
    assert mm.abandoned_jobs_draining() == 1

    result = await mm.run_on_gpu_pool_guarded(
        lambda: 42, what="Retry", timeout=30.0, executor=pool,
    )
    assert result == 42
    assert mm.abandoned_jobs_draining() == 0
    assert resets == ["reset"]  # the automatic equivalent of Flush caches


@pytest.mark.asyncio
async def test_a_recent_zombie_still_holds_the_gate_and_names_the_auto_clear(
    mm, pool, monkeypatch,
):
    monkeypatch.setattr(mm, "ABANDONED_HOLD_CAP_S", 3600.0)
    monkeypatch.setattr(mm, "ABANDONED_DRAIN_GRACE_S", 0.4)
    resets: list[str] = []
    monkeypatch.setattr(
        mm, "_get_gpu_pool", lambda: type("P", (), {"reset": lambda self: resets.append(1)})(),
    )

    _register_zombie(mm, age_s=0.0)

    with pytest.raises(mm.GpuPoolBusyError) as excinfo:
        await mm.run_on_gpu_pool_guarded(
            lambda: 42, what="Retry", timeout=30.0, executor=pool,
        )
    assert "clears by itself after 60 minutes" in str(excinfo.value)
    assert resets == []
    assert mm.abandoned_jobs_draining() == 1


@pytest.mark.asyncio
async def test_zero_cap_restores_the_hold_forever_behaviour(mm, pool, monkeypatch):
    monkeypatch.setattr(mm, "ABANDONED_HOLD_CAP_S", 0.0)
    monkeypatch.setattr(mm, "ABANDONED_DRAIN_GRACE_S", 0.4)

    _register_zombie(mm, age_s=3600.0)

    with pytest.raises(mm.GpuPoolBusyError):
        await mm.run_on_gpu_pool_guarded(
            lambda: 42, what="Retry", timeout=30.0, executor=pool,
        )
    assert mm.abandoned_jobs_draining() == 1


@pytest.mark.asyncio
async def test_a_finished_zombie_is_dropped_on_sight_not_counted_stale(mm, monkeypatch):
    """A done future lingering in the registry is cleaned by the sweep, and a
    zombie that finished on its own never trips the cap (its done callback
    already removed it)."""
    monkeypatch.setattr(mm, "ABANDONED_HOLD_CAP_S", 0.1)

    fut = Future()
    fut.set_result("drained")
    mm._ABANDONED_DRAINS[fut] = time.monotonic() - 3600.0

    assert mm._expire_stale_abandoned_drains() == 0
    assert mm.abandoned_jobs_draining() == 0
