// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    let args: Vec<String> = std::env::args().collect();
    if args.get(1).map(String::as_str) == Some("--test-recording") {
        match hazuki_lib::self_test(args.get(2).map(Into::into)) {
            Ok(path) => println!("test recording written to {}", path.display()),
            Err(e) => {
                eprintln!("test recording failed: {e:#}");
                std::process::exit(1);
            }
        }
        return;
    }
    hazuki_lib::run()
}
