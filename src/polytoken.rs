#[tokio::main(flavor = "current_thread")]
async fn main() -> std::process::ExitCode {
    match polytoken_attach_acp::run_adapter().await {
        Ok(()) => std::process::ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("{error}");
            std::process::ExitCode::FAILURE
        }
    }
}
