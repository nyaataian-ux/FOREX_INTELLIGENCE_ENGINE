"""Structured UTC logging with automatic secret redaction for FIE."""

from __future__ import annotations

import logging
import re
from logging.handlers import RotatingFileHandler
from pathlib import Path
from typing import Optional


class SecretRedactingFilter(logging.Filter):
    """Redact potential credentials, passwords, or tokens before writing logs."""

    _PATTERNS = [
        re.compile(r"(password\s*[=:]\s*)([^\s,;]+)", re.IGNORECASE),
        re.compile(r"(token\s*[=:]\s*)([^\s,;]+)", re.IGNORECASE),
        re.compile(r"(api[_-]?key\s*[=:]\s*)([^\s,;]+)", re.IGNORECASE),
        re.compile(r"(secret\s*[=:]\s*)([^\s,;]+)", re.IGNORECASE),
        re.compile(r"(mt5_password\s*[=:]\s*)([^\s,;]+)", re.IGNORECASE),
    ]

    def filter(self, record: logging.LogRecord) -> bool:
        msg = record.getMessage()
        sanitized = msg
        for pat in self._PATTERNS:
            sanitized = pat.sub(r"\1[REDACTED]", sanitized)
        if sanitized != msg:
            record.msg = sanitized
            record.args = ()
        return True


def configure_logging(
    log_dir: Path,
    level: int = logging.INFO,
    logger_name: str = "fie",
) -> logging.Logger:
    """Configure rotating UTC file logger and console stream logger."""
    log_dir.mkdir(parents=True, exist_ok=True)
    logger = logging.getLogger(logger_name)
    logger.setLevel(level)

    if logger.handlers:
        return logger

    formatter = logging.Formatter(
        fmt="%(asctime)sZ | %(levelname)-8s | %(name)s | %(message)s",
        datefmt="%Y-%m-%dT%H:%M:%S",
    )
    import time
    formatter.converter = time.gmtime

    secret_filter = SecretRedactingFilter()

    file_handler = RotatingFileHandler(
        log_dir / "fie_engine.log",
        maxBytes=5 * 1024 * 1024,
        backupCount=5,
        encoding="utf-8",
    )
    file_handler.setLevel(level)
    file_handler.setFormatter(formatter)
    file_handler.addFilter(secret_filter)

    stream_handler = logging.StreamHandler()
    stream_handler.setLevel(level)
    stream_handler.setFormatter(formatter)
    stream_handler.addFilter(secret_filter)

    logger.addHandler(file_handler)
    logger.addHandler(stream_handler)
    logger.propagate = False
    return logger


def get_logger(name: Optional[str] = None) -> logging.Logger:
    """Return child logger under 'fie' namespace."""
    base = "fie"
    if not name:
        return logging.getLogger(base)
    if name.startswith(f"{base}."):
        return logging.getLogger(name)
    return logging.getLogger(f"{base}.{name}")
