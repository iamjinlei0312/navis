#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_PKG_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
REPO_ROOT="$(cd "${APP_PKG_DIR}/../.." && pwd)"
CONFIGURATION="${1:-release}"

if [[ "${CONFIGURATION}" != "debug" && "${CONFIGURATION}" != "release" ]]; then
  echo "Usage: $0 [debug|release]" >&2
  exit 1
fi

if ! command -v node >/dev/null 2>&1; then
  echo "Error: node is required to bundle and verify navisd (need Node.js >= 26)." >&2
  exit 1
fi

NODE_VERSION_RAW="$(node -v)"
NODE_MAJOR="${NODE_VERSION_RAW#v}"
NODE_MAJOR="${NODE_MAJOR%%.*}"
if [[ ! "${NODE_MAJOR}" =~ ^[0-9]+$ ]] || (( NODE_MAJOR < 26 )); then
  echo "Error: navisd requires Node.js >= 26, found ${NODE_VERSION_RAW}." >&2
  exit 1
fi
echo "==> Verified Node.js runtime: ${NODE_VERSION_RAW}"

if [[ "${NAVIS_SKIP_DAEMON_BUILD:-0}" != "1" ]]; then
  echo "==> Building @navis/daemon and workspace dependencies..."
  (
    cd "${REPO_ROOT}"
    pnpm --filter @navis/daemon... build
  )
fi

echo "==> Building NavisApp (${CONFIGURATION})..."
cd "${APP_PKG_DIR}"
SWIFT_BUILD_EXTRA_ARGS=()
if [[ -n "${NAVIS_SWIFT_BUILD_FLAGS:-}" ]]; then
  # shellcheck disable=SC2206
  SWIFT_BUILD_EXTRA_ARGS=(${NAVIS_SWIFT_BUILD_FLAGS})
fi
swift build -c "${CONFIGURATION}" --product NavisApp ${SWIFT_BUILD_EXTRA_ARGS[@]+"${SWIFT_BUILD_EXTRA_ARGS[@]}"}

BIN_DIR="$(swift build -c "${CONFIGURATION}" --show-bin-path ${SWIFT_BUILD_EXTRA_ARGS[@]+"${SWIFT_BUILD_EXTRA_ARGS[@]}"})"
EXECUTABLE="${BIN_DIR}/NavisApp"

if [[ ! -x "${EXECUTABLE}" ]]; then
  echo "Error: Built executable not found at ${EXECUTABLE}" >&2
  exit 1
fi

APP_BUNDLE="${APP_PKG_DIR}/.build/Navis.app"
CONTENTS_DIR="${APP_BUNDLE}/Contents"
MACOS_DIR="${CONTENTS_DIR}/MacOS"
RESOURCES_DIR="${CONTENTS_DIR}/Resources"

echo "==> Assembling ${APP_BUNDLE}..."
rm -rf "${APP_BUNDLE}"
mkdir -p "${MACOS_DIR}" "${RESOURCES_DIR}"

cp "${EXECUTABLE}" "${MACOS_DIR}/NavisApp"
chmod +x "${MACOS_DIR}/NavisApp"

RESOURCE_BUNDLE="${BIN_DIR}/NavisApp_NavisApp.bundle"
if [[ ! -d "${RESOURCE_BUNDLE}" ]]; then
  echo "Error: Built SwiftPM resource bundle not found at ${RESOURCE_BUNDLE}" >&2
  exit 1
fi
echo "==> Copying SwiftPM resource bundle into ${RESOURCES_DIR}..."
cp -R "${RESOURCE_BUNDLE}" "${RESOURCES_DIR}/NavisApp_NavisApp.bundle"

BUNDLE_ASSETS_DIR="${APP_PKG_DIR}/Resources/Bundle"
APP_ICON_ICNS="${BUNDLE_ASSETS_DIR}/AppIcon.icns"
ASSETS_CAR="${BUNDLE_ASSETS_DIR}/Assets.car"

if [[ ! -f "${APP_ICON_ICNS}" ]]; then
  echo "Error: Required bundle asset missing at ${APP_ICON_ICNS}" >&2
  exit 1
fi
if [[ ! -f "${ASSETS_CAR}" ]]; then
  echo "Error: Required bundle asset missing at ${ASSETS_CAR}" >&2
  exit 1
fi

echo "==> Copying macOS AppIcon.icns and Assets.car into ${RESOURCES_DIR}..."
cp "${APP_ICON_ICNS}" "${RESOURCES_DIR}/AppIcon.icns"
cp "${ASSETS_CAR}" "${RESOURCES_DIR}/Assets.car"

echo "==> Staging self-contained navisd into ${RESOURCES_DIR}/navisd..."
node "${SCRIPT_DIR}/stage-navisd.mjs" "${REPO_ROOT}" "${RESOURCES_DIR}/navisd"

echo "==> Verifying required bundle resources in ${RESOURCES_DIR}..."
for req_dir in "NavisApp_NavisApp.bundle" "navisd"; do
  if [[ ! -d "${RESOURCES_DIR}/${req_dir}" ]]; then
    echo "Error: Required bundled directory missing at ${RESOURCES_DIR}/${req_dir}" >&2
    exit 1
  fi
done
for req_file in "AppIcon.icns" "Assets.car" "navisd/index.js"; do
  if [[ ! -f "${RESOURCES_DIR}/${req_file}" ]]; then
    echo "Error: Required bundled file missing at ${RESOURCES_DIR}/${req_file}" >&2
    exit 1
  fi
done

echo "==> Running /tmp standalone navisd smoke check (--port 0, GET /health, SIGTERM)..."
SMOKE_HOME="$(mktemp -d /tmp/navis-bundle-smoke.XXXXXX)"
SMOKE_LOG="${SMOKE_HOME}/smoke.log"
SMOKE_PID=""

cleanup_smoke() {
  if [[ -n "${SMOKE_PID}" ]] && kill -0 "${SMOKE_PID}" 2>/dev/null; then
    kill -TERM "${SMOKE_PID}" 2>/dev/null || true
    wait "${SMOKE_PID}" 2>/dev/null || true
  fi
  rm -rf "${SMOKE_HOME}"
}
trap cleanup_smoke EXIT

(
  cd /tmp
  node "${RESOURCES_DIR}/navisd/index.js" --help >/dev/null
)

(
  cd /tmp
  NAVIS_HOME="${SMOKE_HOME}" exec node "${RESOURCES_DIR}/navisd/index.js" --port 0 --host 127.0.0.1 --navis-home "${SMOKE_HOME}" >"${SMOKE_LOG}" 2>&1
) &
SMOKE_PID=$!

SMOKE_READY=0
for _ in $(seq 1 100); do
  if ! kill -0 "${SMOKE_PID}" 2>/dev/null; then
    echo "Error: Staged navisd exited prematurely during /tmp smoke check:" >&2
    cat "${SMOKE_LOG}" >&2 || true
    exit 1
  fi
  if [[ -f "${SMOKE_HOME}/daemon.json" ]]; then
    if node -e '
      const fs = require("node:fs");
      const info = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
      fetch(`http://127.0.0.1:${info.port}/health`)
        .then(async (res) => {
          if (res.status !== 200) process.exit(1);
          const body = await res.json();
          if (!body.ok || body.port !== info.port || body.pid !== info.pid) process.exit(1);
          process.exit(0);
        })
        .catch(() => process.exit(1));
    ' "${SMOKE_HOME}/daemon.json"; then
      SMOKE_READY=1
      break
    fi
  fi
  sleep 0.1
done

if [[ "${SMOKE_READY}" != "1" ]]; then
  echo "Error: Staged navisd failed GET /health smoke check within 10s:" >&2
  cat "${SMOKE_LOG}" >&2 || true
  exit 1
fi

kill -TERM "${SMOKE_PID}"
SMOKE_EXIT=0
wait "${SMOKE_PID}" || SMOKE_EXIT=$?
SMOKE_PID=""

if [[ "${SMOKE_EXIT}" != "0" ]]; then
  echo "Error: Staged navisd exited with non-zero status ${SMOKE_EXIT} on SIGTERM:" >&2
  cat "${SMOKE_LOG}" >&2 || true
  exit 1
fi

rm -rf "${SMOKE_HOME}"
trap - EXIT

cat > "${CONTENTS_DIR}/Info.plist" <<'EOF'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>en</string>
  <key>CFBundleDisplayName</key>
  <string>Navis</string>
  <key>CFBundleExecutable</key>
  <string>NavisApp</string>
  <key>CFBundleIconFile</key>
  <string>AppIcon</string>
  <key>CFBundleIconName</key>
  <string>AppIcon</string>
  <key>CFBundleIdentifier</key>
  <string>local.navis.app</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>Navis</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>0.1.0</string>
  <key>CFBundleVersion</key>
  <string>1</string>
  <key>LSMinimumSystemVersion</key>
  <string>15.0</string>
  <key>NSHighResolutionCapable</key>
  <true/>
  <key>NSPrincipalClass</key>
  <string>NSApplication</string>
  <key>NSAppTransportSecurity</key>
  <dict>
    <key>NSAllowsLocalNetworking</key>
    <true/>
  </dict>
</dict>
</plist>
EOF

echo "==> Ad-hoc code signing ${APP_BUNDLE}..."
codesign --force --deep --sign - "${APP_BUNDLE}"
codesign --verify --deep --strict "${APP_BUNDLE}"

echo "==> Bundle ready: ${APP_BUNDLE}"
