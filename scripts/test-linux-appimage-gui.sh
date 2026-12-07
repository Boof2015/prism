#!/bin/sh
set -eu

app_run=$1
test_dir=$2
export XDG_CONFIG_HOME="$test_dir/config"
export XDG_CACHE_HOME="$test_dir/cache"
export XDG_DATA_HOME="$test_dir/data"
documents="$test_dir/Documents"
mkdir -p "$XDG_CONFIG_HOME" "$documents"
printf 'XDG_DOCUMENTS_DIR="%s"\n' "$documents" > "$XDG_CONFIG_HOME/user-dirs.dirs"

"$app_run" --no-sandbox &
gui_pid=$!
trap 'kill "$gui_pid" 2>/dev/null || :; wait "$gui_pid" 2>/dev/null || :' EXIT

wait_for_profile() {
  for attempt in $(seq 1 30); do
    if [ -s "$1" ]; then return; fi
    kill -0 "$gui_pid" || { echo "Prism exited before creating $1" >&2; exit 1; }
    sleep 1
  done
  echo "Timed out waiting for $1" >&2
  exit 1
}

# The renderer initializes the profile library when the GUI opens.
profiles="$documents/Prism Profiles"
wait_for_profile "$profiles/Default.prsm"
profile="$test_dir/Studio Mix.prsm"
printf '%s\n' '{"format":"prism-profile","version":1,"id":"appimage-smoke","name":"Studio Mix"}' > "$profile"
timeout 30 "$app_run" --no-sandbox "$profile"
wait_for_profile "$profiles/Studio Mix.prsm"
