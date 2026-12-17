"""run_app.bat must stay a CRLF, GBK-encoded cmd script.

Root cause of the "'ak' is not recognized" / "'errorlevel' is not recognized"
launcher warnings: the file had LF-only line endings. cmd.exe requires CRLF,
and inside parenthesised blocks it mis-splits LF-only lines into fragments
(``timeout /t 5 /nobreak`` → an ``ak`` command). The file also carries Chinese
console text, so it must stay GBK for ``chcp 936``.
"""

from pathlib import Path

ROOT = Path(__file__).parents[1]
LAUNCHER = ROOT / "run_app.bat"


def test_run_app_bat_uses_crlf_line_endings():
    raw = LAUNCHER.read_bytes()
    assert raw.count(b"\n") == raw.count(b"\r\n"), (
        "run_app.bat must use CRLF; LF-only breaks cmd.exe block parsing"
    )


def test_run_app_bat_is_gbk_and_prints_the_public_socket():
    text = LAUNCHER.read_bytes().decode("gbk")
    assert "对外提供服务 socket: %EXTERNAL_HOST%:%BACKEND_PORT%" in text
    assert 'set "BACKEND_PORT=5023"' in text


def test_launcher_readiness_probes_use_the_startup_exempt_endpoint():
    """Readiness polling must not hit a startup-gated route.

    `/system/info` sits behind StartupGateMiddleware, so it answers 503 for the
    whole deferred-startup window (~20 s). Polling it every 2 s made a healthy
    boot look like an outage ("GET /system/info 503" xN in the backend log).
    `/startup/progress` is in `_STARTUP_EXEMPT`: 200 from the moment the socket
    binds, with `status` = starting | ready | failed.
    """
    text = LAUNCHER.read_bytes().decode("gbk")
    probes = [line for line in text.splitlines() if "Invoke-WebRequest" in line]
    assert probes, "launcher must probe the backend before opening the browser"
    assert all("/startup/progress" in line for line in probes), probes
    assert "%BACKEND_URL%/system/info" not in text
    # A failed boot must abort instead of waiting out the 120 s timeout.
    assert "errorlevel 2 (" in text
    assert "goto wait_backend_ready" in text


def test_backend_window_decodes_utf8_stdout():
    """The backend forces UTF-8 stdio; the spawned console inherits chcp 936.

    Without an explicit console decode override every non-ASCII log line
    (including the public socket line) renders as mojibake such as
    ``瀵瑰鎻愪緵鏈嶅姟 socket`` — in the window and in run.log (Tee writes
    whatever it decoded).
    """
    text = LAUNCHER.read_bytes().decode("gbk")
    backend_launch = next(
        line for line in text.splitlines() if "uvicorn main:app" in line and "start " in line
    )
    assert "[System.Text.Encoding]::UTF8" in backend_launch
