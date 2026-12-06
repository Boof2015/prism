#!/bin/sh
set -eu

# Use the same filename architecture for DEB, RPM, AppImage and tar.gz.
arch=$(node -p process.arch)
exec electron-builder "$@" "--$arch" --publish never \
  "-c.linux.artifactName=\${name}-\${version}-linux-$arch.\${ext}"
