"""A single task running past the hard wedge cap is skipped and reclaimed.

Heartbeats (#1367/#1391) prove a job is WORKING, not that it will ever
finish: a heartbeat-feeding task could extend its soft execution budget
forever and hold a GPU-pool worker (and the device) indefinitely. The wedge
cap (``OMNIVOICE_JOB_WEDGE_CAP_S``, default 24h) is an absolute clock: past it
the task is SKIPPED — its cancellation is signalled, resident models and
sidecar engines are unloaded, the allocator cache is freed — and the caller
gets a retryable skip notice instead of a competing job.

Pinned here:
  * heartbeats do NOT defeat the cap (fail-before: they extended forever);
  * the skip unloads models + sidecars, registers the drain, resets the pool;
  * cap = 0 restores the legacy heartbeat-extension behaviour;
  * a normal job finishes and runs post-task cleanup (gc + free_vram);
  * task temp paths registered inside a job are removed when the job ends.
"""
from __future__ import annotations

import asyncio
import importlib
import os
import tempfile
import threading
import time
from concurrent.futures import ThreadPoolExecutor

import pytest


@pytest.fixture
def mm(monkeypatch):
    mod = importlib.import_module("services.model_manager")
    monkeypatch.setattr(mod, "MODEL_LOAD_EXTRA_TIMEOUT_S", 2.0)
    monkeypatch.setattr(mod, "GENERATE_PROGRESS_GRACE_S", 1.0)
    monkeypatch.setattr(mod, "ABANDONED_AUTO_RELIEF_DELAY_S", 60.0)
    monkeypatch.setattr(mod, "free_vram", lambda: None)  # no real torch in tests
    mod._MODEL_LOAD_ACTIVITY.clear()
    mod._ABANDONED_DRAINS.clear()
    yield mod
    mod._ABANDONED_DRAINS.clear()
    mod._MODEL_LOAD_ACTIVITY.clear()


@pytest.fixture
def pool():
    ex = ThreadPoolExecutor(max_workers=1, thread_name_prefix="test-wedge-cap")
    yield ex
    ex.shutdown(wait=False)


@pytest.fixture
def unload_hooks(monkeypatch):
    calls = {"models": 0, "sidecars": 0}

    async def fake_unload_all():
        calls["models"] += 1

    def fake_sidecars():
        calls["sidecars"] += 1
        return 1

    ml = importlib.import_module("services.model_lifecycle")
    monkeypatch.setattr(ml, "unload_all", fake_unload_all)
    sb = importlib.import_module("services.subprocess_backend")
    monkeypatch.setattr(sb, "unload_all_sidecars", fake_sidecars)
    return calls


async def _wait_for_drain(mm, timeout_s: float = 5.0) -> None:
    """The zombie exits as soon as it honours cancellation; wait it out."""
    deadline = time.monotonic() + timeout_s
    while time.monotonic() < deadline:
        if mm.abandoned_jobs_draining() == 0:
            return
        await asyncio.sleep(0.05)
    assert mm.abandoned_jobs_draining() == 0


@pytest.mark.asyncio
async def test_heartbeat_feeding_job_is_skipped_at_the_wedge_cap(
    mm, pool, unload_hooks, monkeypatch,
):
    """Fail-before/pass-after: heartbeats used to extend the execution budget
    indefinitely; now the absolute cap ends the task and skips it."""
    monkeypatch.setattr(mm, "JOB_WEDGE_CAP_S", 0.3)

    started = threading.Event()

    def heartbeat_forever():
        from services.inference_cancellation import current_cancellation

        scope = current_cancellation()
        started.set()
        # A chunked render: reports progress every chunk, honours the scope.
        while scope is None or not scope.cancelled.is_set():
            mm.report_generate_progress()
            time.sleep(0.02)
        return "rendered"

    t0 = time.monotonic()
    with pytest.raises(mm.GpuJobTimeoutError) as excinfo:
        await mm.run_on_gpu_pool_guarded(
            heartbeat_forever, what="Audiobook chapter",
            timeout=600.0, executor=pool,
        )
    assert time.monotonic() - t0 < 10.0  # skipped at the cap, not the budget
    assert started.is_set()
    assert "SKIPPED" in str(excinfo.value)
    assert "OMNIVOICE_JOB_WEDGE_CAP_S" in str(excinfo.value)
    assert unload_hooks == {"models": 1, "sidecars": 1}
    # a plain test executor has no `reset`; production _ResilientGpuPool does
    await _wait_for_drain(mm)


@pytest.mark.asyncio
async def test_zero_wedge_cap_restores_the_legacy_behaviour(
    mm, pool, unload_hooks, monkeypatch,
):
    """cap = 0 disables the absolute clock: a silent job past its budget
    still goes through the legacy abandon path (no skip, no unload)."""
    monkeypatch.setattr(mm, "JOB_WEDGE_CAP_S", 0.0)

    def silent_job():
        time.sleep(0.5)
        return "slow but done"

    with pytest.raises(mm.GpuJobTimeoutError) as excinfo:
        await mm.run_on_gpu_pool_guarded(
            silent_job, what="Legacy", timeout=0.1, executor=pool,
        )
    assert "SKIPPED" not in str(excinfo.value)
    assert unload_hooks == {"models": 0, "sidecars": 0}
    # the worker keeps running detached — legacy drain gate semantics
    assert mm.abandoned_jobs_draining() == 1
    await _wait_for_drain(mm)


@pytest.mark.asyncio
async def test_a_normal_job_finishes_and_runs_post_task_cleanup(
    mm, pool, monkeypatch,
):
    monkeypatch.setenv("OMNIVOICE_POST_JOB_CLEANUP", "1")
    calls: list[str] = []
    monkeypatch.setattr(mm, "free_vram", lambda: calls.append("free_vram"))

    result = await mm.run_on_gpu_pool_guarded(
        lambda: 42, what="Fast", timeout=5.0, executor=pool,
    )
    assert result == 42
    assert calls == ["free_vram"]
    assert mm.abandoned_jobs_draining() == 0


@pytest.mark.asyncio
async def test_post_task_cleanup_can_be_disabled(mm, pool, monkeypatch):
    monkeypatch.setenv("OMNIVOICE_POST_JOB_CLEANUP", "0")
    calls: list[str] = []
    monkeypatch.setattr(mm, "free_vram", lambda: calls.append("free_vram"))

    result = await mm.run_on_gpu_pool_guarded(
        lambda: 7, what="Fast", timeout=5.0, executor=pool,
    )
    assert result == 7
    assert calls == []


@pytest.mark.asyncio
async def test_registered_task_temps_are_removed_when_the_job_ends(mm, pool):
    seen: dict = {}

    def make_task_temps():
        fd, tmp_file = tempfile.mkstemp(suffix=".txt", prefix="omnivoice-task-")
        os.close(fd)
        tmp_dir = tempfile.mkdtemp(prefix="omnivoice-task-dir-")
        mm.register_job_temp(tmp_file)
        mm.register_job_temp(tmp_dir)
        seen["file"], seen["dir"] = tmp_file, tmp_dir
        seen["usable_during_job"] = os.path.isfile(tmp_file)
        return "ok"

    result = await mm.run_on_gpu_pool_guarded(
        make_task_temps, what="Temp job", timeout=5.0, executor=pool,
    )
    assert result == "ok"
    assert seen["usable_during_job"]
    assert not os.path.exists(seen["file"])
    assert not os.path.isdir(seen["dir"])


@pytest.mark.asyncio
async def test_registered_task_temps_are_removed_on_job_failure(mm, pool):
    seen: dict = {}

    def failing_job():
        fd, tmp_file = tempfile.mkstemp(suffix=".txt", prefix="omnivoice-task-")
        os.close(fd)
        mm.register_job_temp(tmp_file)
        seen["file"] = tmp_file
        raise RuntimeError("engine exploded")

    with pytest.raises(RuntimeError):
        await mm.run_on_gpu_pool_guarded(
            failing_job, what="Failing job", timeout=5.0, executor=pool,
        )
    assert not os.path.exists(seen["file"])


def test_register_job_temp_outside_a_pool_job_is_a_noop(mm):
    # Request-scoped temps have their own leases; registration there must not
    # raise and must not invent a cleanup target.
    mm.register_job_temp("/definitely/not/a/created/path")
