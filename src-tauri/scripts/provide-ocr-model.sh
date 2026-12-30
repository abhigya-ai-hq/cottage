#!/usr/bin/env bash
#
# Provisions the on-device OCR models for a native bundle.
#
# The desktop, Android and iOS shells parse PDFs and scanned pages on the
# device. A scanned PDF needs the three PP-OCRv4 files below; they are fetched
# once at build time, verified against hard-coded SHA-256 values, and kept in
# `src-tauri/models/ocr/`, which is gitignored. The installed app never
# downloads any of them: the bundle carries the verified files, so reading a
# scanned PDF opens no socket and works offline.
#
# Upstream:
#   - Detection weights: PP-OCRv4 `ch_PP-OCRv4_det_infer.onnx` from
#     `SWHL/RapidOCR` on Hugging Face at revision
#     1cfba2e90fc938db55889873735088de210cc173, Apache License 2.0. The
#     RapidOCR repository carries its own `LICENSE`, fetched as
#     `LICENSE.rapidocr` from commit
#     ece63a28fe00c36b0872325068774fbc1d189b09.
#   - English recognition weights and dictionary: `rec.onnx` and `en_dict.txt`
#     from `monkt/paddleocr-onnx` at revision
#     7b02d0a30a07ba2b92ad1ff5a8941ae2c633de65, Apache License 2.0. They are
#     derived from PaddleOCR, whose `LICENSE` is fetched as `LICENSE.paddleocr`
#     from commit b9da97bea9db53ea5cbb1c32bf5c53b9d09be7b1.
#
# Every URL is pinned to an immutable revision. The files are fetched at build
# time, never committed, and never downloaded by the installed app.
#
# Re-running is idempotent: a file that matches its pin is not fetched again.
#
# Prints the paths a caller needs:
#
#   OCR_DET_PATH=/abs/path/to/det.onnx
#   OCR_REC_PATH=/abs/path/to/rec.onnx
#   OCR_DICT_PATH=/abs/path/to/en_dict.txt
#   OCR_RAPIDOCR_LICENSE_PATH=/abs/path/to/LICENSE.rapidocr
#   OCR_PADDLEOCR_LICENSE_PATH=/abs/path/to/LICENSE.paddleocr
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TAURI_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
MODEL_DIR="${TAURI_DIR}/models/ocr"

OCR_RAPIDOCR_BASE="https://huggingface.co/SWHL/RapidOCR/resolve/1cfba2e90fc938db55889873735088de210cc173"
OCR_PADDLEOCR_BASE="https://huggingface.co/monkt/paddleocr-onnx/resolve/7b02d0a30a07ba2b92ad1ff5a8941ae2c633de65"

OCR_DET_FILE="det.onnx"
OCR_DET_SHA256="d2a7720d45a54257208b1e13e36a8479894cb74155a5efe29462512d42f49da9"

OCR_REC_FILE="rec.onnx"
OCR_REC_SHA256="4e16deb22c4da6468bdca539b2cd3c8687825538b67109177c47d359ab994cd7"

OCR_DICT_FILE="en_dict.txt"
OCR_DICT_SHA256="e025a66d31f327ba0c232e03f407ae8d105e1e709e7ccb3f408aa778c24e70d6"

OCR_RAPIDOCR_LICENSE_FILE="LICENSE.rapidocr"
OCR_RAPIDOCR_LICENSE_SHA256="3e0af25fdd06aa9586ae97adb00ea927ebe5a3805ac77d2d3a81ce5f55693333"
OCR_RAPIDOCR_LICENSE_URL="https://raw.githubusercontent.com/RapidAI/RapidOCR/ece63a28fe00c36b0872325068774fbc1d189b09/LICENSE"

OCR_PADDLEOCR_LICENSE_FILE="LICENSE.paddleocr"
OCR_PADDLEOCR_LICENSE_SHA256="3840c5c0c61c294264d2dd77b8777be6ddd90121ef4e0e64abcd22edea581d6e"
OCR_PADDLEOCR_LICENSE_URL="https://raw.githubusercontent.com/PaddlePaddle/PaddleOCR/b9da97bea9db53ea5cbb1c32bf5c53b9d09be7b1/LICENSE"

RAPIDOCR_LICENSE_PATH="${MODEL_DIR}/${OCR_RAPIDOCR_LICENSE_FILE}"
PADDLEOCR_LICENSE_PATH="${MODEL_DIR}/${OCR_PADDLEOCR_LICENSE_FILE}"

if ! command -v curl >/dev/null 2>&1; then
  echo "curl is required to provision the OCR models." >&2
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
  [ -f "${MODEL_DIR}/${OCR_DET_FILE}" ] || return 1
  [ -f "${MODEL_DIR}/${OCR_REC_FILE}" ] || return 1
  [ -f "${MODEL_DIR}/${OCR_DICT_FILE}" ] || return 1
  [ -f "${RAPIDOCR_LICENSE_PATH}" ] || return 1
  [ -f "${PADDLEOCR_LICENSE_PATH}" ] || return 1
  verify_sha256 "OCR detection model" "${MODEL_DIR}/${OCR_DET_FILE}" "${OCR_DET_SHA256}" >/dev/null 2>&1 || return 1
  verify_sha256 "OCR recognition model" "${MODEL_DIR}/${OCR_REC_FILE}" "${OCR_REC_SHA256}" >/dev/null 2>&1 || return 1
  verify_sha256 "OCR dictionary" "${MODEL_DIR}/${OCR_DICT_FILE}" "${OCR_DICT_SHA256}" >/dev/null 2>&1 || return 1
  verify_sha256 "RapidOCR licence" "${RAPIDOCR_LICENSE_PATH}" "${OCR_RAPIDOCR_LICENSE_SHA256}" >/dev/null 2>&1 || return 1
  verify_sha256 "PaddleOCR licence" "${PADDLEOCR_LICENSE_PATH}" "${OCR_PADDLEOCR_LICENSE_SHA256}" >/dev/null 2>&1 || return 1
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
  # desktop user must be world-readable, or every scanned PDF fails to load.
  chmod 0644 "${temporary}"
  mv "${temporary}" "${destination}"
}

if ! is_verified; then
  rm -f \
    "${MODEL_DIR}/${OCR_DET_FILE}" \
    "${MODEL_DIR}/${OCR_REC_FILE}" \
    "${MODEL_DIR}/${OCR_DICT_FILE}" \
    "${RAPIDOCR_LICENSE_PATH}" \
    "${PADDLEOCR_LICENSE_PATH}"
  mkdir -p "${MODEL_DIR}"

  fetch_verified "OCR detection model" \
    "${OCR_RAPIDOCR_BASE}/PP-OCRv4/ch_PP-OCRv4_det_infer.onnx" "${OCR_DET_SHA256}" \
    "${MODEL_DIR}/${OCR_DET_FILE}"
  fetch_verified "OCR recognition model" \
    "${OCR_PADDLEOCR_BASE}/languages/english/rec.onnx" "${OCR_REC_SHA256}" \
    "${MODEL_DIR}/${OCR_REC_FILE}"
  fetch_verified "OCR dictionary" \
    "${OCR_PADDLEOCR_BASE}/languages/english/dict.txt" "${OCR_DICT_SHA256}" \
    "${MODEL_DIR}/${OCR_DICT_FILE}"
  fetch_verified "RapidOCR licence" \
    "${OCR_RAPIDOCR_LICENSE_URL}" "${OCR_RAPIDOCR_LICENSE_SHA256}" \
    "${RAPIDOCR_LICENSE_PATH}"
  fetch_verified "PaddleOCR licence" \
    "${OCR_PADDLEOCR_LICENSE_URL}" "${OCR_PADDLEOCR_LICENSE_SHA256}" \
    "${PADDLEOCR_LICENSE_PATH}"
fi

is_verified

echo "OCR_DET_PATH=${MODEL_DIR}/${OCR_DET_FILE}"
echo "OCR_REC_PATH=${MODEL_DIR}/${OCR_REC_FILE}"
echo "OCR_DICT_PATH=${MODEL_DIR}/${OCR_DICT_FILE}"
echo "OCR_RAPIDOCR_LICENSE_PATH=${RAPIDOCR_LICENSE_PATH}"
echo "OCR_PADDLEOCR_LICENSE_PATH=${PADDLEOCR_LICENSE_PATH}"
