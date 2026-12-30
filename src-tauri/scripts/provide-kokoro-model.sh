#!/usr/bin/env bash
#
# Provisions the on-device read-aloud voice for a desktop bundle.
#
# Desktop only. A phone has no bundled voice any more: the Android APK carries no
# Kokoro weights, no voices, no tokens and no lexicon, and every spoken sentence
# there is a request to the sealed model service. This script is not run for an
# Android build and its files are not in the Android resource list. See
# `docs/voice.md`.
#
# The engine is Kokoro-82M, run through Cottage's own ONNX Runtime session. The
# four files it needs are fetched once, verified against hard-coded SHA-256
# values, and kept in `src-tauri/models/kokoro/`, which is gitignored. The
# installed app never downloads any of it: the bundle carries the verified
# files, so read-aloud works offline and the voice path opens no socket.
#
# Upstream:
#   - Weights: hexgrad/Kokoro-82M, Apache License 2.0, an 82M-parameter
#     StyleTTS2 model. Converted to ONNX in full fp32 by the sherpa-onnx
#     project; that multi-language release is pinned by commit below.
#   - Model files: csukuangfj/kokoro-multi-lang-v1_0 on Hugging Face at
#     revision f7b96bb6bef5c5da4d3aa4f4e0498fbbf62dc78b, Apache License 2.0.
#     The model card states the licence and the repository carries its own
#     `LICENSE`, which is fetched as `LICENSE.sherpa-onnx-model`.
#   - Voice embeddings: `voices.bin` from the same release, 54 speakers of
#     510 x 1 x 256 float32 style rows.
#   - Text front end: `tokens.txt` (the phoneme vocabulary) and
#     `lexicon-us-en.txt` (word to phoneme, derived from the CMU pronouncing
#     dictionary) from the same release. Cottage's own front end reads them, so
#     nothing here is phonemised by a GPL engine: no espeak-ng, no Piper.
#   - Weights licence: https://github.com/hexgrad/kokoro `LICENSE` at commit
#     c5a6658a43c3cdbea4d6d062d929dad6cbdf9fb9, fetched as `LICENSE.kokoro`.
#     It covers the model itself, which the release's own licence does not.
#
# This pin is fp32 on purpose, and the choice costs size. Measured on one
# machine (Apple M4, macOS, the same sentence, the same harness), fp32
# synthesised it in 606-637 ms (real-time factor 0.25-0.26) while the earlier
# int8 export took 1191-1267 ms (0.49-0.52), and the product owner judged fp32
# cleaner by ear. The model grows from 114 MB to 326 MB (325,560,556 bytes),
# which takes the desktop app from about 354 MB installed to about 531 MB. The
# Android bundle does not carry it, so the choice no longer costs the phone an
# APK size. A desktop build that cannot afford that should pin its own release
# rather than re-quantise this one.
#
# Every URL is pinned to an immutable revision. A moving branch would let an
# upstream re-upload or licence-year edit break the build even though the hash
# check would still pass.
#
# The files are fetched at build time, never committed, and never downloaded by
# the installed app.
#
# Prints the environment a caller needs:
#
#   KOKORO_MODEL_PATH=/abs/path/to/model.onnx
#   KOKORO_VOICES_PATH=/abs/path/to/voices.bin
#   KOKORO_TOKENS_PATH=/abs/path/to/tokens.txt
#   KOKORO_LEXICON_PATH=/abs/path/to/lexicon-us-en.txt
#   KOKORO_MODEL_LICENSE_PATH=/abs/path/to/LICENSE.sherpa-onnx-model
#   KOKORO_WEIGHTS_LICENSE_PATH=/abs/path/to/LICENSE.kokoro
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

TAURI_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
MODEL_DIR="${TAURI_DIR}/models/kokoro"

# The sherpa-onnx release the ONNX export comes from, at the commit the
# revision resolves to. Both halves are recorded so a human can find it.
KOKORO_RELEASE_REPO="csukuangfj/kokoro-multi-lang-v1_0"
KOKORO_RELEASE_COMMIT="f7b96bb6bef5c5da4d3aa4f4e0498fbbf62dc78b"
KOKORO_RELEASE_BASE="https://huggingface.co/${KOKORO_RELEASE_REPO}/resolve/${KOKORO_RELEASE_COMMIT}"

KOKORO_MODEL_FILE="model.onnx"
KOKORO_MODEL_SHA256="b40f62b166ac8164b0627ef48a0b358eda0985e272fb03ef5252e7206305da11"

KOKORO_VOICES_FILE="voices.bin"
KOKORO_VOICES_SHA256="1c5a5b983d3d50d8586d437a51f3faa2da7919ce76a013c081e65671a3447c29"

KOKORO_TOKENS_FILE="tokens.txt"
KOKORO_TOKENS_SHA256="6ebb6bb288f20f3ae8d004d3c2ca27697da27c037d75e81a60e2a6a663f95425"

KOKORO_LEXICON_FILE="lexicon-us-en.txt"
KOKORO_LEXICON_SHA256="7daaab53a181be9885b853a8582bf1838186317e5dadacbcef9c426d6fa0da14"

KOKORO_MODEL_LICENSE_FILE="LICENSE.sherpa-onnx-model"
KOKORO_MODEL_LICENSE_SHA256="cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30"

KOKORO_WEIGHTS_LICENSE_FILE="LICENSE.kokoro"
KOKORO_WEIGHTS_LICENSE_SHA256="c71d239df91726fc519c6eb72d318ec65820627232b2f796219e87dcf35d0ab4"
KOKORO_WEIGHTS_LICENSE_URL="https://raw.githubusercontent.com/hexgrad/kokoro/c5a6658a43c3cdbea4d6d062d929dad6cbdf9fb9/LICENSE"

# Files a previous pin wrote into this directory. They are removed when this
# pin has to refetch, so an upgrade does not leave the old int8 model on disk.
KOKORO_RETIRED_FILES="model.int8.onnx"

if ! command -v curl >/dev/null 2>&1; then
  echo "curl is required to provision the read-aloud voice." >&2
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

is_verified() {
  [ -f "${MODEL_DIR}/${KOKORO_MODEL_FILE}" ] || return 1
  [ -f "${MODEL_DIR}/${KOKORO_VOICES_FILE}" ] || return 1
  [ -f "${MODEL_DIR}/${KOKORO_TOKENS_FILE}" ] || return 1
  [ -f "${MODEL_DIR}/${KOKORO_LEXICON_FILE}" ] || return 1
  [ -f "${MODEL_DIR}/${KOKORO_MODEL_LICENSE_FILE}" ] || return 1
  [ -f "${MODEL_DIR}/${KOKORO_WEIGHTS_LICENSE_FILE}" ] || return 1
  verify_sha256 "voice model" "${MODEL_DIR}/${KOKORO_MODEL_FILE}" "${KOKORO_MODEL_SHA256}" >/dev/null 2>&1 || return 1
  verify_sha256 "voice embeddings" "${MODEL_DIR}/${KOKORO_VOICES_FILE}" "${KOKORO_VOICES_SHA256}" >/dev/null 2>&1 || return 1
  verify_sha256 "voice tokens" "${MODEL_DIR}/${KOKORO_TOKENS_FILE}" "${KOKORO_TOKENS_SHA256}" >/dev/null 2>&1 || return 1
  verify_sha256 "voice lexicon" "${MODEL_DIR}/${KOKORO_LEXICON_FILE}" "${KOKORO_LEXICON_SHA256}" >/dev/null 2>&1 || return 1
  verify_sha256 "voice model licence" "${MODEL_DIR}/${KOKORO_MODEL_LICENSE_FILE}" "${KOKORO_MODEL_LICENSE_SHA256}" >/dev/null 2>&1 || return 1
  verify_sha256 "voice weights licence" "${MODEL_DIR}/${KOKORO_WEIGHTS_LICENSE_FILE}" "${KOKORO_WEIGHTS_LICENSE_SHA256}" >/dev/null 2>&1 || return 1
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
  # desktop user must be world-readable, or every utterance fails at load.
  chmod 0644 "${temporary}"
  mv "${temporary}" "${destination}"
}

# A file from an earlier pin is replaced rather than reported: the build is the
# only thing that reads this directory, so a mismatch is a stale download. Only
# this script's own files are removed; anything else a checkout left here stays.
if ! is_verified; then
  for retired in ${KOKORO_RETIRED_FILES}; do
    rm -f "${MODEL_DIR}/${retired}"
  done
  rm -f \
    "${MODEL_DIR}/${KOKORO_MODEL_FILE}" \
    "${MODEL_DIR}/${KOKORO_VOICES_FILE}" \
    "${MODEL_DIR}/${KOKORO_TOKENS_FILE}" \
    "${MODEL_DIR}/${KOKORO_LEXICON_FILE}" \
    "${MODEL_DIR}/${KOKORO_MODEL_LICENSE_FILE}" \
    "${MODEL_DIR}/${KOKORO_WEIGHTS_LICENSE_FILE}"
  mkdir -p "${MODEL_DIR}"

  fetch_verified "voice model" \
    "${KOKORO_RELEASE_BASE}/${KOKORO_MODEL_FILE}" "${KOKORO_MODEL_SHA256}" \
    "${MODEL_DIR}/${KOKORO_MODEL_FILE}"
  fetch_verified "voice embeddings" \
    "${KOKORO_RELEASE_BASE}/${KOKORO_VOICES_FILE}" "${KOKORO_VOICES_SHA256}" \
    "${MODEL_DIR}/${KOKORO_VOICES_FILE}"
  fetch_verified "voice tokens" \
    "${KOKORO_RELEASE_BASE}/${KOKORO_TOKENS_FILE}" "${KOKORO_TOKENS_SHA256}" \
    "${MODEL_DIR}/${KOKORO_TOKENS_FILE}"
  fetch_verified "voice lexicon" \
    "${KOKORO_RELEASE_BASE}/${KOKORO_LEXICON_FILE}" "${KOKORO_LEXICON_SHA256}" \
    "${MODEL_DIR}/${KOKORO_LEXICON_FILE}"
  fetch_verified "voice model licence" \
    "${KOKORO_RELEASE_BASE}/LICENSE" "${KOKORO_MODEL_LICENSE_SHA256}" \
    "${MODEL_DIR}/${KOKORO_MODEL_LICENSE_FILE}"
  fetch_verified "voice weights licence" \
    "${KOKORO_WEIGHTS_LICENSE_URL}" "${KOKORO_WEIGHTS_LICENSE_SHA256}" \
    "${MODEL_DIR}/${KOKORO_WEIGHTS_LICENSE_FILE}"
fi

is_verified

echo "KOKORO_MODEL_PATH=${MODEL_DIR}/${KOKORO_MODEL_FILE}"
echo "KOKORO_VOICES_PATH=${MODEL_DIR}/${KOKORO_VOICES_FILE}"
echo "KOKORO_TOKENS_PATH=${MODEL_DIR}/${KOKORO_TOKENS_FILE}"
echo "KOKORO_LEXICON_PATH=${MODEL_DIR}/${KOKORO_LEXICON_FILE}"
echo "KOKORO_MODEL_LICENSE_PATH=${MODEL_DIR}/${KOKORO_MODEL_LICENSE_FILE}"
echo "KOKORO_WEIGHTS_LICENSE_PATH=${MODEL_DIR}/${KOKORO_WEIGHTS_LICENSE_FILE}"
