#!/usr/bin/env bash
# Build the forked Java KT v2 auditor. Usage: ./build.sh [test] [package]
set -euo pipefail
cd "$(dirname "$0")"

export MAVEN_OPTS="${MAVEN_OPTS:--Xmx1g}"
if [[ $# -eq 0 ]]; then
  exec ./mvnw -B -DskipTests package
fi
if [[ "$1" == "test" ]]; then
  shift
  exec ./mvnw -B test "$@"
fi
exec ./mvnw -B "$@"
