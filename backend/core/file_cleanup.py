"""Reliable file/directory deletion for task lifecycle cleanup.

Cleanup hierarchy (requirement #13): every TTS/synthesis task must remove
all intermediate files it produced once its final output is on disk. This
module is the single entry point so:

  * callers don't reimplement shutil.rmtree with their own error handling
  * non-existent paths are idempotent (safe to call twice or on error paths)
  * permission / lock failures surface as ``FileCleanupError`` so a caller
    can log and move on — a blocked temp file must never crash the worker
  * root-containment guards prevent accidentally erasing a shared cache or
    the voices dir (``safe_rmtree`` refuses anything outside ``root``)

Typical use — a per-job work dir full of ``chapters.ffmeta``, ``concat.txt``,
transcript drafts and staging WAVs that the render assembled but the caller
didn't save:

    finally:
        cleanup_work_dir(work_dir, keep_manifest="resume.json")

"""
from __future__ import annotations

import logging
import os
import shutil

logger = logging.getLogger("omnivoice.cleanup")


class FileCleanupError(OSError):
    """A requested file or directory exists but could not be removed."""


# ── File-level helpers ───────────────────────────────────────────────────


def unlink_if_present(path: str | os.PathLike[str]) -> bool:
    """Delete *path*, returning whether it existed.

    Missing files make delete operations idempotent. Other failures must reach
    the caller so it cannot discard the only record from which cleanup can be
    retried.
    """
    try:
        os.unlink(path)
    except FileNotFoundError:
        return False
    except OSError as exc:
        raise FileCleanupError("file cleanup failed") from exc
    return True


# ── Directory-level helpers ──────────────────────────────────────────────


def safe_rmtree(
    path: str | os.PathLike[str],
    *,
    root: str | None = None,
    keep: list[str] | None = None,
    missing_ok: bool = True,
    log_errors: bool = True,
) -> bool:
    """Remove directory *path* and everything beneath it.

    Safety:
      * ``root`` — when given, *path* must resolve inside it (``commonpath``
        containment check). Anything outside raises ``FileCleanupError`` so a
        misconfigured work-dir path can never erase a sibling cache or the
        voices directory.
      * ``keep`` — basenames to leave untouched (e.g. ``["resume.json"]`` when
        an interrupted job's manifest must survive cleanup). Entries that
        match *and* are files/dirs are pruned from the walk but not erased;
        everything else under *path* goes.

    Returns True iff something was deleted (False when *path* was missing or
    only ``keep`` entries remained). Errors are logged and swallowed when
    ``log_errors`` is True — cleanup is best-effort, not fatal.
    """
    path_s = os.fspath(path)
    if not path_s:
        return False
    # Resolve once so mixed slashes / trailing separators don't fool the root
    # guard on Windows (os.path.commonpath is case-drive-sensitive there).
    try:
        real = os.path.realpath(path_s)
    except OSError:
        real = path_s

    if root is not None:
        try:
            real_root = os.path.realpath(root)
            if os.path.commonpath([real, real_root]) != real_root:
                raise FileCleanupError(
                    f"refusing to rmtree {path_s!r} — outside allowed root {root!r}"
                )
        except ValueError:
            # Different drives on Windows — definitely not contained.
            raise FileCleanupError(
                f"refusing to rmtree {path_s!r} — on a different drive than root {root!r}"
            )

    if not os.path.lexists(real):
        if missing_ok:
            return False
        raise FileCleanupError(f"path does not exist: {path_s}")

    if not os.path.isdir(real):
        # ``real`` is a stray file — delete it instead of recursing.
        try:
            os.unlink(real)
            return True
        except OSError as exc:
            if log_errors:
                logger.warning("Cleanup: could not unlink stray %s: %s", real, exc)
            if missing_ok:
                return False
            raise FileCleanupError(f"stray file cleanup failed: {exc}") from exc

    keep_set = set(keep or [])

    # Fast path — nothing to keep → one shutil.rmtree call.
    if not keep_set:
        try:
            shutil.rmtree(real)
            return True
        except OSError as exc:
            if log_errors:
                logger.warning("Cleanup: rmtree %s failed: %s", real, exc)
            if missing_ok:
                return False
            raise FileCleanupError(f"directory cleanup failed: {exc}") from exc

    # Walk bottom-up, skipping keep entries, then remove the now-empty root.
    removed = False
    for dirpath, dirnames, filenames in os.walk(real, topdown=False):
        # Filter dirnames in-place so the top-down pass skips keep subdirs.
        dirnames[:] = [d for d in dirnames if d not in keep_set]
        for name in filenames:
            if name in keep_set:
                continue
            fp = os.path.join(dirpath, name)
            try:
                os.unlink(fp)
                removed = True
            except OSError as exc:
                if log_errors:
                    logger.debug("Cleanup: skip file %s: %s", fp, exc)
        # Remove dirs that aren't keeps and are now empty (or only hold keeps).
        if dirpath != real:
            keep_entries = set(os.listdir(dirpath)) & keep_set
            if not keep_entries:
                try:
                    os.rmdir(dirpath)
                    removed = True
                except OSError as exc:
                    if log_errors:
                        logger.debug("Cleanup: skip dir %s: %s", dirpath, exc)
    # Try to remove the root itself — only succeeds if nothing kept it alive.
    try:
        os.rmdir(real)
        removed = True
    except OSError:
        pass  # keep entries or remaining subdirs — caller's call

    return removed


# ── Task lifecycle cleanup ───────────────────────────────────────────────


def cleanup_work_dir(
    work_dir: str | os.PathLike[str],
    *,
    root: str | None = None,
    keep: list[str] | None = None,
    label: str = "",
) -> None:
    """Erase every intermediate file a single task produced.

    Designed for the tail of a completed (or failed) render — call it once
    the final artifact is on disk and the caller no longer needs transcripts,
    staging WAVs, ffmpeg concat files or metadata drafts.

    ``keep`` is a whitelist of basenames that survive cleanup; pass
    ``["resume.json"]`` when a failed render must stay resumable. ``root``
    confines the deletion (see :func:`safe_rmtree`). ``label`` is a log tag.

    Errors are swallowed and logged — cleanup failure must never fail the
    task that *produced* the output already on disk.
    """
    label = f"[{label}]" if label else ""
    try:
        if safe_rmtree(work_dir, root=root, keep=keep, log_errors=True):
            logger.info("Cleanup %s: removed work dir %s", label, work_dir)
    except FileCleanupError:
        # safe_rmtree already logged; one more here for callers that want
        # only the high-level summary.
        logger.warning("Cleanup %s: work dir %s not fully removed (see log)", label, work_dir)


def cleanup_temp_files(*paths: str | os.PathLike[str], label: str = "") -> None:
    """Unlink one or more individual temp files, swallowing all errors.

    Use this at the end of a function that opened ``tempfile.NamedTemporaryFile(delete=False)``
    — it's the finally-block one-liner that keeps callers from hand-rolling
    try/except OSError: pass boilerplate. Missing paths are ignored.
    """
    label = f"[{label}]" if label else ""
    for p in paths:
        if not p:
            continue
        try:
            unlink_if_present(p)
        except FileCleanupError as exc:
            logger.debug("Cleanup %s: could not unlink temp %s: %s", label, p, exc)
