#!/usr/bin/env sh
set -eu

KEEP_SETTINGS=0
for arg in "$@"; do
  if [ "$arg" = "--keep-settings" ]; then
    KEEP_SETTINGS=1
  fi
done

TARGET_DIR="${HOME}/.gemini/config/plugins/agy-powertools-mods-cache-tool"
DATA_DIR="${HOME}/.gemini/antigravity/plugin_data/agy-powertools-mods-cache-tool"

rm -rf "${TARGET_DIR}"
echo "Removed ${TARGET_DIR}"

if [ "${KEEP_SETTINGS}" -eq 0 ]; then
  rm -rf "${DATA_DIR}"
  echo "Removed ${DATA_DIR}"
else
  echo "Kept settings in ${DATA_DIR}"
fi
