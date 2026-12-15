#!/usr/bin/env bash
# Validate the public product links in config/Distribution.xcconfig; --release requires download and feedback.
set -euo pipefail

release=0
if [[ "${1:-}" == "--release" ]]; then
    release=1
    shift
fi
[[ $# -eq 1 ]] || { echo "usage: $0 [--release] <Distribution.xcconfig>" >&2; exit 64; }
config="$1"
[[ -f "$config" && ! -L "$config" ]] || { echo "missing or unsafe Distribution.xcconfig: $config" >&2; exit 3; }

prefix='https:/$()/'
for key in TRON_DOWNLOAD_URL TRON_FEEDBACK_URL TRON_TESTFLIGHT_URL; do
    values=()
    while IFS= read -r line; do values+=("$line"); done < <(sed -nE "s/^[[:space:]]*${key}[[:space:]]*=[[:space:]]*(.*[^[:space:]])?[[:space:]]*\$/\\1/p" "$config")
    [[ ${#values[@]} -eq 1 ]] || { echo "Distribution.xcconfig must contain exactly one $key assignment" >&2; exit 3; }
    value="${values[0]}"
    if [[ -z "$value" ]]; then
        if ((release)) && [[ "$key" != TRON_TESTFLIGHT_URL ]]; then
            echo "Release builds require $key in Distribution.xcconfig" >&2
            exit 3
        fi
        continue
    fi
    rest="${value#"$prefix"}"
    [[ "$value" == "$prefix"* && "$rest" =~ ^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+(/[A-Za-z0-9._~/-]*)?$ ]] || {
        echo "$key must be one HTTPS URL in xcconfig form (https:/\$()/host/path)" >&2
        exit 3
    }
done
