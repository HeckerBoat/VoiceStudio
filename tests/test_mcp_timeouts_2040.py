"""#2040 — the MCP tools gave up after a fixed 120 s while the backend's own
budgets run longer (ASR: 300 s), so a request the backend would have finished
came back as an empty client-side timeout.

Since the compute-time budget was removed (owner decision, 2026-12-15) the only
bound on one generate is the 24 h wedge cap, so the tools wait for that cap plus
the separate cold-load and queue clocks.
"""
import pytest

_BUDGET_VARS = (
    "OMNIVOICE_MCP_TIMEOUT_S",
    "OMNIVOICE_ASR_TRANSCRIBE_TIMEOUT_S",
    "OMNIVOICE_JOB_WEDGE_CAP_S",
    "OMNIVOICE_GPU_QUEUE_TIMEOUT_S",
    "OMNIVOICE_MODEL_LOAD_TIMEOUT",
    "OMNIVOICE_PROGRESS_EXTENSION_CAP_S",
    "OMNIVOICE_MODEL_LOAD_TIMEOUT_S",
)
QUEUE = 1800.0
GRACE = 30.0
CAP = 86400.0


def _generate_wait(cap=CAP, *, queue=QUEUE, model_load=1200.0, extension_cap=1800.0):
    reference = queue + cap + max(extension_cap, 3.0 * cap)
    return model_load + reference + queue + cap + max(extension_cap, 3.0 * cap) + GRACE


@pytest.fixture
def post_timeout(monkeypatch):
    for name in _BUDGET_VARS:
        monkeypatch.setenv(name, "1")  # recorded, so the teardown restores it
        monkeypatch.delenv(name)
    import mcp_server

    return mcp_server._post_timeout_s


def test_transcribe_waits_past_the_backends_asr_budget(post_timeout):
    assert post_timeout("transcribe") == 300.0 + GRACE


def test_a_raised_asr_budget_is_followed(post_timeout, monkeypatch):
    monkeypatch.setenv("OMNIVOICE_ASR_TRANSCRIBE_TIMEOUT_S", "900")
    assert post_timeout("transcribe") == 900.0 + GRACE


def test_generation_waits_for_the_24_hour_stuck_cap(post_timeout):
    assert post_timeout("generate", "short") == _generate_wait()
    # No length scaling any more: the typed length cannot change the wait.
    assert post_timeout("generate", "x" * 5000) == _generate_wait()


def test_a_raised_wedge_cap_is_followed(post_timeout, monkeypatch):
    monkeypatch.setenv("OMNIVOICE_JOB_WEDGE_CAP_S", "172800")
    assert post_timeout("generate", "short") == _generate_wait(172_800.0)


def test_a_shorter_queue_budget_is_followed(post_timeout, monkeypatch):
    monkeypatch.setenv("OMNIVOICE_GPU_QUEUE_TIMEOUT_S", "60")
    assert post_timeout("generate", "short") == _generate_wait(queue=60.0)


def test_a_raised_model_load_budget_is_followed(post_timeout, monkeypatch):
    monkeypatch.setenv("OMNIVOICE_MODEL_LOAD_TIMEOUT", "2000")
    assert post_timeout("generate", "short") == _generate_wait(model_load=2000.0)


def test_an_explicit_mcp_timeout_still_wins(post_timeout, monkeypatch):
    monkeypatch.setenv("OMNIVOICE_MCP_TIMEOUT_S", "45")
    assert post_timeout("transcribe") == 45.0
    assert post_timeout("generate", "x" * 5000) == 45.0


def test_other_posts_keep_the_old_default(post_timeout):
    assert post_timeout() == 120.0


def test_unusable_values_fall_back(post_timeout, monkeypatch):
    monkeypatch.setenv("OMNIVOICE_ASR_TRANSCRIBE_TIMEOUT_S", "soon")
    assert post_timeout("transcribe") == 300.0 + GRACE
    monkeypatch.setenv("OMNIVOICE_MCP_TIMEOUT_S", "-5")
    assert post_timeout("transcribe") == 120.0


# ── Parity with the backend's own clocks: a tool must never give up first ──


def test_transcribe_never_gives_up_before_the_backend(post_timeout):
    from services import asr_backend

    assert post_timeout("transcribe") > asr_backend.ASR_TRANSCRIBE_TIMEOUT_S


@pytest.mark.parametrize("device", ["cpu", "cuda", "mps"])
@pytest.mark.parametrize("text", ["short", "x" * 5000])
def test_generation_never_gives_up_before_the_backend(post_timeout, device, text):
    from services import model_manager as mm

    from types import SimpleNamespace

    execution = mm.generate_timeout_s(
        text, execution_device=device, engine=SimpleNamespace(recv_timeout_s=900.0),
    )
    reference = mm.generate_timeout_s("", execution_device=device)
    backend_worst = (
        mm._model_load_timeout() + 2 * mm.GPU_QUEUE_TIMEOUT_S + reference
        + max(mm.progress_extension_cap_s(), mm.PROGRESS_EXTENSION_BUDGETS * reference)
        + execution
        + max(mm.progress_extension_cap_s(), mm.PROGRESS_EXTENSION_BUDGETS * execution)
    )
    assert post_timeout("generate", text) > backend_worst


@pytest.mark.parametrize("primary", [None, "", "10000"])
def test_progress_extension_cap_honors_the_legacy_alias(post_timeout, monkeypatch, primary):
    monkeypatch.setenv("OMNIVOICE_MODEL_LOAD_TIMEOUT_S", "20000")
    if primary is not None:
        monkeypatch.setenv("OMNIVOICE_PROGRESS_EXTENSION_CAP_S", primary)
    cap = 10000.0 if primary else 20000.0
    assert post_timeout("generate", "short") == _generate_wait(extension_cap=cap)


def test_model_load_and_progress_settings_do_not_change_transcribe(post_timeout, monkeypatch):
    for name in ("OMNIVOICE_MODEL_LOAD_TIMEOUT", "OMNIVOICE_PROGRESS_EXTENSION_CAP_S"):
        monkeypatch.setenv(name, "20000")
    assert post_timeout("transcribe") == 300.0 + GRACE


def test_explicit_mcp_timeout_still_wins_over_every_generate_phase(post_timeout, monkeypatch):
    monkeypatch.setenv("OMNIVOICE_MCP_TIMEOUT_S", "45")
    for name in ("OMNIVOICE_MODEL_LOAD_TIMEOUT", "OMNIVOICE_PROGRESS_EXTENSION_CAP_S"):
        monkeypatch.setenv(name, "20000")
    assert post_timeout("generate", "x" * 5000) == 45.0
