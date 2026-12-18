#[derive(Debug, thiserror::Error)]
enum Error {
    #[error("Cannot start async runtime: {0}")]
    Runtime(#[from] std::io::Error),
    #[error(transparent)]
    Proxy(#[from] polytoken_attach_acp::PetalError),
}

fn main() -> std::process::ExitCode {
    match run() {
        Ok(()) => std::process::ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("{error}");
            std::process::ExitCode::FAILURE
        }
    }
}

fn run() -> Result<(), Error> {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?;
    let result = runtime.block_on(polytoken_attach_acp::run_petal());
    // The editor may keep stdin open after Petal exits.
    runtime.shutdown_background();
    result?;
    Ok(())
}
