#!/bin/sh
app_dir=${0%/*}
if [ "${1-}" = "--tui" ]; then
  shift
  exec "$app_dir/resources/tui/prism-tui" "$@"
fi
exec "$app_dir/prism-gui" "$@"
