"""A retry after an abandoned GPU job drain-waits instead of competing.

Python cannot kill a worker thread abandoned mid-execution: it keeps running
and holding the device until it finishes on its own (#730/#1190). Before this
fix a retry submitted right after the abandonment started immediately and
competed with the zombie for the device — one slow job cascaded into a whole
failed batch. Now new GPU-pool jobs wait a bounded grace for the zombie to
drain, and are refused with a retryable busy error (nothing started, nothing
lost) if it is still running.

Pinned here:
  * a retry is refused with GpuPoolBusyError while the zombie still runs;
  * a retry succeeds once the zombie drains within the grace window;
  * the drain registry cleans itself up when the zombie thread exits;
  * an abandonment schedules the one-shot automatic VRAM relief (the safe,
    bystander-only half of "Flush caches / Unload the resident model")
    while the competition gate itself stays up.
"""
from __future__ import annotations

import asyncio
import importlib
import threading
import time
from concurrent.futures import ThreadPoolExecutor

import pytest
import torch


@pytest.fixture
def mm(monkeypatch):
    mod = importlib.import_module("services.model_manager")
    monkeypatch.setattr(mod, "MODEL_LOAD_EXTRA_TIMEOUT_S", 2.0)
    monkeypatch.setattr(mod, "GENERATE_PROGRESS_GRACE_S", 1.0)
    # Short relief delay: the one-shot relief fires during abandon tests but
    # must never touch the real lifecycle — stub it and record the calls.
    monkeypatch.setattr(mod, "ABANDONED_AUTO_RELIEF_DELAY_S", 0.2)
    import services.model_lifecycle as ml

    relief_calls: list[str] = []

    async def _stub_unload_all():
        relief_calls.append("unload")
        return {"unloaded_all": True, "results": {}}

    monkeypatch.setattr(ml, "unload_all", _stub_unload_all)
    monkeypatch.setattr(mod, "_auto_relief_calls", relief_calls, raising=False)
    mod._MODEL_LOAD_ACTIVITY.clear()
    mod._ABANDONED_DRAINS.clear()
    yield mod
    # Drop the drain registry first: a relief task still sleeping re-checks
    # it when it wakes and then no-ops instead of unloading anything.
    mod._ABANDONED_DRAINS.clear()
    mod._MODEL_LOAD_ACTIVITY.clear()


@pytest.fixture
def release():
    ev = threading.Event()
    yield ev
    ev.set()


@pytest.fixture
def pool(release):
    ex = ThreadPoolExecutor(max_workers=1, thread_name_prefix="test-drain")
    yield ex
    release.set()
    ex.shutdown(wait=True)


async def _abandon_a_running_job(mm, pool, release, picked):
    """Submit a job, let it start, then make its caller go away."""

    def job():
        picked.set()
        release.wait(10)
        return torch.zeros(1)

    task = asyncio.ensure_future(
        mm.run_on_gpu_pool_guarded(
            job, what="Abandoned job", timeout=30.0, executor=pool,
        )
    )
    await asyncio.get_running_loop().run_in_executor(None, picked.wait, 5)
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task


@pytest.mark.asyncio
async def test_a_retry_is_refused_while_the_zombie_still_holds_the_device(
    mm, pool, release, monkeypatch,
):
    """Fail-before/pass-after: the retry used to start immediately."""
    monkeypatch.setattr(mm, "ABANDONED_DRAIN_GRACE_S", 0.4)

    picked = threading.Event()
    await _abandon_a_running_job(mm, pool, release, picked)
    assert mm.abandoned_jobs_draining() == 1

    with pytest.raises(mm.GpuPoolBusyError) as excinfo:
        await mm.run_on_gpu_pool_guarded(
            lambda: torch.zeros(4), what="Retry", timeout=30.0, executor=pool,
        )
    assert excinfo.value.retry_after > 0
    assert "compete" in str(excinfo.value)

    release.set()
    await asyncio.sleep(0.3)
    assert mm.abandoned_jobs_draining() == 0


@pytest.mark.asyncio
async def test_a_retry_succeeds_once_the_zombie_drains_within_the_grace(
    mm, pool, release, monkeypatch,
):
    monkeypatch.setattr(mm, "ABANDONED_DRAIN_GRACE_S", 5.0)

    picked = threading.Event()
    await _abandon_a_running_job(mm, pool, release, picked)
    assert mm.abandoned_jobs_draining() == 1

    release.set()  # the zombie finishes on its own
    t0 = time.monotonic()
    result = await mm.run_on_gpu_pool_guarded(
        lambda: torch.zeros(4), what="Retry", timeout=30.0, executor=pool,
    )
    assert result.shape[-1] == 4
    assert time.monotonic() - t0 < 5.0
    assert mm.abandoned_jobs_draining() == 0


@pytest.mark.asyncio
async def test_the_drain_registry_clears_itself_when_the_zombie_exits(
    mm, pool, release, monkeypatch,
):
    monkeypatch.setattr(mm, "ABANDONED_DRAIN_GRACE_S", 0.4)

    picked = threading.Event()
    await _abandon_a_running_job(mm, pool, release, picked)
    assert mm.abandoned_jobs_draining() == 1

    release.set()
    await asyncio.sleep(0.3)
    assert mm.abandoned_jobs_draining() == 0


@pytest.mark.asyncio
async def test_flush_force_clears_the_gate_so_a_retry_can_start_without_restart(
    mm, pool, release, monkeypatch,
):
    """Fail-before/pass-after: the only documented way out of a never-
    finishing abandoned job used to be restarting the backend; the
    user-triggered Flush action now clears the drain gate itself (#730)."""
    monkeypatch.setattr(mm, "ABANDONED_DRAIN_GRACE_S", 0.4)

    resets: list[str] = []

    class _StubPool:
        def reset(self):
            resets.append("reset")

    monkeypatch.setattr(mm, "_get_gpu_pool", lambda: _StubPool())

    picked = threading.Event()
    await _abandon_a_running_job(mm, pool, release, picked)
    assert mm.abandoned_jobs_draining() == 1
    # Sanity: a retry before the flush is still refused.
    with pytest.raises(mm.GpuPoolBusyError):
        await mm.run_on_gpu_pool_guarded(
            lambda: torch.zeros(4), what="Retry", timeout=30.0, executor=pool,
        )

    cleared = mm.force_clear_abandoned_jobs()
    assert cleared == 1
    assert mm.abandoned_jobs_draining() == 0
    assert resets == ["reset"]

    result = await mm.run_on_gpu_pool_guarded(
        lambda: torch.zeros(4), what="Retry after flush",
        timeout=30.0, executor=pool,
    )
    assert result.shape[-1] == 4


@pytest.mark.asyncio
async def test_abandon_automatically_relieves_vram_while_the_zombie_runs(
    mm, pool, release, monkeypatch,
):
    """Fail-before/pass-after: the durable fix for a VRAM-starved zombie —
    unload bystander resident models so the job stops contending for memory —
    used to be a manual Flush step the error copy asked the user to perform;
    it now runs by itself shortly after the abandonment, while the drain gate
    still holds back competing retries (#730/#1190)."""
    monkeypatch.setattr(mm, "ABANDONED_DRAIN_GRACE_S", 0.4)

    picked = threading.Event()
    await _abandon_a_running_job(mm, pool, release, picked)
    assert mm.abandoned_jobs_draining() == 1

    await asyncio.sleep(0.4)
    assert mm._auto_relief_calls == ["unload"]  # relief ran exactly once

    # Protection is not weakened: a retry is still refused while the zombie runs.
    with pytest.raises(mm.GpuPoolBusyError):
        await mm.run_on_gpu_pool_guarded(
            lambda: torch.zeros(4), what="Retry", timeout=30.0, executor=pool,
        )


@pytest.mark.asyncio
async def test_auto_relief_skipped_when_the_zombie_drains_before_the_delay(
    mm, pool, release, monkeypatch,
):
    """If the zombie finishes on its own within the relief delay, no resident
    model is unloaded — the relief only fires for a zombie that is actually
    still holding the device."""
    picked = threading.Event()
    await _abandon_a_running_job(mm, pool, release, picked)
    release.set()  # the zombie drains before the delay elapses
    await asyncio.sleep(0.4)
    assert mm._auto_relief_calls == []


@pytest.mark.asyncio
async def test_flush_memory_endpoint_reports_and_clears_abandoned_jobs(
    mm, monkeypatch,
):
    """The /system/flush-memory endpoint wires the force-clear through and
    reports how many abandoned jobs it released."""
    from concurrent.futures import Future

    from api.routers.system import flush_memory

    fut = Future()  # never completes: a wedged zombie
    mm._register_abandoned_drain(fut)
    assert mm.abandoned_jobs_draining() == 1

    monkeypatch.setattr(mm, "_get_gpu_pool", lambda: type("P", (), {"reset": lambda self: None})())

    response = await flush_memory(unload_model=False)
    assert response["abandoned_jobs_cleared"] == 1
    assert mm.abandoned_jobs_draining() == 0

    # A second flush with nothing abandoned reports zero.
    response = await flush_memory(unload_model=False)
    assert response["abandoned_jobs_cleared"] == 0
