#!/usr/bin/env bash
# Sync MagicRule rule lists into this mirror. Fails loudly without touching
# existing files when a source cannot be fetched or fails validation.
set -euo pipefail
cd "$(dirname "$0")"
mkdir -p rules
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
fail=0
while read -r url; do
  [ -n "$url" ] || continue
  f="rules/$(basename "$url")"
  out="$tmp/$(basename "$url")"
  if ! curl -fsSL --retry 3 --retry-delay 5 -m 120 -A "Mozilla/5.0" -o "$out" "$url"; then
    echo "FETCH FAILED: $url" >&2; fail=1; continue
  fi
  if ! head -n 1 "$out" | grep -q "^# NAME:"; then
    echo "BAD HEADER: $url" >&2; fail=1; continue
  fi
  new_lines=$(wc -l < "$out")
  if [ "$new_lines" -lt 5 ]; then
    echo "TOO SHORT ($new_lines lines): $url" >&2; fail=1; continue
  fi
  if [ -f "$f" ]; then
    old_lines=$(wc -l < "$f")
    if [ "$old_lines" -gt 100 ] && [ "$new_lines" -lt $((old_lines / 2)) ]; then
      echo "SHRANK TOO MUCH ($old_lines -> $new_lines): $url" >&2; fail=1; continue
    fi
  fi
  mv "$out" "$f"
  echo "OK $f ($new_lines lines)"
done < urls.txt
exit "$fail"
