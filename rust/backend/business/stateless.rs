//! Protocol session state is owned by this plugin.
#[path = "remote.rs"]
pub mod remote;
pub use remote::BusinessHub;

#[derive(Default)]
pub struct ProtocolState;

impl ProtocolState {
    pub(crate) fn sftp_available(&self) -> bool {
        false
    }
}
