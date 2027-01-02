#!/usr/bin/env bash
set -euo pipefail

BUILD_DIR="icalingua-bridge-oicq/build"
LLBOT_TGZ="${LLBOT_PLUGIN_TGZ:-}"
WORKFLOW_FILE="nightly-release.yml"
RELEASE_TAG="nightly"
BRANCH="${GITHUB_REF_NAME:-}"
SKIP_UPLOAD="0"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --build-dir)
      BUILD_DIR="${2:-}"
      shift 2
      ;;
    --llbot-tgz)
      LLBOT_TGZ="${2:-}"
      shift 2
      ;;
    --workflow-file)
      WORKFLOW_FILE="${2:-}"
      shift 2
      ;;
    --tag)
      RELEASE_TAG="${2:-nightly}"
      shift 2
      ;;
    --branch)
      BRANCH="${2:-}"
      shift 2
      ;;
    --skip-upload)
      SKIP_UPLOAD="1"
      shift
      ;;
    *)
      echo "Unknown argument: $1" >&2
      exit 1
      ;;
  esac
done

if [[ ! -d "$BUILD_DIR" ]]; then
  echo "Build directory not found: $BUILD_DIR" >&2
  exit 1
fi

REPO="${GITHUB_REPOSITORY:-7yunluo/Hikaria-Bifrost}"
COMMIT_SHA="${GITHUB_SHA:-$(git rev-parse HEAD 2>/dev/null || echo '')}"
COMMIT_EPOCH="$(git show -s --format=%ct HEAD 2>/dev/null || echo 0)"
COMMIT_TITLE="$(git show -s --format=%s HEAD 2>/dev/null || echo '')"
COMMIT_AUTHOR="$(git show -s --format=%an HEAD 2>/dev/null || echo '')"
RUN_ID="${GITHUB_RUN_ID:-0}"
RUN_NUMBER="${GITHUB_RUN_NUMBER:-0}"
UPDATED_EPOCH="$(date -u +%s)"

if [[ -z "$BRANCH" ]]; then
  BRANCH="$(git rev-parse --abbrev-ref HEAD 2>/dev/null || echo 'develop')"
fi
if [[ "$BRANCH" == "HEAD" || -z "$BRANCH" ]]; then
  BRANCH="develop"
fi

STAGE_DIR="${RUNNER_TEMP:-/tmp}/hikaria-bifrost-nightly"
BUNDLE_STAGE_DIR="${STAGE_DIR}/bundle"
rm -rf "$STAGE_DIR"
mkdir -p "$BUNDLE_STAGE_DIR"

# Strictly stage ONLY the required runtime build artifacts (excluding *.map and data/)
REQUIRED_FILES=(
  "index.js"
  "dbWorker.js"
  "keygen.mjs"
  "package.json"
  "build-info.json"
)

for rel in "${REQUIRED_FILES[@]}"; do
  src="${BUILD_DIR}/${rel}"
  if [[ ! -f "$src" ]]; then
    echo "Missing required build artifact: $src" >&2
    exit 1
  fi
  cp "$src" "${BUNDLE_STAGE_DIR}/${rel}"
done

if [[ ! -d "${BUILD_DIR}/static" ]]; then
  echo "Missing required build directory: ${BUILD_DIR}/static" >&2
  exit 1
fi
cp -R "${BUILD_DIR}/static" "${BUNDLE_STAGE_DIR}/static"

# Defensively strip any sourcemap or stray data directory from staged bundle
find "$BUNDLE_STAGE_DIR" -type f -name '*.map' -delete
rm -rf "${BUNDLE_STAGE_DIR}/data"

BUNDLE_NAME="hikaria-bifrost-nightly-build.tar.gz"
BUNDLE_PATH="${STAGE_DIR}/${BUNDLE_NAME}"
tar -czf "$BUNDLE_PATH" -C "$BUNDLE_STAGE_DIR" \
  index.js \
  dbWorker.js \
  static \
  keygen.mjs \
  package.json \
  build-info.json

# Verify archive entries strictly exclude *.map, data/, absolute paths, and path traversal
ARCHIVE_ENTRIES="$(tar -tzf "$BUNDLE_PATH")"
if printf '%s\n' "$ARCHIVE_ENTRIES" | grep -Eq '\.map$'; then
  echo "Unexpected sourcemap entry in ${BUNDLE_NAME}" >&2
  exit 1
fi
if printf '%s\n' "$ARCHIVE_ENTRIES" | grep -Eq '^(\./)?data(/|$)'; then
  echo "Unexpected data/ entry in ${BUNDLE_NAME}" >&2
  exit 1
fi
if printf '%s\n' "$ARCHIVE_ENTRIES" | grep -Eq '(^/|(^|/)\.\.(/|$))'; then
  echo "Unsafe path entry detected in ${BUNDLE_NAME}" >&2
  exit 1
fi

declare -a STAGED_FILES=("$BUNDLE_PATH")
ASSET_SPECS="${BUNDLE_NAME}|bridge_bundle|${BUNDLE_PATH}"

if [[ -n "$LLBOT_TGZ" ]]; then
  if [[ ! -f "$LLBOT_TGZ" ]]; then
    echo "Specified LLBot plugin tarball not found: $LLBOT_TGZ" >&2
    exit 1
  fi
  if tar -tzf "$LLBOT_TGZ" | grep -Eq '\.map$'; then
    echo "Unexpected sourcemap entry in LLBot plugin tarball: $LLBOT_TGZ" >&2
    exit 1
  fi
  LLBOT_TARGET_NAME="hikaria-bifrost-llbot-plugin-nightly.tgz"
  LLBOT_STAGED_PATH="${STAGE_DIR}/${LLBOT_TARGET_NAME}"
  cp "$LLBOT_TGZ" "$LLBOT_STAGED_PATH"
  STAGED_FILES+=("$LLBOT_STAGED_PATH")
  ASSET_SPECS="${ASSET_SPECS}"$'\n'"${LLBOT_TARGET_NAME}|llbot_plugin|${LLBOT_STAGED_PATH}"
fi

MANIFEST_NAME="build-meta-bifrost.json"
MANIFEST_PATH="${STAGE_DIR}/${MANIFEST_NAME}"

export REPO RELEASE_TAG RUN_ID RUN_NUMBER COMMIT_EPOCH UPDATED_EPOCH COMMIT_SHA COMMIT_TITLE COMMIT_AUTHOR WORKFLOW_FILE BRANCH BUILD_DIR ASSET_SPECS MANIFEST_PATH

node - <<'NODE'
const crypto = require('crypto')
const fs = require('fs')
const path = require('path')

const repo = process.env.REPO || '7yunluo/Hikaria-Bifrost'
const tag = process.env.RELEASE_TAG || 'nightly'
const runId = Number.parseInt(process.env.RUN_ID || '0', 10) || 0
const runNumber = Number.parseInt(process.env.RUN_NUMBER || '0', 10) || 0
const commitEpoch = Number.parseInt(process.env.COMMIT_EPOCH || '0', 10) || 0
const updatedEpoch = Number.parseInt(process.env.UPDATED_EPOCH || '0', 10) || Math.floor(Date.now() / 1000)
const buildDir = process.env.BUILD_DIR || 'icalingua-bridge-oicq/build'
const manifestPath = process.env.MANIFEST_PATH

const readJsonSafe = (p) => {
    try {
        return JSON.parse(fs.readFileSync(p, 'utf8'))
    } catch {
        return {}
    }
}

const buildInfo = readJsonSafe(path.join(buildDir, 'build-info.json'))
const buildPkg = readJsonSafe(path.join(buildDir, 'package.json'))
const bridgePkg = readJsonSafe(path.resolve(buildDir, '..', 'package.json'))

const commitSha = (process.env.COMMIT_SHA || buildInfo.commitSha || '').trim()
const shortSha = commitSha ? commitSha.slice(0, 7) : (buildInfo.shortSha || '').trim()
const versionName = String(buildInfo.packageVersion || buildPkg.version || bridgePkg.version || '').trim()
const protocolVersion = String(
    buildInfo.protocolVersion || bridgePkg.protocolVersion || versionName,
).trim()

const assetLines = (process.env.ASSET_SPECS || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)

const assets = assetLines.map((line) => {
    const [name, kind, filePath] = line.split('|')
    const buf = fs.readFileSync(filePath)
    const sha256 = crypto.createHash('sha256').update(buf).digest('hex').toLowerCase()
    return {
        name,
        kind,
        sizeBytes: buf.length,
        sha256,
        downloadUrl: `https://github.com/${repo}/releases/download/${tag}/${name}`,
    }
})

const workflowFile = process.env.WORKFLOW_FILE || 'nightly-release.yml'
const htmlUrl =
    runId > 0
        ? `https://github.com/${repo}/actions/runs/${runId}`
        : `https://github.com/${repo}/actions/workflows/${workflowFile}`

const manifest = {
    schemaVersion: 1,
    component: 'bifrost',
    versionName,
    protocolVersion,
    commitSha,
    shortSha,
    commitEpochSeconds: commitEpoch,
    commitTitle: process.env.COMMIT_TITLE || '',
    commitAuthor: process.env.COMMIT_AUTHOR || '',
    runId,
    runNumber,
    workflowFile,
    branch: process.env.BRANCH || 'develop',
    updatedEpochSeconds: updatedEpoch,
    htmlUrl,
    releaseTag: tag,
    assets,
}

fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
NODE

cat "$MANIFEST_PATH"

if [[ "$SKIP_UPLOAD" == "1" ]]; then
  echo "Skipping GitHub release upload (--skip-upload). Staged files in: $STAGE_DIR"
  exit 0
fi

ensure_release() {
  if gh release view "$RELEASE_TAG" >/dev/null 2>&1; then
    return 0
  fi
  gh release create "$RELEASE_TAG" \
    --prerelease \
    --title "Hikaria-Bifröst Nightly (CI Builds)" \
    --notes "由 GitHub Actions 自动构建并同步的 develop 分支滚动预构建包（Bridge 预构建包 + LLBot 插件包），供服务端零限流检测与安全一键更新使用。" \
    --target "$COMMIT_SHA" >/dev/null 2>&1 || true

  for attempt in 1 2 3 4 5; do
    if gh release view "$RELEASE_TAG" >/dev/null 2>&1; then
      return 0
    fi
    sleep 2
  done
  echo "Failed to ensure GitHub release '$RELEASE_TAG'" >&2
  return 1
}

upload_with_retry() {
  local attempt
  for attempt in 1 2 3 4; do
    if gh release upload "$RELEASE_TAG" "$@" --clobber; then
      return 0
    fi
    echo "gh release upload failed (attempt ${attempt}/4), retrying..." >&2
    sleep $((attempt * 3))
  done
  return 1
}

ensure_release
# Upload binary assets first, then manifest atomically
upload_with_retry "${STAGED_FILES[@]}"
upload_with_retry "$MANIFEST_PATH"
