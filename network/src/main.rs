mod device;
mod directory;
mod engine;
mod service;
fn main() -> std::process::ExitCode {
    peer::run::<service::Network>("network", env!("CARGO_PKG_VERSION"))
}
