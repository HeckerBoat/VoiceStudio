"""#1808 — timeout guidance must describe a remedy the user actually has.

The compute-time budget (and its Settings → Performance & Device panel) was
removed by owner decision on 2026-12-15, so no branch of ``_timeout_guidance``
may send the reader to that control or to the old environment variable. What is
left is the 24-hour stuck-task cap.
"""
import re

import pytest

from services.model_manager import _timeout_guidance

_ENV_VAR = "OMNIVOICE_GENERATE_TIMEOUT_S"
_SETTINGS = "Settings → Performance & Device"


@pytest.mark.parametrize("wedged", [False, True])
@pytest.mark.parametrize("min_vram_gb", [0.0, 24.0])
def test_no_branch_sends_the_user_to_an_environment_variable(wedged, min_vram_gb):
    text = _timeout_guidance("generation", 300.0, min_vram_gb, wedged=wedged)
    assert _ENV_VAR not in text


@pytest.mark.parametrize("wedged", [False, True])
@pytest.mark.parametrize("min_vram_gb", [0.0, 24.0])
def test_no_branch_names_the_removed_setting(wedged, min_vram_gb):
    text = _timeout_guidance("generation", 300.0, min_vram_gb, wedged=wedged)
    assert _SETTINGS not in text
    assert "compute-time budget in" not in text


def test_the_message_still_says_what_happened():
    # The rewrite must not cost the diagnosis — only the remedy changed.
    text = _timeout_guidance("generation", 300.0)
    assert "300" in text
    assert "24-hour" in text or "hard cap" in text or "stuck" in text


def test_no_user_facing_string_in_the_module_names_the_env_var():
    import inspect

    import services.model_manager as mm

    source = inspect.getsource(mm)
    offenders = []
    for line in source.splitlines():
        if _ENV_VAR not in line:
            continue
        stripped = line.strip()
        if stripped.startswith("#") or "os.environ" in line:
            continue
        # A bare mention inside a docstring/comment-like policy note is fine;
        # what matters is a quoted string handed to a user.
        if re.search(r'["\'][^"\']*' + _ENV_VAR, line):
            offenders.append(stripped)
    assert offenders == [], (
        f"timeout guidance names a removed environment variable: {offenders}"
    )
