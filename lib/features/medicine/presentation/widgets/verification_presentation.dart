import 'package:flutter/material.dart';
import 'package:meditrace/features/medicine/domain/entities/verification_state.dart';
import 'package:meditrace/features/verification/domain/medicine_verification.dart';

/// Label, colour, icon and explanation for a [VerificationState].
class VerificationStyle {
  const VerificationStyle({
    required this.label,
    required this.color,
    required this.icon,
    required this.explanation,
    required this.historyStatus,
  });

  final String label;
  final Color color;
  final IconData icon;
  final String explanation;

  /// Value written to scan_history.verificationStatus.
  final String historyStatus;

  static VerificationStyle of(VerificationState state) {
    switch (state) {
      case VerificationState.checking:
        return const VerificationStyle(
          label: 'Checking…',
          color: Colors.blueGrey,
          icon: Icons.hourglass_top,
          explanation: 'Looking up this code in the MediTrace ledger.',
          historyStatus: 'Checking',
        );
      case VerificationState.offline:
        return const VerificationStyle(
          label: 'Not verified (offline)',
          color: Colors.grey,
          icon: Icons.cloud_off,
          explanation:
              'You are offline. Only the information printed in the code is shown. '
              'The ledger check will run when you are back online.',
          historyStatus: 'Offline',
        );
      case VerificationState.registered:
        return const VerificationStyle(
          label: 'Registered',
          color: Colors.green,
          icon: Icons.fact_check_outlined,
          explanation:
              'This GTIN and serial number are registered on the MediTrace ledger by an '
              'authorised manufacturer, with no recall, quarantine or expiry recorded.',
          historyStatus: 'Registered',
        );
      case VerificationState.expired:
        return const VerificationStyle(
          label: 'Expired',
          color: Colors.orange,
          icon: Icons.warning_amber_rounded,
          explanation: 'This medicine has expired. Do not consume it.',
          historyStatus: 'Expired',
        );
      case VerificationState.recalled:
        return const VerificationStyle(
          label: 'Recalled',
          color: Colors.red,
          icon: Icons.block,
          explanation:
              'This unit or its batch has been recalled. Do not consume it; return it to the pharmacy.',
          historyStatus: 'Recalled',
        );
      case VerificationState.quarantined:
        return const VerificationStyle(
          label: 'Quarantined',
          color: Colors.deepOrange,
          icon: Icons.pause_circle_outline,
          explanation:
              'This unit or its batch is under a safety hold. Do not consume it until the hold is lifted.',
          historyStatus: 'Quarantined',
        );
      case VerificationState.safetyUnverified:
        return const VerificationStyle(
          label: 'Safety not verified',
          color: Colors.amber,
          icon: Icons.help_outline,
          explanation:
              'This code is registered, but recalls and quarantines could not be checked. '
              'Do not treat it as safe; ask your pharmacist.',
          historyStatus: 'SafetyUnverified',
        );
      case VerificationState.notRegistered:
        return const VerificationStyle(
          label: 'Not registered',
          color: Colors.red,
          icon: Icons.gpp_bad_outlined,
          explanation:
              'No MediTrace ledger registration exists for this GTIN and serial number. '
              'The product may be unregistered or counterfeit. Ask your pharmacist.',
          historyStatus: 'NotRegistered',
        );
      case VerificationState.ambiguous:
        return const VerificationStyle(
          label: 'Ambiguous',
          color: Colors.red,
          icon: Icons.call_split,
          explanation:
              'More than one ledger registration matches this code, so it cannot be '
              'identified reliably. Ask your pharmacist.',
          historyStatus: 'Ambiguous',
        );
      case VerificationState.unavailable:
        return const VerificationStyle(
          label: 'Unavailable',
          color: Colors.grey,
          icon: Icons.sync_problem,
          explanation: 'The ledger check could not be completed.',
          historyStatus: 'Unavailable',
        );
      case VerificationState.cannotVerify:
        return const VerificationStyle(
          label: 'Cannot verify',
          color: Colors.grey,
          icon: Icons.qr_code_2,
          explanation: 'This code does not contain the information needed for a ledger check.',
          historyStatus: 'CannotVerify',
        );
      case VerificationState.productInfoOnly:
        return const VerificationStyle(
          label: 'Product info only',
          color: Colors.blueGrey,
          icon: Icons.info_outline,
          explanation:
              'This is general product information from the catalog. It does not verify any '
              'individual pack. Scan the Data Matrix code on the pack to check its registration.',
          historyStatus: 'ProductInfoOnly',
        );
      case VerificationState.suspicious:
        return const VerificationStyle(
          label: 'Suspicious',
          color: Colors.red,
          icon: Icons.report_problem_outlined,
          explanation:
              'This serial number is registered, but it has also been scanned on another device '
              'or at another location. The code may have been copied.',
          historyStatus: 'Suspicious',
        );
      case VerificationState.notFound:
        return const VerificationStyle(
          label: 'Medicine Not Found',
          color: Colors.grey,
          icon: Icons.help_outline,
          explanation: 'This product is not in the catalog.',
          historyStatus: 'NotFound',
        );
    }
  }
}

/// Maps a ledger verification result to the state shown to the user.
///
/// [packageExpired] is the expiry check of the date printed in the code; a
/// medicine is shown as expired if either date has passed.
VerificationState stateForVerification(
  MedicineVerification verification, {
  required bool packageExpired,
}) {
  switch (verification.verdict) {
    case VerificationVerdict.unavailable:
      return VerificationState.unavailable;
    case VerificationVerdict.invalidInput:
      return packageExpired ? VerificationState.expired : VerificationState.cannotVerify;
    case VerificationVerdict.notRegistered:
      return VerificationState.notRegistered;
    case VerificationVerdict.ambiguous:
      return VerificationState.ambiguous;
    case VerificationVerdict.registered:
      switch (verification.safety?.status ?? SafetyStatus.unverified) {
        case SafetyStatus.recalled:
          return VerificationState.recalled;
        case SafetyStatus.quarantined:
          return VerificationState.quarantined;
        case SafetyStatus.expired:
          return VerificationState.expired;
        case SafetyStatus.unverified:
          return VerificationState.safetyUnverified;
        case SafetyStatus.normal:
          return packageExpired ? VerificationState.expired : VerificationState.registered;
      }
  }
}

/// Prominent result card.
class VerificationSummaryCard extends StatelessWidget {
  const VerificationSummaryCard({
    super.key,
    required this.state,
    this.details = const [],
  });

  final VerificationState state;

  /// Extra lines, for example a recall reason or an error message.
  final List<String> details;

  @override
  Widget build(BuildContext context) {
    final style = VerificationStyle.of(state);
    return Card(
      color: style.color.withAlpha(25),
      shape: RoundedRectangleBorder(
        side: BorderSide(color: style.color, width: 1.5),
        borderRadius: BorderRadius.circular(12),
      ),
      child: Padding(
        padding: const EdgeInsets.all(16),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Row(
              children: [
                Icon(style.icon, color: style.color),
                const SizedBox(width: 8),
                Expanded(
                  child: Text(
                    style.label,
                    style: Theme.of(context).textTheme.titleMedium?.copyWith(
                          color: style.color,
                          fontWeight: FontWeight.bold,
                        ),
                  ),
                ),
              ],
            ),
            const SizedBox(height: 8),
            Text(style.explanation),
            for (final line in details) ...[
              const SizedBox(height: 6),
              Text(line, style: const TextStyle(fontWeight: FontWeight.w600)),
            ],
          ],
        ),
      ),
    );
  }
}

/// Informational banner (cached data, stale ledger data, conflicts).
class VerificationNotice extends StatelessWidget {
  const VerificationNotice({super.key, required this.icon, required this.text});

  final IconData icon;
  final String text;

  @override
  Widget build(BuildContext context) {
    return Padding(
      padding: const EdgeInsets.only(top: 8),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Icon(icon, size: 18, color: Colors.orange.shade800),
          const SizedBox(width: 8),
          Expanded(child: Text(text)),
        ],
      ),
    );
  }
}

/// States what a ledger check does and does not prove.
class RegistrationDisclaimer extends StatelessWidget {
  const RegistrationDisclaimer({super.key});

  static const text =
      'About this check: MediTrace confirms whether the code on this pack was registered '
      'on the blockchain ledger and whether a recall, quarantine or expiry is recorded. It '
      'cannot prove that the physical product is genuine: a copied code can match a real '
      'registration. Check the packaging and buy from a licensed pharmacy.';

  @override
  Widget build(BuildContext context) {
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 8),
      child: Text(text, style: Theme.of(context).textTheme.bodySmall),
    );
  }
}
