fn main() {
    // Download the OBS runtime matching the libobs crate version and place it
    // next to the built executable (target/<profile>/), cached in ./obs-build.
    cargo_obs_build::install().expect("failed to install OBS binaries");
    tauri_build::build()
}
