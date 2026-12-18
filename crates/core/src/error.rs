use reqwest::StatusCode;
use std::{io, process::ExitStatus};

#[derive(Debug, thiserror::Error)]
#[non_exhaustive]
pub enum Error {
    #[error("Cannot run polytoken: {0}")]
    RunCli(#[source] io::Error),
    #[error(
        "Polytoken startup failed ({0}). Check `polytoken sessions` before retrying; complete first-run setup in a terminal."
    )]
    Startup(ExitStatus),
    #[error(
        "Polytoken could not initialize session scratch space. Check that the daemon can create private directories and set their permissions in session storage."
    )]
    ScratchSpace,
    #[error("Failed to discover Polytoken history ({0})")]
    Discover(ExitStatus),
    #[error("Failed to list Polytoken sessions ({0})")]
    List(ExitStatus),
    #[error("No matching session in this project")]
    SessionNotFound,
    #[error("Daemon exited recently. Retry in five seconds.")]
    RecentDaemonExit,
    #[error("Could not resume {session}; check `polytoken sessions` ({status})")]
    Resume { session: String, status: ExitStatus },
    #[error("Unexpected resumed session")]
    UnexpectedSession,
    #[error("Expected an absolute project directory")]
    InvalidProject,
    #[error("Could not connect to Polytoken session {session}: {source}")]
    Connect {
        session: String,
        #[source]
        source: Box<Error>,
    },
    #[error("Missing launch identity; check `polytoken sessions` before retrying")]
    MissingIdentity,
    #[error("Ambiguous session launch; check `polytoken sessions`")]
    AmbiguousIdentity,
    #[error("Invalid launch identity: {0}")]
    IdentityEncoding(#[from] std::str::Utf8Error),
    #[error("Editor and Polytoken project roots must match")]
    ProjectMismatch,
    #[error("Missing daemon port")]
    MissingPort,
    #[error("No local daemon credential")]
    MissingCredential,
    #[error("Daemon session ID mismatch")]
    SessionMismatch,
    #[error("Session not running")]
    NotRunning,
    #[error(transparent)]
    Credential(#[from] CredentialError),
    #[error("Cannot resolve project directory: {0}")]
    ProjectDirectory(#[from] io::Error),
    #[error("Invalid Polytoken response: {0}")]
    Decode(#[from] serde_json::Error),
    #[error("Daemon request failed: {0}")]
    Transport(#[from] reqwest::Error),
    #[error("Timed out opening the event stream")]
    StreamTimeout(#[from] tokio::time::error::Elapsed),
    #[error("Cannot open event stream ({0})")]
    EventStream(StatusCode),
    #[error("Polytoken returned {status}: {reason}")]
    Rejected { status: StatusCode, reason: String },
    #[error("Daemon returned {0}")]
    HttpStatus(StatusCode),
    #[error("Unexpected shutdown response")]
    Shutdown,
    #[error("Missing active prompt ID")]
    MissingPrompt,
    #[error("Missing turn generation")]
    MissingGeneration,
    #[error("Unexpected cancellation target")]
    CancellationTarget,
    #[error("Unrecognized cancellation response")]
    CancellationResponse,
    #[error("The message is no longer queued")]
    NotQueued,
    #[error("Empty shell command")]
    EmptyCommand,
    #[error("Lost the shell response. Check the command's effects before retrying")]
    ShellResponse(#[source] reqwest::Error),
    #[error("Wait for the current turn before sharing output")]
    TurnBusy,
    #[error("Shell mode requires a foreground command without a trailing &")]
    BackgroundCommand,
    #[error("Shell request failed ({0}). Check before retrying")]
    ShellStatus(StatusCode),
    #[error("Invalid job handle")]
    InvalidHandle,
    #[error("Invalid output channel")]
    InvalidChannel,
    #[error("Invalid output offset")]
    OutputOffset,
    #[error("Output limit exceeds 32 KiB")]
    OutputLimit,
    #[error("Invalid history offset")]
    HistoryOffset,
    #[error("History limit exceeds 128 items")]
    HistoryLimit,
    #[error("Unrecognized Polytoken sync protocol")]
    SyncVersion,
    #[error("Missing epoch")]
    MissingEpoch,
    #[error("Missing window token")]
    MissingWindowToken,
    #[error("Missing window ID")]
    MissingWindowId,
    #[error("Expected an object as the operation payload")]
    InvalidPayload,
    #[error("Delivery unknown. Check the transcript and queue before resending: {0}")]
    DeliveryUnknown(#[source] ReceiptError),
    #[error("Daemon response lost. Check Polytoken before retrying: {0}")]
    ResponseLost(#[source] ReceiptError),
}

#[derive(Debug, thiserror::Error)]
pub enum ReceiptError {
    #[error("daemon returned {0}")]
    Status(StatusCode),
    #[error("transport failed")]
    Transport(#[source] reqwest::Error),
    #[error("invalid receipt")]
    Decode(#[source] serde_json::Error),
    #[error("daemon did not confirm operation")]
    Mismatch,
}

#[derive(Debug, thiserror::Error)]
pub enum CredentialError {
    #[error("Expected absolute credential path")]
    InvalidPath,
    #[error("Missing credential directory")]
    MissingDirectory,
    #[error("Insecure credential directory")]
    InsecureDirectory,
    #[error("Insecure credential")]
    InsecureFile,
    #[error("Invalid daemon credential")]
    InvalidFormat,
    #[error("Missing daemon token")]
    MissingToken,
    #[error("Cannot read daemon credential: {0}")]
    Read(#[from] io::Error),
    #[error("Invalid daemon credential")]
    Decode(#[from] serde_json::Error),
}
