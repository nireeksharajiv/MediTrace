/// GTIN normalization and scan keys, identical to the indexer
/// (indexer/src/readModel/lookup.ts) so the app finds the same
/// medicine_lookup documents the indexer writes.
abstract final class Gtin {
  /// Normalizes a GTIN-8/12/13/14 to 14 digits (GS1 AI 01 form).
  /// Returns null for anything that is not a GTIN.
  static String? normalize(String raw) {
    final digits = raw.trim();
    if (!RegExp(r'^\d+$').hasMatch(digits) ||
        ![8, 12, 13, 14].contains(digits.length)) {
      return null;
    }
    return digits.padLeft(14, '0');
  }

  /// True when the last digit is the correct GS1 mod-10 check digit.
  static bool hasValidCheckDigit(String gtin14) {
    if (!RegExp(r'^\d{14}$').hasMatch(gtin14)) return false;
    var sum = 0;
    for (var i = 0; i < 13; i++) {
      sum += int.parse(gtin14[i]) * (i.isEven ? 3 : 1);
    }
    return (10 - (sum % 10)) % 10 == int.parse(gtin14[13]);
  }

  /// medicine_lookup document id: {gtin14}_{encodeURIComponent(serial)}.
  /// Returns null if the GTIN cannot be normalized or the serial is empty.
  static String? scanKey(String gtin, String serialNumber) {
    final gtin14 = normalize(gtin);
    if (gtin14 == null || serialNumber.isEmpty) {
      return null;
    }
    // Uri.encodeComponent leaves the same characters unescaped as
    // JavaScript's encodeURIComponent: A-Z a-z 0-9 - _ . ! ~ * ' ( )
    return '${gtin14}_${Uri.encodeComponent(serialNumber)}';
  }
}
