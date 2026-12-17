"""Output-file management for the task queue.

Generation writes takes into `OUTPUTS_DIR` under opaque names (`<uuid>.wav` for
speech, `audiobook_<id>.m4b`/`.mp3` for longform renders).
The task queue lets the user name a result, so this router copies a finished
take to the user's chosen filename and offers zip/delete for those copies.
The original take is never moved or removed — generation history owns it.
"""
import io
import logging
import os
import shutil
import zipfile

from fastapi import APIRouter, Depends, HTTPException, Query
from fastapi.responses import StreamingResponse
from pydantic import BaseModel

from core.browser_guard import reject_cross_site_get
from core.config import OUTPUTS_DIR
from core.path_security import contained_join, portable_filename

logger = logging.getLogger("omnivoice.outputs_api")

router = APIRouter()

_WAV_SUFFIX = ".wav"
# Audiobook renders finish as .m4b/.mp3; the named copy keeps that container so
# the user's output_file_name joins the output folder with a playable file.
_AUDIO_SUFFIXES = (".wav", ".mp3", ".m4b")
_MAX_COLLISIONS = 999


class SaveOutputRequest(BaseModel):
    source: str
    name: str


class DeleteOutputsRequest(BaseModel):
    files: list[str] = []


def _outputs_dir() -> str:
    """Resolved once per call so tests can patch the module constant."""
    os.makedirs(OUTPUTS_DIR, exist_ok=True)
    return OUTPUTS_DIR


def _existing_output(name: object) -> str | None:
    """Absolute path for *name* inside OUTPUTS_DIR, or None when unsafe/absent."""
    path = contained_join(_outputs_dir(), name)
    if path is None or not os.path.isfile(path):
        return None
    return path


def _output_stem(name: object) -> str:
    raw = str(name or "").strip()
    lowered = raw.lower()
    for suffix in _AUDIO_SUFFIXES:
        if lowered.endswith(suffix):
            raw = raw[: -len(suffix)]
            break
    return portable_filename(raw, default="output")


def _source_suffix(source: str) -> str:
    """Keep the render's container (.wav/.mp3/.m4b); anything else is a WAV."""
    suffix = os.path.splitext(source)[1].lower()
    return suffix if suffix in _AUDIO_SUFFIXES else _WAV_SUFFIX


def _target_for(stem: str, suffix: str = _WAV_SUFFIX) -> str:
    """First free `<stem><suffix>` / `<stem> (2)<suffix>` … inside OUTPUTS_DIR."""
    for index in range(1, _MAX_COLLISIONS + 1):
        filename = f"{stem}{suffix}" if index == 1 else f"{stem} ({index}){suffix}"
        path = contained_join(_outputs_dir(), filename)
        if path is None:
            raise HTTPException(status_code=400, detail="invalid output name")
        if not os.path.exists(path):
            return path
    raise HTTPException(status_code=409, detail="too many files with that name")


@router.get("/outputs/dir")
def outputs_dir() -> dict:
    """Directory the finished files land in (the UI composes the final path)."""
    return {"dir": os.path.abspath(_outputs_dir())}


@router.post("/outputs/save")
def save_output(req: SaveOutputRequest) -> dict:
    """Copy a finished take to the user's filename. Never moves the original."""
    source = _existing_output(req.source)
    if source is None:
        raise HTTPException(status_code=404, detail="source not found")
    target = _target_for(_output_stem(req.name), _source_suffix(source))
    try:
        shutil.copyfile(source, target)
    except OSError:
        logger.exception("outputs: failed to save %s as %s", source, target)
        raise HTTPException(status_code=500, detail="save failed") from None
    return {
        "output_file_name": os.path.basename(target),
        "output_file_path": target,
    }


@router.get("/outputs/zip", dependencies=[Depends(reject_cross_site_get)])
def zip_outputs(files: list[str] = Query(default=[])) -> StreamingResponse:
    """Zip the requested user-named outputs so the UI can save one archive."""
    buffer = io.BytesIO()
    written = 0
    with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as archive:
        used: set[str] = set()
        for name in files:
            path = _existing_output(name)
            if path is None:
                logger.warning("outputs: skipping unsafe or missing entry %r", name)
                continue
            arcname = os.path.basename(path)
            stem, suffix = os.path.splitext(arcname)
            index = 2
            while arcname.lower() in used:
                arcname = f"{stem} ({index}){suffix}"
                index += 1
            used.add(arcname.lower())
            archive.write(path, arcname=arcname)
            written += 1
    if written == 0:
        raise HTTPException(status_code=404, detail="no output files found")
    buffer.seek(0)
    return StreamingResponse(
        buffer,
        media_type="application/zip",
        headers={"Content-Disposition": 'attachment; filename="voicestudio-outputs.zip"'},
    )


@router.post("/outputs/delete")
def delete_outputs(req: DeleteOutputsRequest) -> dict:
    """Delete user-named copies only; original takes stay for history."""
    deleted = 0
    failed: list[str] = []
    for name in req.files:
        path = contained_join(_outputs_dir(), name)
        if path is None:
            logger.warning("outputs: refusing to delete unsafe entry %r", name)
            continue
        try:
            os.remove(path)
            deleted += 1
        except FileNotFoundError:
            continue
        except OSError:
            logger.exception("outputs: failed to delete %s", path)
            failed.append(name)
    return {"deleted": deleted, "failed": failed}
