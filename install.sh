#!/usr/bin/env sh
set -eu

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
TARGET_DIR="${HOME}/.gemini/config/plugins/agy-powertools-mods-cache-tool"

echo "Installing Cache Timer to ${TARGET_DIR}..."
rm -rf "${TARGET_DIR}"
mkdir -p "${TARGET_DIR}/assets" "${TARGET_DIR}/sidecars/cache-monitor"

cp "${SCRIPT_DIR}/plugin.json" "${TARGET_DIR}/plugin.json"
cp "${SCRIPT_DIR}/README.md" "${TARGET_DIR}/README.md"
cp "${SCRIPT_DIR}/LICENSE" "${TARGET_DIR}/LICENSE"
cp "${SCRIPT_DIR}/assets/logo.svg" "${TARGET_DIR}/assets/logo.svg"
cp "${SCRIPT_DIR}/sidecars/cache-monitor/"* "${TARGET_DIR}/sidecars/cache-monitor/"

echo "Installed agy-powertools-mods-cache-tool successfully."
echo "Restart Antigravity (or toggle the plugin in Customizations -> Plugins) if the sidecar does not reload automatically."
