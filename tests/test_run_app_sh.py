"""run_app.sh must stay a POSIX-safe, LF-only launcher.

The Windows launcher (``run_app.bat``) is CRLF + GBK for cmd.exe; the Linux /
macOS launcher is the opposite: bash rejects CRLF ("$'\\r': command not
found"), and the file needs a shebang plus the executable bit to be run as
``./run_app.sh``. It must mirror the bat's contract: same port, same startup
probe (``/startup/progress``, which stays outside the startup gate), and the
public socket line the project rules require.
"""

from pathlib import Path

ROOT = Path(__file__).parents[1]
LAUNCHER = ROOT / "run_app.sh"


def _text() -> str:
    return LAUNCHER.read_bytes().decode("utf-8")


def test_run_app_sh_exists_and_is_lf_only():
    raw = LAUNCHER.read_bytes()
    assert b"\r" not in raw, "run_app.sh must use LF; CRLF breaks bash"
    assert raw.startswith(b"#!/usr/bin/env bash"), "run_app.sh needs a bash shebang"


def test_run_app_sh_prints_the_public_socket_and_port():
    text = _text()
    assert "对外提供服务 socket: ${EXTERNAL_HOST}:${BACKEND_PORT}" in text
    assert 'BACKEND_PORT="${OMNIVOICE_PORT:-5023}"' in text


def test_run_app_sh_probes_the_startup_exempt_endpoint():
    text = _text()
    probes = [line for line in text.splitlines() if "startup/progress" in line]
    assert probes, "launcher must probe the backend before opening the browser"
    requests = [
        line for line in text.splitlines() if "curl " in line and "$BACKEND_URL" in line
    ]
    assert requests and all("/startup/progress" in line for line in requests), requests
    assert "omnivoice.log" in text, "backend runtime logs must be cleared on start"
    assert "-m uvicorn main:app --app-dir backend" in text
