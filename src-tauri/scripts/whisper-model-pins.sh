# Pins for the on-device dictation model.
#
# The model is OpenAI Whisper's multilingual `base` weights, converted to ggml
# and quantised to q5_1 by the whisper.cpp project. q5_1 is a lossy re-encoding:
# the numbers are not bit-identical to the original, only the language and the
# network are. Both the model and the runtime are MIT-licensed, and both licence
# texts travel with the model inside the bundle.
#
# Every URL is pinned to an immutable revision. A moving branch would let an
# upstream re-upload or licence-year edit break the build even though the hash
# check would still pass.
#
# The files are fetched at build time, never committed, and never downloaded by
# the installed app. See `docs/voice-input.md`.
WHISPER_MODEL_FILE="ggml-base-q5_1.bin"
WHISPER_MODEL_SHA256="422f1ae452ade6f30a004d7e5c6a43195e4433bc370bf23fac9cc591f01a8898"
WHISPER_MODEL_URL="https://huggingface.co/ggerganov/whisper.cpp/resolve/5359861c739e955e79d9a303bcbc70fb988958b1/${WHISPER_MODEL_FILE}"

# whisper.cpp / ggml, the runtime that decodes the model.
WHISPER_RUNTIME_LICENSE_SHA256="94f29bbed6a22c35b992c5c6ebf0e7c92f13b836b90f36f461c9cf2f0f1d010d"
WHISPER_RUNTIME_LICENSE_URL="https://raw.githubusercontent.com/ggerganov/whisper.cpp/197887742188b0ca0368e350b6815e57a80e1375/LICENSE"

# OpenAI's weights licence. This notice covers the model, not the runtime, so a
# bundle that ships only whisper.cpp's licence is missing the copyright notice
# MIT requires for the weights themselves.
WHISPER_WEIGHTS_LICENSE_SHA256="b5d65a59060e68c4ff940e1eddfa6f94b2d68fdf58ed7f4dd57721c997e35e9d"
WHISPER_WEIGHTS_LICENSE_URL="https://raw.githubusercontent.com/openai/whisper/86098128c0b4f24f0e2aa2994de830614b474227/LICENSE"
