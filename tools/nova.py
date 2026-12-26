#!/usr/bin/env python3
"""nova command line dispatcher.

Every command prints human-readable progress to stderr and, as the LAST line of stdout, a one-line JSON summary.
Exit codes: 0 ok, 1 runtime/engine error, 2 check/test failed, 3 performance/quality target
missed, 4 environment/hardware requirement not met, 5 usage error.
"""
import sys
import zipfile

from nova_tools import cli

if __name__ == "__main__":
    from nova_tools.common import REPO, EXIT_ENV, summary
    if (REPO / 'third_party/bootstrap.json').is_file() and sys.argv[1:2] not in (['fetch'], ['new'], ['--version']):
        from nova_tools.cmd_fetch import restore
        try:
            restore(REPO, binaries=sys.argv[1:2] != ['build'])
        except (OSError, ValueError, KeyError, zipfile.BadZipFile) as exc:
            sys.exit(summary('bootstrap', 'error', EXIT_ENV, message=str(exc)))
    if sys.version_info[:2] == (3, 13):
        sys.path.insert(1, str(REPO / 'third_party/_downloads/analysis'))
    sys.exit(cli.main(sys.argv[1:]))
