#!/usr/bin/env bash
#
# Provisions the TinyASR dictation files the opt-in build needs: the English
# v11 recogniser, its Silero VAD companion and their three licence texts.
#
# Every URL, revision, SHA-256 and byte size comes from the tracked
# `src-tauri/tinyasr-pins.json`; nothing is copied into this script. Model
# downloads always use the pinned Hugging Face revision, never `resolve/main`.
# Compressed bytes are verified before decompression, then the uncompressed
# file's SHA-256 and byte size are verified before an atomic rename into
# `src-tauri/models/tinyasr/`, which is gitignored. Nothing here is committed.
#
# Re-running is idempotent: when every staged file already matches its pin no
# download happens and no network request is made.
#
# Prints the environment a caller needs:
#
#   TINYASR_MODEL_PATH=/abs/path/to/en.tzf
#   TINYASR_VAD_PATH=/abs/path/to/silero_vad.onnx
#   TINYASR_LICENSE_PATH=/abs/path/to/LICENSE.tinyasr
#   TINYASR_WEIGHTS_LICENSE_PATH=/abs/path/to/LICENSE.tinyasr-model
#   TINYASR_VAD_LICENSE_PATH=/abs/path/to/LICENSE.silero-vad-onnx
set -euo pipefail

if [ "$#" -gt 0 ]; then
  echo "usage: provide-tinyasr-model.sh" >&2
  exit 2
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TAURI_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
PINS_PATH="${TAURI_DIR}/tinyasr-pins.json"
MODEL_DIR="${TAURI_DIR}/models/tinyasr"

if ! command -v python3 >/dev/null 2>&1; then
  echo "python3 is required to read ${PINS_PATH}." >&2
  exit 1
fi

# One parser call turns the pin JSON into shell-quoted variables. The JSON is
# a tracked repository file, and shlex.quote keeps every value single-quoted.
PIN_ASSIGNMENTS="$(python3 - "${PINS_PATH}" <<'PY'
import json
import shlex
import sys

with open(sys.argv[1], encoding="utf-8") as handle:
    pins = json.load(handle)

def emit(name, value):
    print(f"{name}={shlex.quote(str(value))}")

asr = pins["models"]["asr"]
vad = pins["models"]["vad"]
licences = pins["licences"]

emit("ASR_NAME", asr["name"])
emit("ASR_URL", asr["compressedUrl"])
emit("ASR_COMPRESSED_SHA256", asr["compressedSha256"])
emit("ASR_SHA256", asr["sha256"])
emit("ASR_SIZE", asr["size"])

emit("VAD_NAME", vad["name"])
emit("VAD_URL", vad["compressedUrl"])
emit("VAD_COMPRESSED_SHA256", vad["compressedSha256"])
emit("VAD_SHA256", vad["sha256"])
emit("VAD_SIZE", vad["size"])

for prefix, key in (
    ("TINYASR_LICENSE", "tinyasr"),
    ("TINYASR_WEIGHTS_LICENSE", "tinyasrModel"),
    ("TINYASR_VAD_LICENSE", "sileroVadOnnx"),
):
    licence = licences[key]
    emit(f"{prefix}_NAME", licence["fileName"])
    emit(f"{prefix}_URL", licence["url"])
    emit(f"{prefix}_SHA256", licence["sha256"])
    emit(f"{prefix}_SIZE", licence["size"])
PY
)"
eval "${PIN_ASSIGNMENTS}"

for required in \
  ASR_NAME ASR_URL ASR_COMPRESSED_SHA256 ASR_SHA256 ASR_SIZE \
  VAD_NAME VAD_URL VAD_COMPRESSED_SHA256 VAD_SHA256 VAD_SIZE \
  TINYASR_LICENSE_NAME TINYASR_LICENSE_URL TINYASR_LICENSE_SHA256 TINYASR_LICENSE_SIZE \
  TINYASR_WEIGHTS_LICENSE_NAME TINYASR_WEIGHTS_LICENSE_URL TINYASR_WEIGHTS_LICENSE_SHA256 TINYASR_WEIGHTS_LICENSE_SIZE \
  TINYASR_VAD_LICENSE_NAME TINYASR_VAD_LICENSE_URL TINYASR_VAD_LICENSE_SHA256 TINYASR_VAD_LICENSE_SIZE; do
  if [ -z "${!required:-}" ]; then
    echo "missing ${required} in ${PINS_PATH}" >&2
    exit 1
  fi
done

MODEL_PATH="${MODEL_DIR}/${ASR_NAME}"
VAD_PATH="${MODEL_DIR}/${VAD_NAME}"
TINYASR_LICENSE_PATH="${MODEL_DIR}/${TINYASR_LICENSE_NAME}"
TINYASR_WEIGHTS_LICENSE_PATH="${MODEL_DIR}/${TINYASR_WEIGHTS_LICENSE_NAME}"
TINYASR_VAD_LICENSE_PATH="${MODEL_DIR}/${TINYASR_VAD_LICENSE_NAME}"

for tool in curl gzip; do
  if ! command -v "${tool}" >/dev/null 2>&1; then
    echo "${tool} is required to provision the TinyASR model." >&2
    exit 1
  fi
done

sha256_file() {
  if command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{print $1}'
  else
    sha256sum "$1" | awk '{print $1}'
  fi
}

file_size() {
  wc -c < "$1" | tr -d '[:space:]'
}

verify_sha256() {
  local label="$1"
  local path="$2"
  local expected="$3"
  local actual

  actual="$(sha256_file "${path}")"
  if [ "${actual}" != "${expected}" ]; then
    echo "${label} SHA-256 mismatch for ${path}" >&2
    echo "expected: ${expected}" >&2
    echo "actual:   ${actual}" >&2
    return 1
  fi
}

verify_size() {
  local label="$1"
  local path="$2"
  local expected="$3"
  local actual

  actual="$(file_size "${path}")"
  if [ "${actual}" != "${expected}" ]; then
    echo "${label} size mismatch for ${path}" >&2
    echo "expected: ${expected}" >&2
    echo "actual:   ${actual}" >&2
    return 1
  fi
}

# A staged file is trusted only when it is a regular non-symlink file, is the
# pinned length and hashes to the pin. Used quietly for the idempotence check.
pin_matches() {
  local path="$1"
  local expected_sha="$2"
  local expected_size="$3"

  [ -f "${path}" ] && [ ! -L "${path}" ] || return 1
  [ "$(file_size "${path}")" = "${expected_size}" ] || return 1
  [ "$(sha256_file "${path}")" = "${expected_sha}" ]
}

is_verified() {
  pin_matches "${MODEL_PATH}" "${ASR_SHA256}" "${ASR_SIZE}" || return 1
  pin_matches "${VAD_PATH}" "${VAD_SHA256}" "${VAD_SIZE}" || return 1
  pin_matches "${TINYASR_LICENSE_PATH}" "${TINYASR_LICENSE_SHA256}" "${TINYASR_LICENSE_SIZE}" || return 1
  pin_matches "${TINYASR_WEIGHTS_LICENSE_PATH}" "${TINYASR_WEIGHTS_LICENSE_SHA256}" "${TINYASR_WEIGHTS_LICENSE_SIZE}" || return 1
  pin_matches "${TINYASR_VAD_LICENSE_PATH}" "${TINYASR_VAD_LICENSE_SHA256}" "${TINYASR_VAD_LICENSE_SIZE}" || return 1
}

# Download the compressed artifact, verify its compressed SHA-256 before any
# decompression, unpack to a temp file in the same directory, then verify the
# unpacked size and SHA-256 before the atomic rename.
fetch_verified_model() {
  local label="$1"
  local url="$2"
  local compressed_sha="$3"
  local unpacked_sha="$4"
  local unpacked_size="$5"
  local destination="$6"
  local compressed
  local unpacked

  compressed="$(mktemp "${MODEL_DIR}/.tinyasr-compressed.XXXXXX")"
  unpacked="$(mktemp "${MODEL_DIR}/.tinyasr-unpacked.XXXXXX")"
  if ! curl -fL --retry 3 --retry-all-errors --retry-delay 2 -o "${compressed}" "${url}"; then
    rm -f "${compressed}" "${unpacked}"
    return 1
  fi
  if ! verify_sha256 "${label} compressed" "${compressed}" "${compressed_sha}"; then
    rm -f "${compressed}" "${unpacked}"
    return 1
  fi
  if ! gzip -dc "${compressed}" > "${unpacked}"; then
    echo "${label} could not be decompressed" >&2
    rm -f "${compressed}" "${unpacked}"
    return 1
  fi
  rm -f "${compressed}"
  if ! verify_size "${label}" "${unpacked}" "${unpacked_size}" \
    || ! verify_sha256 "${label}" "${unpacked}" "${unpacked_sha}"; then
    rm -f "${unpacked}"
    return 1
  fi
  chmod 0644 "${unpacked}"
  mv -f "${unpacked}" "${destination}"
}

fetch_verified_file() {
  local label="$1"
  local url="$2"
  local expected_sha="$3"
  local expected_size="$4"
  local destination="$5"
  local temporary

  temporary="$(mktemp "${MODEL_DIR}/.tinyasr-download.XXXXXX")"
  if ! curl -fL --retry 3 --retry-all-errors --retry-delay 2 -o "${temporary}" "${url}"; then
    rm -f "${temporary}"
    return 1
  fi
  if ! verify_size "${label}" "${temporary}" "${expected_size}" \
    || ! verify_sha256 "${label}" "${temporary}" "${expected_sha}"; then
    rm -f "${temporary}"
    return 1
  fi
  chmod 0644 "${temporary}"
  mv -f "${temporary}" "${destination}"
}

if ! is_verified; then
  # Only this provider's own files are removed. Whisper, Kokoro and OCR live
  # in sibling directories and are never touched.
  mkdir -p "${MODEL_DIR}"
  rm -f "${MODEL_PATH}" "${VAD_PATH}" \
    "${TINYASR_LICENSE_PATH}" "${TINYASR_WEIGHTS_LICENSE_PATH}" "${TINYASR_VAD_LICENSE_PATH}"

  fetch_verified_model "TinyASR recognizer model" "${ASR_URL}" \
    "${ASR_COMPRESSED_SHA256}" "${ASR_SHA256}" "${ASR_SIZE}" "${MODEL_PATH}"
  fetch_verified_model "Silero VAD ONNX model" "${VAD_URL}" \
    "${VAD_COMPRESSED_SHA256}" "${VAD_SHA256}" "${VAD_SIZE}" "${VAD_PATH}"
  fetch_verified_file "TinyASR licence" "${TINYASR_LICENSE_URL}" \
    "${TINYASR_LICENSE_SHA256}" "${TINYASR_LICENSE_SIZE}" "${TINYASR_LICENSE_PATH}"
  fetch_verified_file "TinyASR model licence" "${TINYASR_WEIGHTS_LICENSE_URL}" \
    "${TINYASR_WEIGHTS_LICENSE_SHA256}" "${TINYASR_WEIGHTS_LICENSE_SIZE}" "${TINYASR_WEIGHTS_LICENSE_PATH}"
  fetch_verified_file "Silero VAD licence" "${TINYASR_VAD_LICENSE_URL}" \
    "${TINYASR_VAD_LICENSE_SHA256}" "${TINYASR_VAD_LICENSE_SIZE}" "${TINYASR_VAD_LICENSE_PATH}"
fi

if ! is_verified; then
  echo "TinyASR files failed verification after provisioning." >&2
  exit 1
fi

echo "TINYASR_MODEL_PATH=${MODEL_PATH}"
echo "TINYASR_VAD_PATH=${VAD_PATH}"
echo "TINYASR_LICENSE_PATH=${TINYASR_LICENSE_PATH}"
echo "TINYASR_WEIGHTS_LICENSE_PATH=${TINYASR_WEIGHTS_LICENSE_PATH}"
echo "TINYASR_VAD_LICENSE_PATH=${TINYASR_VAD_LICENSE_PATH}"
