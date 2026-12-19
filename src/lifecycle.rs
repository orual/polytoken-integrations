use reqwest::Method;

use crate::{daemon::Daemon, slash::Outcome};
use polytoken_core::commands;

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("{name} does not take arguments")]
    UnexpectedArguments { name: String },
    #[error(transparent)]
    Daemon(#[from] polytoken_core::Error),
    #[error(transparent)]
    Commands(#[from] commands::Error),
}

type Result<T> = std::result::Result<T, Error>;

pub async fn run(daemon: &Daemon, name: &str, args: &str) -> Result<Outcome> {
    match name {
        "/detach" => {
            if !args.trim().is_empty() {
                return Err(Error::UnexpectedArguments { name: name.into() });
            }
            Ok(Outcome::Detach(
                "Detached; the daemon remains running.".into(),
            ))
        }
        "/quit" => {
            if !args.trim().is_empty() {
                return Err(Error::UnexpectedArguments { name: name.into() });
            }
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
