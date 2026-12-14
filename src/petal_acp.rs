fn main() -> anyhow::Result<()> {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?;
    let result = runtime.block_on(polytoken_attach_acp::run_petal());
    // The editor may keep stdin open after Petal exits.
    runtime.shutdown_background();
    result
}
