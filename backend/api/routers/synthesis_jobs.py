"""Detached synthesis jobs — reload-proof renders for the renderer task queue.

Problem this solves: the task queue used to drive `POST /generate` and
`POST /audiobook` renders from long-lived HTTP requests owned by the renderer.
A window reload aborted the request, which cancelled the in-flight render on
the backend, and after the reload the queue re-timed every task with local
clocks — status and elapsed time no longer matched what the backend did.

These endpoints accept the exact same payloads as `/generate` and
`/audiobook`, register a job with `core.tasks.task_manager` (which mirrors
every state transition and SSE event into the SQLite `jobs` / `job_events`
tables), and return ``{"job_id": ...}`` immediately. The render then runs in
the backend's task worker, fully decoupled from the HTTP request lifecycle:

  * a renderer reload cannot abort it,
  * `GET /jobs/{job_id}` reports the authoritative status + `started_at`,
  * `GET /tasks/stream/{job_id}?after_seq=N` replays persisted events, so a
    reloaded client reconnects and catches up mid-render.
"""
from __future__ import annotations

import asyncio
import inspect
import json
import logging
import uuid

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import StreamingResponse

from api.routers.audiobook import AudiobookRequest
from core import job_store
from core.tasks import task_manager

router = APIRouter()
logger = logging.getLogger("omnivoice.synthesis_jobs")


def _sse(payload: dict) -> str:
    return f"data: {json.dumps(payload, separators=(',', ':'))}\n\n"


def _detail_text(detail) -> str:
    """Flatten an HTTPException / payload detail into one user-readable line."""
    if isinstance(detail, str):
        return detail
    if isinstance(detail, dict):
        for key in ("message", "reason", "error", "detail"):
            value = detail.get(key)
            if isinstance(value, str) and value.strip():
                return value
        try:
            return json.dumps(detail, ensure_ascii=False)
        except (TypeError, ValueError):
            return str(detail)
    return str(detail)


def _error_event(exc: Exception) -> str:
    detail = _detail_text(exc.detail) if isinstance(exc, HTTPException) else str(exc)
    return _sse({"type": "error", "detail": detail or type(exc).__name__})


def _running_event(job_id: str) -> str:
    """Report the backend's own start time so clients display the real clock."""
    started_at = None
    try:
        row = job_store.get(job_id)
        started_at = row["started_at"] if row else None
    except Exception:  # noqa: BLE001 — display metadata only, never fatal
        logger.exception("job_store.get failed for %s", job_id)
    return _sse({"type": "running", "started_at": started_at})


async def _relay_response_events(response, transform):
    """Yield a response body as SSE events through `transform` (event→str|None)."""
    buffer = ""
    async for chunk in response.body_iterator:
        if isinstance(chunk, (bytes, bytearray)):
            buffer += bytes(chunk).decode("utf-8", errors="replace")
        else:
            buffer += str(chunk)
        while "\n" in buffer:
            line, buffer = buffer.split("\n", 1)
            line = line.strip()
            if not line:
                continue
            try:
                event = json.loads(line)
            except ValueError:
                continue
            if not isinstance(event, dict):
                continue
            out = transform(event)
            if out:
                yield out


# ── POST /generate/job ──────────────────────────────────────────────────────

_BOOL_FIELDS = {"denoise", "postprocess_output", "pronounce"}
_FLOAT_FIELDS = {
    "duration", "guidance_scale", "speed", "t_shift",
    "layer_penalty_factor", "position_temperature", "class_temperature",
}
_INT_FIELDS = {"num_step", "seed", "max_chunk_chars", "crossfade_ms"}
_SKIP_FIELDS = {"stream"}  # forced True below — events are the durable channel


def _coerce_generate_form(form: dict) -> dict:
    """Build kwargs for an in-process `generate_speech` call from a raw form.

    The handler's Form()/File() coercions only run on the HTTP path; a direct
    call sees whatever we pass, so multipart strings are coerced here (a plain
    ``bool("false")`` would silently be True).
    """
    from api.routers.generation import generate_speech

    kwargs: dict = {}
    for name, param in inspect.signature(generate_speech).parameters.items():
        default = param.default
        # FastAPI wraps the real default inside Form(...)/File(...) markers.
        if hasattr(default, "default"):
            default = default.default
        kwargs[name] = default

    for key, value in form.items():
        if key in _SKIP_FIELDS:
            continue
        if key in _BOOL_FIELDS:
            kwargs[key] = str(value).strip().lower() in ("true", "1", "yes", "on")
        elif key in _FLOAT_FIELDS:
            try:
                kwargs[key] = float(value)
            except (TypeError, ValueError):
                kwargs[key] = None
        elif key in _INT_FIELDS:
            try:
                kwargs[key] = int(value)
            except (TypeError, ValueError):
                kwargs[key] = None
        else:
            kwargs[key] = value
    kwargs["stream"] = True
    return kwargs


def _generate_event_transform(event: dict, total_cell: list):
    """NDJSON /generate stream frame → persisted SSE event (or None to drop).

    Preview PCM (`chunk`) is never persisted: a reconnect replays progress
    percentages instead, keeping `job_events` small. `total_cell` carries the
    `start` frame's chunk count (a one-element list so the closure can update).
    """
    etype = event.get("type")
    if etype == "start":
        total_cell[0] = int(event.get("total_chunks") or 0)
        return _sse({
            "type": "start",
            "total_chunks": total_cell[0],
            "seed": event.get("seed"),
        })
    if etype == "chunk":
        total = total_cell[0]
        if total > 0:
            seq = int(event.get("seq", 0))
            percent = min(100, round((seq + 1) / total * 100))
            return _sse({"type": "progress", "percent": percent})
        return None
    # warning / done / error relay verbatim.
    return _sse(event)


async def _generate_job_events(job_id: str, kwargs: dict):
    from api.routers.generation import generate_speech

    try:
        yield _running_event(job_id)
        response = await generate_speech(**kwargs)
        if not isinstance(response, StreamingResponse):
            # The handler short-circuited before streaming (e.g. the 503
            # model-load JSONResponse) — surface it as an in-band error frame.
            detail = "Generation was refused before it started."
            body = getattr(response, "body", b"")
            try:
                payload = json.loads(bytes(body).decode("utf-8"))
                if isinstance(payload, dict):
                    detail = _detail_text(payload.get("detail", payload))
            except Exception:  # noqa: BLE001 — body may be empty/non-JSON
                pass
            yield _sse({"type": "error", "detail": detail})
            return
        routing_status = response.headers.get("X-OmniVoice-Routing")
        if routing_status:
            yield _sse({
                "type": "routing",
                "status": routing_status,
                "reason": response.headers.get("X-OmniVoice-Routing-Reason", ""),
            })
        total_cell = [0]
        async for event in _relay_response_events(
            response, lambda frame: _generate_event_transform(frame, total_cell),
        ):
            yield event
    except BaseException as exc:  # noqa: BLE001 — report, then re-raise cancels
        if isinstance(exc, (asyncio.CancelledError, GeneratorExit)):
            raise
        logger.exception("Detached generation job %s failed", job_id)
        yield _error_event(exc)


@router.post("/generate/job")
async def generate_job(request: Request):
    """Submit a `POST /generate` payload as a detached background render.

    Body: the identical multipart form of `POST /generate` (including an
    optional `ref_audio` upload, parsed here while the request is alive).
    Returns ``{"job_id": ...}``; subscribe to `/tasks/stream/{job_id}`.
    """
    form = dict(await request.form())
    kwargs = _coerce_generate_form(form)
    job_id = uuid.uuid4().hex[:12]
    await task_manager.add_task(job_id, "synthesis", _generate_job_events, job_id, kwargs)
    return {"job_id": job_id}


# ── POST /audiobook/job ─────────────────────────────────────────────────────


async def _audiobook_job_events(job_id: str, req):
    from api.routers.audiobook import audiobook_synthesize

    try:
        yield _running_event(job_id)
        response = await audiobook_synthesize(req)
        if not isinstance(response, StreamingResponse):
            yield _sse({"type": "error", "detail": "Audiobook render was refused before it started."})
            return
        async for chunk in response.body_iterator:
            # The longform stream already emits SSE frames (`data: {...}\n\n`)
            # — relay them verbatim so the persisted tail is byte-identical
            # to what the live HTTP flow delivers.
            if isinstance(chunk, (bytes, bytearray)):
                yield bytes(chunk).decode("utf-8", errors="replace")
            else:
                yield str(chunk)
    except BaseException as exc:  # noqa: BLE001
        if isinstance(exc, (asyncio.CancelledError, GeneratorExit)):
            raise
        logger.exception("Detached audiobook job %s failed", job_id)
        yield _error_event(exc)


@router.post("/audiobook/job")
async def audiobook_job(req: AudiobookRequest):
    """Submit a `POST /audiobook` payload as a detached background render.

    Body: the identical JSON of `POST /audiobook`. Returns ``{"job_id": ...}``;
    subscribe to `/tasks/stream/{job_id}` for the same SSE progress events.
    """
    job_id = uuid.uuid4().hex[:12]
    await task_manager.add_task(job_id, "audiobook_job", _audiobook_job_events, job_id, req)
    return {"job_id": job_id}


__all__ = ["router"]
