#!/bin/sh
set -eu
task_installer=$(node -e 'const f=require("node:fs"),p=require("node:path");process.stdout.write(p.join(p.dirname(f.realpathSync(process.argv[1])),"install-posix.mjs"));' "$0")
exec node "$task_installer" "$@"
