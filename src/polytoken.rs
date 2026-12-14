#[tokio::main(flavor = "current_thread")]
async fn main() -> anyhow::Result<()> {
    polytoken_attach_acp::run_adapter().await
}
