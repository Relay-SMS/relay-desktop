//! License check stub (scaffold).
//!
//! The desktop app will eventually refuse to run without a valid active
//! license. Enforcement is NOT built yet: [`check_license`] currently
//! always passes. When the licensing service is ready, the real
//! verification plugs in here — call the license endpoint, cache the
//! result locally, and return [`LicenseStatus::Expired`] or
//! [`LicenseStatus::Missing`] when the license is not valid. The startup
//! gate in `lib.rs` already calls this before the window opens and aborts
//! launch on anything but [`LicenseStatus::Valid`], so no other code has
//! to change when enforcement lands.

/// Outcome of a license check.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LicenseStatus {
    /// A valid, active license is on file.
    Valid,
    /// A license exists but has expired.
    Expired,
    /// No license is on file at all.
    Missing,
}

impl LicenseStatus {
    /// True only for [`LicenseStatus::Valid`].
    pub fn is_valid(self) -> bool {
        matches!(self, LicenseStatus::Valid)
    }
}

/// Check the current license.
///
/// Stub: always returns [`LicenseStatus::Valid`]. Real verification plugs
/// in here later (see the module docs).
pub fn check_license() -> LicenseStatus {
    LicenseStatus::Valid
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stub_license_always_passes() {
        assert!(check_license().is_valid());
    }

    #[test]
    fn only_valid_is_valid() {
        assert!(LicenseStatus::Valid.is_valid());
        assert!(!LicenseStatus::Expired.is_valid());
        assert!(!LicenseStatus::Missing.is_valid());
    }
}
