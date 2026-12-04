#!/usr/bin/env bash
# OD-4 D1 — reset: teardown + setup in one command (the "one command" of
# AC-1.1). Leaves the twin running, freshly seeded, deterministic.
set -eu
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
bash "$HERE/teardown.sh"
exec bash "$HERE/setup.sh"
