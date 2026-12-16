use anyhow::{Result, ensure};
use reqwest::Method;

use crate::{daemon::Daemon, slash::Outcome};
use polytoken_core::commands;

pub async fn run(daemon: &Daemon, name: &str, args: &str) -> Result<Outcome> {
    match name {
        "/detach" => {
            ensure!(args.trim().is_empty(), "{name} does not take arguments");
            Ok(Outcome::Detach(
                "Detached; the daemon remains running.".into(),
            ))
        }
        "/quit" => {
            ensure!(args.trim().is_empty(), "{name} does not take arguments");
            daemon.control(Method::POST, "/terminate", None).await?;
            Ok(Outcome::Detach(
                "Daemon termination requested; disconnected from this session.".into(),
            ))
        }
        _ => match commands::run(daemon, name, args).await? {
            commands::Outcome::Message(message) => Ok(Outcome::Message(message)),
            commands::Outcome::Prompt { message, text } => Ok(Outcome::Prompt { message, text }),
        },
    }
}
