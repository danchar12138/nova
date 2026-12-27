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
    command = sys.argv[1] if len(sys.argv) > 1 else ''
    if (REPO / 'third_party/bootstrap.json').is_file() and command != '--version' and not {'--help', '-h'}.intersection(sys.argv[1:]):
        from nova_tools.cmd_fetch import activate, restore
        try:
            if command in ('api', 'docs', 'capabilities', 'check', 'search'):
                restore(REPO, {'node', 'typescript', 'crt'})
            elif command == 'build' and '--hooks' in sys.argv[2:]:
                activate(REPO, command)
            elif command not in ('ctl', 'inspect', 'job'):
                activate(REPO, command)
                if command not in ('new', 'fetch', 'workspace') or (command in ('new', 'workspace') and
                        not (REPO / 'SDK.json').is_file() and (command == 'workspace' or '--workspace' in sys.argv)):
                    restore(REPO)
        except (OSError, ValueError, KeyError, zipfile.BadZipFile) as exc:
            sys.exit(summary('bootstrap', 'error', EXIT_ENV, message=str(exc)))
    if sys.version_info[:2] == (3, 13):
        sys.path.insert(1, str(REPO / 'build/dependencies/analysis'))
    sys.exit(cli.main(sys.argv[1:]))
