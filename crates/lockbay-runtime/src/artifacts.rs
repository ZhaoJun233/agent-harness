use lockbay_core::PathError;
use std::io;

#[derive(Debug, thiserror::Error)]
pub enum ArtifactError {
    #[error("{0}")]
    Invalid(String),
    #[error("{0}")]
    Forbidden(String),
    #[error("{0}")]
    Missing(String),
    #[error("{0}")]
    Conflict(String),
    #[error("Cancelled")]
    Cancelled,
    #[error("{0}")]
    Git(String),
    #[error(transparent)]
    Io(#[from] io::Error),
}
impl From<PathError> for ArtifactError {
    fn from(err: PathError) -> Self {
        if err == PathError::Control {
            Self::Invalid(err.to_string())
        } else {
            Self::Forbidden(err.to_string())
        }
    }
}
pub(crate) type Result<T> = std::result::Result<T, ArtifactError>;

#[cfg(test)]
mod tests {
    use super::ArtifactError;

    #[test]
    fn cancelled_display_matches_contract() {
        assert_eq!(ArtifactError::Cancelled.to_string(), "Cancelled");
    }
}
