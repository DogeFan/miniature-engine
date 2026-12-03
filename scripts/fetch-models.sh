#!/usr/bin/env bash
# Downloads the local models (~680 MB) used for free, on-machine transcription
# and speaker-change detection. Idempotent and safe to re-run after an
# interrupted download (files are only moved into place once complete).
set -euo pipefail
DIR="${MODELS_DIR:-./models}"
REL=https://github.com/k2-fsa/sherpa-onnx/releases/download
mkdir -p "$DIR"
fetch_tar() { # name, release-tag
  [ -d "$DIR/$1" ] && { echo "✓ $1"; return; }
  echo "↓ $1"
  local tmp; tmp="$(mktemp -d "$DIR/.tmp.XXXXXX")"
  curl -fL --retry 4 "$REL/$2/$1.tar.bz2" | tar -xj -C "$tmp"
  mv "$tmp/$1" "$DIR/$1" && rm -rf "$tmp"
}
fetch_file() { # name, release-tag
  [ -f "$DIR/$1" ] && { echo "✓ $1"; return; }
  echo "↓ $1"
  curl -fL --retry 4 -o "$DIR/$1.part" "$REL/$2/$1" && mv "$DIR/$1.part" "$DIR/$1"
}
fetch_tar sherpa-onnx-nemo-parakeet-tdt-0.6b-v2-int8 asr-models
fetch_tar sherpa-onnx-pyannote-segmentation-3-0 speaker-segmentation-models
fetch_file nemo_en_titanet_small.onnx speaker-recongition-models
echo "Models ready in $DIR"
