/// Which MediTrace deployment the app verifies against.
///
/// Indexed Firestore records carry the chain ID and contract address they
/// were indexed from; the app only trusts records from this deployment.
/// The defaults are the trusted "localhost" profile in
/// blockchain/config/networks.json. Build for another deployment with:
///
/// ```sh
/// flutter run --dart-define=MEDITRACE_CHAIN_ID=<id> \
///             --dart-define=MEDITRACE_CONTRACT_ADDRESS=<0x...>
/// ```
abstract final class BackendConfig {
  static const int chainId = int.fromEnvironment(
    'MEDITRACE_CHAIN_ID',
    defaultValue: 31337,
  );

  static const String _contractAddress = String.fromEnvironment(
    'MEDITRACE_CONTRACT_ADDRESS',
    defaultValue: '0xCf7Ed3AccA5a467e9e704C703E8D87F634fB0Fc9',
  );

  /// Lowercase, as stored by the indexer.
  static String get contractAddress => _contractAddress.toLowerCase();

  /// Maximum time for one verification read before it is reported as
  /// unavailable.
  static const Duration readTimeout = Duration(seconds: 10);
}
