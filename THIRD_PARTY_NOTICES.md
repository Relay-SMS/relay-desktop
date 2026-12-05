# Third-Party Notices

Relay Desktop uses the following third-party work. This file is the
attribution record; nothing here appears as a visible credit in the app.

## Ionicons

Several icons in this app (including the schedule, trash, block, and
contact icons) are from Ionicons, used under the MIT License.

MIT License

Copyright (c) 2015-present Ionic (http://ionic.io/)

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

## Twemoji graphics

The sticker artwork (38 Twemoji graphics in `public/twemoji/`) is from
Twemoji (jdecked/twemoji fork, Unicode 17), Copyright Twitter, Inc. and
contributors, licensed under Creative Commons Attribution 4.0
International (CC-BY 4.0). Source: https://github.com/jdecked/twemoji —
licence text: https://creativecommons.org/licenses/by/4.0/legalcode

Only the graphics are bundled; the Twemoji code (MIT) is not used.

## FFmpeg

Relay Desktop bundles a minimal build of FFmpeg (version 8.1.3) as a
sidecar binary (`ffmpeg`), used only to decode MMS/HD video (H.263, MPEG-4 and
H.264 video; AMR and AAC audio) for in-app playback and video thumbnails. The binary is invoked through
its command-line interface; no FFmpeg code is linked into Relay.

The build is configured with no GPL components and is licensed under
the GNU Lesser General Public License v2.1 or later
(LGPL-2.1-or-later). Source: https://ffmpeg.org — licence text:
https://www.gnu.org/licenses/lgpl-2.1.html

## benz-amr-recorder (voice recording)

Voice recording encodes the microphone to AMR-NB with
`benz-amr-recorder` (version 1.1.5, MIT License, Copyright Benz
Leung), which bundles the opencore-amr encoder through `amr.js`
and captures with `benz-recorderjs` (version 1.0.5, MIT License).
The opencore-amr code is licensed under the Apache License 2.0.
Sources: https://github.com/BenzLeung/benz-amr-recorder,
https://github.com/jpemartins/amr.js,
https://github.com/opencore-amr/opencore-amr — licence texts:
https://opensource.org/licenses/MIT,
https://www.apache.org/licenses/LICENSE-2.0

## amr-wb (voice recording, wideband)

Voice recording's default wideband codec (AMR-WB, 16 kHz) is
encoded with the `amr-wb` crate (version 0.4.3, Apache License
2.0), a pure-Rust port of the vo-amrwbenc encoder and the
opencore-amr decoder, bit-exact against the 3GPP TS 26.174 test
vectors (per the crate's documentation). Source:
https://github.com/jj2218/amr-rs — licence text:
https://www.apache.org/licenses/LICENSE-2.0

## Relay's own icons

The remaining icons in this app (including the Relay bubble logo, the
send, search, phone, camera, and emoji icons, and the export-to-PDF icon)
were made for Relay and need no third-party attribution.

## lottie-web (animated stickers)

Telegram-format `.tgs` stickers are rendered with `lottie-web`
(version 5.13.0, MIT License, Copyright (c) 2015 Bodymovin),
bundled locally — it makes no network calls and carries no
tracking. Source: https://github.com/airbnb/lottie-web — licence
text: https://opensource.org/licenses/MIT
