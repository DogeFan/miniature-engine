#!/usr/bin/env bash
# Synthesizes a test episode: host voice → inserted ad in a different voice →
# host voice, and writes the true ad bounds to <out>.json.
# Needs `piper` (pip install piper-tts) and the libritts_r voice:
#   PIPER=/path/to/piper test/make-speech-episode.sh test/.cache/speech.mp3
set -euo pipefail
OUT="$1"; PIPER="${PIPER:-piper}"
V="$(dirname "$0")/.cache/vits-piper-en_US-libritts_r-medium"
T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
say() { echo "$2" | "$PIPER" -m "$V/en_US-libritts_r-medium.onnx" -c "$V/en_US-libritts_r-medium.onnx.json" -s "$1" -f "$T/$3.wav" 2>/dev/null; }
say 10 "Welcome back to the Tinkering Hour. Today we're digging into why old radios still sound so warm, and what that tells us about analog circuits. My guest has restored more than two hundred sets, so let's get right into it." a
say 300 "This episode is brought to you by Acme Mattress. Acme mattresses are built to keep you cool all night long. Go to acme mattress dot com slash tinker and use code TINKER for twenty percent off your first order. That's acme mattress dot com slash tinker." b
say 10 "Okay, so back to the radios. The first thing people notice when they open one up is the tubes. Vacuum tubes clip softly, which is a big part of the warm sound that listeners love." c
dur() { ffprobe -v error -show_entries format=duration -of csv=p=0 "$1"; }
ffmpeg -v error -f lavfi -i anullsrc=r=22050:cl=mono -t 0.7 "$T/p.wav"
A=$(dur "$T/a.wav"); B=$(dur "$T/b.wav"); C=$(dur "$T/c.wav"); P=$(dur "$T/p.wav")
printf "file '%s'\n" "$T/a.wav" "$T/p.wav" "$T/b.wav" "$T/p.wav" "$T/c.wav" > "$T/list.txt"
ffmpeg -v error -y -f concat -safe 0 -i "$T/list.txt" -c:a libmp3lame -b:a 64k "$OUT"
python3 -c "import json,sys;a,b,c,p=map(float,sys.argv[1:5]);json.dump({'adStart':a+p,'adEnd':a+p+b,'duration':a+b+c+2*p},open(sys.argv[5],'w'))" "$A" "$B" "$C" "$P" "${OUT%.mp3}.json"
cat "${OUT%.mp3}.json"; echo
