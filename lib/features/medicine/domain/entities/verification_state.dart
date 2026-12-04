/// What the verification screens show for a medicine.
///
/// There is deliberately no "genuine" or "verified" state: a ledger check
/// confirms that a code was registered, not that the physical product is
/// authentic.
enum VerificationState {
  /// Ledger lookup in progress.
  checking,

  /// No connection: only the decoded package data is shown.
  offline,

  /// Registered on the ledger and no recall, quarantine or expiry applies.
  registered,

  /// Expired (by the registered or the printed expiry date).
  expired,

  /// The unit or its batch is recalled.
  recalled,

  /// The unit or its batch is quarantined.
  quarantined,

  /// Registered, but recalls and quarantines could not be checked.
  safetyUnverified,

  /// No ledger registration for this GTIN and serial number.
  notRegistered,

  /// More than one ledger registration matches this code.
  ambiguous,

  /// Verification records could not be read.
  unavailable,

  /// The code has no usable GTIN or serial number.
  cannotVerify,

  /// Product catalog information only (for example a manual GTIN search).
  productInfoOnly,

  /// The serial number was scanned elsewhere: possible copied code.
  suspicious,

  /// The product is not in the catalog.
  notFound,
}
