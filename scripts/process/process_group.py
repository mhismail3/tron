"""Signal a process group that may already have ended; scripts and tools use it to stop the commands they start."""
from __future__ import annotations

import os


def signal_group(group: int, signum: int) -> bool:
    """Send signum to the group; False once it has ended. macOS answers EPERM for an exited, unreaped group (#2401)."""
    try:
        os.killpg(group, signum)
    except (ProcessLookupError, PermissionError):
        return False
    return True
