"""The UI's /generate backstop must outlast the backend's own bound.

electron/src/shared/utils/generateBudget.ts mirrors the backend's defaults. If
the backend grows one (a longer queue wait, a bigger per-job bound) without the
client following, the UI reports a failure while the job is still running. Since
the compute-time budget was removed (owner decision, 2026-12-15) the per-job
bound is the 24 h wedge cap, and no length scaling is involved any more.
"""
from __future__ import annotations

import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
BUDGET_TS = ROOT / "electron/src/shared/utils/generateBudget.ts"


def _client_budget() -> dict[str, float]:
    text = BUDGET_TS.read_text(encoding="utf-8")
    block = re.search(r"BACKEND_GENERATE_BUDGET_S = \{(.*?)\} as const", text, re.S).group(1)
    return {key: float(value) for key, value in re.findall(r"(\w+): ([\d.]+)", block)}


def _source_default(path: Path, env: str) -> float:
    match = re.search(rf'"{env}",\s*"([\d.]+)"', path.read_text(encoding="utf-8"))
    assert match, f"default for {env} not found in {path}"
    return float(match.group(1))


def test_client_budget_mirrors_backend_defaults(monkeypatch):
    from services import model_manager
    import mcp_server

    monkeypatch.delenv("OMNIVOICE_MODEL_LOAD_TIMEOUT", raising=False)
    manager = ROOT / "backend/services/model_manager.py"
    client = _client_budget()

    assert client["modelLoad"] == model_manager._model_load_timeout()
    assert client["queueWait"] == _source_default(manager, "OMNIVOICE_GPU_QUEUE_TIMEOUT_S")
    assert client["executionBase"] == _source_default(manager, "OMNIVOICE_JOB_WEDGE_CAP_S")
    assert client["executionBase"] == model_manager.JOB_WEDGE_CAP_S
    assert client["progressExtensionCap"] == model_manager.progress_extension_cap_s({})
    assert client["progressExtensionBudgets"] == model_manager.PROGRESS_EXTENSION_BUDGETS
    assert mcp_server._GENERATE_PROGRESS_BUDGETS == model_manager.PROGRESS_EXTENSION_BUDGETS
    assert mcp_server._GENERATE_WEDGE_CAP_S == client["executionBase"]


def test_client_execution_base_covers_every_sidecar_watchdog():
    """Every engine's own receive timeout must sit inside the client's wait."""
    from services.subprocess_backend import GENERATE_RECV_TIMEOUT_S

    bases = [GENERATE_RECV_TIMEOUT_S]
    for path in (ROOT / "backend/engines").rglob("*.py"):
        bases += [
            float(value)
            for value in re.findall(
                r'"OMNIVOICE_\w*_RECV_TIMEOUT_S",\s*"([\d.]+)"', path.read_text(encoding="utf-8")
            )
        ]
    assert len(bases) > 1, "receive-timeout scan found nothing; fix the regex"
    assert _client_budget()["executionBase"] >= max(bases)
