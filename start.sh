#!/bin/sh
export SSA_WORK_DIR="${SSA_WORK_DIR:-/tmp/ssa}"
mkdir -p "$SSA_WORK_DIR"
node server/db-cli.js setup || echo "DB setup failed - check DB_* settings"
python3 analytics/service.py &
exec node server/server.js