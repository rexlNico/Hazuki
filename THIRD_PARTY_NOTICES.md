# Third-party notices

Hazuki is free software, licensed under the GNU General Public License, version 3 or later (see `LICENSE`). Its source code is available at <https://github.com/rexlNico/Hazuki>.

The Hazuki installer also ships the following third-party software. Each is distributed under its own license, as listed below.

## OBS Studio runtime (libobs and plugins)

- Version: 32.1.2
- License: GNU General Public License v2.0 or later
- Source: <https://github.com/obsproject/obs-studio> (tag `32.1.2`)
- Files: `obs.dll`, `libobs-*.dll`, `obs-plugins/`, `data/`, `obs-*.exe` and the bundled libraries they depend on (FFmpeg libraries, x264, librist, srt, libcurl, zlib, LuaJIT, w32-pthreads, libdatachannel), all taken from the official OBS Studio release.

## FFmpeg

- Version: 9.1, "essentials" build by Gyan Doshi (<https://www.gyan.dev/ffmpeg/builds/>)
- License: GNU General Public License v3.0. The build enables GPL components such as x264 and x265.
- Source: <https://ffmpeg.org/download.html>, plus the build configuration and component sources linked from the build page above
- File: `ffmpeg.exe`

## libobs-rs

- Crates: `libobs`, `libobs-wrapper`, `libobs-simple`, `libobs-window-helper`, `cargo-obs-build`
- License: GNU General Public License v3.0
- Source: <https://github.com/libobs-rs/libobs-rs>

## Other libraries

Hazuki is built with Tauri, React and many other Rust and npm packages. These use permissive licenses (mostly MIT and/or Apache-2.0), all compatible with the GPL. Each package's license comes with its source in `src-tauri/Cargo.lock` and `package-lock.json`.

## Trademarks

Hazuki isn't endorsed by Riot Games and doesn't reflect the views or opinions of Riot Games or anyone officially involved in producing or managing Riot Games properties. Riot Games and all associated properties are trademarks or registered trademarks of Riot Games, Inc.
