#!/usr/bin/env bash
# Downloads the local models (~700 MB) used for free, on-machine transcription
# and speaker-change detection. Idempotent.
set -euo pipefail
DIR="${MODELS_DIR:-./models}"
REL=https://github.com/k2-fsa/sherpa-onnx/releases/download
mkdir -p "$DIR"
fetch_tar() { # name, release-tag
  [ -d "$DIR/$1" ] && { echo "✓ $1"; return; }
  echo "↓ $1"
  curl -fL --retry 4 "$REL/$2/$1.tar.bz2" | tar -xj -C "$DIR"
}
fetch_tar sherpa-onnx-nemo-parakeet-tdt-0.6b-v2-int8 asr-models
fetch_tar sherpa-onnx-pyannote-segmentation-3-0 speaker-segmentation-models
if [ ! -f "$DIR/nemo_en_titanet_small.onnx" ]; then
  echo "↓ nemo_en_titanet_small.onnx"
  curl -fL --retry 4 -o "$DIR/nemo_en_titanet_small.onnx" "$REL/speaker-recongition-models/nemo_en_titanet_small.onnx"
fi
echo "Models ready in $DIR"
