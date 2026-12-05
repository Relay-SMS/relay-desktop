#!/bin/sh
# Build Relay's minimal LGPL FFmpeg sidecar from an extracted
# FFmpeg 8.1.3 source tree. Usage:
#   scripts/build-ffmpeg-sidecar.sh /path/to/ffmpeg-8.1.3 [extra configure args...]
# Cross builds pass --target-os/--arch/--cross-prefix etc. as extra
# args. The resulting binary is copied to src-tauri/binaries with
# the host target triple suffix Tauri expects; set TARGET_TRIPLE to
# override for cross builds.
set -eu
src=${1:?usage: build-ffmpeg-sidecar.sh /path/to/ffmpeg-source [configure args...]}
shift
root=$(cd "$(dirname "$0")/.." && pwd)
cd "$src"
./configure \
  --disable-everything --enable-small --disable-doc \
  --disable-ffplay --disable-ffprobe --disable-network \
  --disable-autodetect --disable-debug --enable-ffmpeg \
  --enable-demuxer='mov,matroska,avi' \
  --enable-decoder='h263,mpeg4,amrnb,amrwb,h264,aac' \
  --enable-encoder='rawvideo,pcm_s16le,mjpeg' \
  --enable-parser='h263,mpeg4,amr,h264,aac' \
  --enable-muxer='rawvideo,wav,mjpeg' \
  --enable-filter='scale,format,fps,aresample' \
  --enable-swscale --enable-swresample \
  --enable-protocol='file,pipe' --disable-zlib \
  "$@"
make -j4
triple=${TARGET_TRIPLE:-$(rustc -vV | sed -n 's/^host: //p')}
out="$root/src-tauri/binaries"
mkdir -p "$out"
if [ -f ffmpeg.exe ]; then
  cp ffmpeg.exe "$out/ffmpeg-$triple.exe"
else
  cp ffmpeg "$out/ffmpeg-$triple"
fi
echo "sidecar written to $out (triple $triple)"
