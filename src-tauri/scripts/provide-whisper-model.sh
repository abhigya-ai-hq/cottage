#!/usr/bin/env bash
#
# Provisions the desktop dictation files the bundle needs: the recogniser,
# runtime licence, weights licence, voice-activity model and its licence.
#
# Phones ship no speech model. Android and iOS use the OS on-device recogniser
# through `tauri-plugin-dictation`, so `tauri.android.conf.json` and
# `tauri.ios.conf.json` list no speech files and their builds never run this
# script. The Silero VAD gate is desktop-only too; the Android APK carries no
# VAD model. See `docs/voice-input.md` and `docs/android-build.md`.
#
# Files are fetched once, verified against hard-coded SHA-256 values, and kept
# in `src-tauri/models/`, which is gitignored. The installed app never downloads
# any of them: the bundle carries the verified files, so the paths that do run
# on the device open no socket.
#
# Whisper weights, runtime licence, and weights licence: OpenAI Whisper's
# multilingual `base` weights quantised to q5_1 by whisper.cpp, tag
# `5359861c739e955e79d9a303bcbc70fb988958b1` on Hugging Face
# `ggerganov/whisper.cpp`, MIT, with whisper.cpp's runtime licence and OpenAI's
# weights licence travelling beside it.
#
# Voice-activity model and licence: Silero VAD v5.1.2 converted to ggml by
# whisper.cpp, tag `9ffd54a1e1ee413ddf265af9913beaf518d1639b` on Hugging Face
# `ggml-org/whisper-vad`, MIT, with the Silero team's licence text pinned at
# `446da2ad95fc90d67a3b12e12ea3f5410b9b3ec4` in `snakers4/silero-vad`. The VAD
# gate is what keeps silence from reaching the desktop decoder; it is
# desktop-only and never ships in the Android APK.
#
# Re-running is idempotent: a file that matches its pin is not fetched again.
#
# Prints the environment a caller needs, in the same shape as the ONNX Runtime
# providers:
#
#   WHISPER_MODEL_PATH=/abs/path/to/ggml-base-q5_1.bin
#   WHISPER_MODEL_LICENSE_PATH=/abs/path/to/LICENSE.whisper.cpp
#   WHISPER_WEIGHTS_LICENSE_PATH=/abs/path/to/LICENSE.openai-whisper
#   WHISPER_VAD_MODEL_PATH=/abs/path/to/ggml-silero-v5.1.2.bin
#   WHISPER_VAD_LICENSE_PATH=/abs/path/to/LICENSE.silero-vad
set -euo pipefail

if [ "$#" -gt 0 ]; then
  echo "usage: provide-whisper-model.sh" >&2
  exit 2
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=whisper-model-pins.sh
source "${SCRIPT_DIR}/whisper-model-pins.sh"

TAURI_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
MODEL_DIR="${TAURI_DIR}/models"
MODEL_PATH="${MODEL_DIR}/${WHISPER_MODEL_FILE}"
RUNTIME_LICENSE_PATH="${MODEL_DIR}/LICENSE.whisper.cpp"
WEIGHTS_LICENSE_PATH="${MODEL_DIR}/LICENSE.openai-whisper"

# The VAD model is pinned here rather than in `whisper-model-pins.sh`: that file
# describes the recogniser, and this is the gate in front of it.
VAD_MODEL_FILE="ggml-silero-v5.1.2.bin"
VAD_MODEL_SHA256="29940d98d42b91fbd05ce489f3ecf7c72f0a42f027e4875919a28fb4c04ea2cf"
VAD_MODEL_URL="https://huggingface.co/ggml-org/whisper-vad/resolve/9ffd54a1e1ee413ddf265af9913beaf518d1639b/${VAD_MODEL_FILE}"
VAD_LICENSE_SHA256="2e63e9a38b6e8fc0c7bc37ce174caca1862870856c6daf5697cfb785e925520b"
VAD_LICENSE_URL="https://raw.githubusercontent.com/snakers4/silero-vad/446da2ad95fc90d67a3b12e12ea3f5410b9b3ec4/LICENSE"
VAD_MODEL_PATH="${MODEL_DIR}/${VAD_MODEL_FILE}"
VAD_LICENSE_PATH="${MODEL_DIR}/LICENSE.silero-vad"

if ! command -v curl >/dev/null 2>&1; then
  echo "curl is required to provision the dictation model." >&2
  exit 1
fi

sha256_file() {
  if command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{print $1}'
  else
    sha256sum "$1" | awk '{print $1}'
  fi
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

is_vad_verified() {
  [ -f "${VAD_MODEL_PATH}" ] && [ -f "${VAD_LICENSE_PATH}" ] || return 1
  verify_sha256 "voice-activity model" "${VAD_MODEL_PATH}" "${VAD_MODEL_SHA256}" >/dev/null 2>&1 || return 1
  verify_sha256 "voice-activity licence" "${VAD_LICENSE_PATH}" "${VAD_LICENSE_SHA256}" >/dev/null 2>&1 || return 1
}

is_verified() {
  [ -f "${MODEL_PATH}" ] && [ -f "${RUNTIME_LICENSE_PATH}" ] && [ -f "${WEIGHTS_LICENSE_PATH}" ] || return 1
  verify_sha256 "dictation model" "${MODEL_PATH}" "${WHISPER_MODEL_SHA256}" >/dev/null 2>&1 || return 1
  verify_sha256 "dictation runtime licence" "${RUNTIME_LICENSE_PATH}" "${WHISPER_RUNTIME_LICENSE_SHA256}" >/dev/null 2>&1 || return 1
  verify_sha256 "dictation weights licence" "${WEIGHTS_LICENSE_PATH}" "${WHISPER_WEIGHTS_LICENSE_SHA256}" >/dev/null 2>&1 || return 1
  is_vad_verified
}

fetch_verified() {
  local label="$1"
  local url="$2"
  local expected="$3"
  local destination="$4"
  local temporary

  temporary="$(mktemp "${MODEL_DIR}/.download.XXXXXX")"
  # Each failure path removes its temp; the move only happens after the hash
  # matches, so a partial or wrong file never becomes a file a later build
  # would accept. (A RETURN trap would be bash 4, and macOS ships 3.2.)
  if ! curl -fL --retry 3 --retry-all-errors --retry-delay 2 -o "${temporary}" "${url}"; then
    rm -f "${temporary}"
    return 1
  fi
  if ! verify_sha256 "${label}" "${temporary}" "${expected}"; then
    rm -f "${temporary}"
    return 1
  fi
  # `mktemp` creates 0600. A model the bundle installs as root and reads as the
  # desktop user must be world-readable, or every dictation fails at load.
  chmod 0644 "${temporary}"
  mv "${temporary}" "${destination}"
}

# A file from an earlier pin is replaced rather than reported: the build is the
# only thing that reads this directory, so a mismatch is a stale download. Only
# this provider's own files are removed; `models/kokoro/` belongs to the
# read-aloud provider and must survive a re-run of this one.
if ! is_verified; then
  rm -f "${MODEL_PATH}" "${RUNTIME_LICENSE_PATH}" "${WEIGHTS_LICENSE_PATH}" \
    "${VAD_MODEL_PATH}" "${VAD_LICENSE_PATH}"
  mkdir -p "${MODEL_DIR}"

  fetch_verified "dictation model" "${WHISPER_MODEL_URL}" "${WHISPER_MODEL_SHA256}" "${MODEL_PATH}"
  fetch_verified "dictation runtime licence" "${WHISPER_RUNTIME_LICENSE_URL}" "${WHISPER_RUNTIME_LICENSE_SHA256}" "${RUNTIME_LICENSE_PATH}"
  fetch_verified "dictation weights licence" "${WHISPER_WEIGHTS_LICENSE_URL}" "${WHISPER_WEIGHTS_LICENSE_SHA256}" "${WEIGHTS_LICENSE_PATH}"
  fetch_verified "voice-activity model" "${VAD_MODEL_URL}" "${VAD_MODEL_SHA256}" "${VAD_MODEL_PATH}"
  fetch_verified "voice-activity licence" "${VAD_LICENSE_URL}" "${VAD_LICENSE_SHA256}" "${VAD_LICENSE_PATH}"
fi

is_verified

echo "WHISPER_MODEL_PATH=${MODEL_PATH}"
echo "WHISPER_MODEL_LICENSE_PATH=${RUNTIME_LICENSE_PATH}"
echo "WHISPER_WEIGHTS_LICENSE_PATH=${WEIGHTS_LICENSE_PATH}"
echo "WHISPER_VAD_MODEL_PATH=${VAD_MODEL_PATH}"
echo "WHISPER_VAD_LICENSE_PATH=${VAD_LICENSE_PATH}"
