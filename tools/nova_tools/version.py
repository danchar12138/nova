"""One source version shared by the CLI, CMake and compiled runtime."""
import re

from .common import REPO


def source_version(root=REPO):
    value = (root / "VERSION").read_text(encoding="utf-8").strip()
    if not re.fullmatch(r"(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)", value):
        raise ValueError("VERSION must contain major.minor.patch with no leading zeroes")
    return value
