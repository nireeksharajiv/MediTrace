import 'package:flutter_test/flutter_test.dart';
import 'package:meditrace/core/services/gs1_parser_service.dart';
import 'package:meditrace/features/medicine/domain/entities/verification_result.dart';

const gs = '\u001d';

void main() {
  group('GS1 element strings (raw Data Matrix content)', () {
    test('parses fixed and variable AIs separated by GS', () {
      final r = Gs1ParserService.parsePayload('010890123456789017291231' '10B-2029${gs}21SN-0001');
      expect(r['gtin'], '08901234567890');
      expect(r['expiryDate'], '2029-12-31');
      expect(r['batchNumber'], 'B-2029');
      expect(r['serialNumber'], 'SN-0001');
    });

    test('strips the ]d2 symbology identifier and a leading FNC1', () {
      final r = Gs1ParserService.parsePayload(']d2${gs}0108901234567890' '21SN1${gs}17290100');
      expect(r['gtin'], '08901234567890');
      expect(r['serialNumber'], 'SN1');
      expect(r['expiryDate'], '2029-01-31', reason: 'day 00 is the last day of the month');
      expect(r['batchNumber'], 'N/A');
    });

    test('does not read serial or expiry from digits inside the GTIN', () {
      // The GTIN contains "21" and "17"; the old heuristic matched them.
      final r = Gs1ParserService.parsePayload('0102117000000017');
      expect(r['gtin'], '02117000000017');
      expect(r['serialNumber'], 'N/A');
      expect(r['expiryDate'], 'Unavailable');
    });

    test('keeps values decoded before an unknown AI', () {
      final r = Gs1ParserService.parsePayload('0108901234567890' '21SN9${gs}7003ABC');
      expect(r['gtin'], '08901234567890');
      expect(r['serialNumber'], 'SN9');
    });

    test('returns null for data that is not an element string', () {
      expect(Gs1ParserService.parseElementString('hello'), isNull);
      expect(Gs1ParserService.parseElementString('(01)08901234567890'), isNull);
    });
  });

  group('Bracketed and key-value formats', () {
    test('parses (10) batch in bracketed notation', () {
      final r = Gs1ParserService.parsePayload('(01)08901234567890(17)291231(10)B-2029(21)SN1');
      expect(r['batchNumber'], 'B-2029');
      expect(r['serialNumber'], 'SN1');
    });

    test('parses BATCH in key-value notation', () {
      final p = ScannedMedicinePayload.parse('GTIN=8901234567890 EXP=2029-12-31 SN=SN1 BATCH=B-2029');
      expect(p.gtin, '8901234567890');
      expect(p.batchNumber, 'B-2029');
      expect(p.hasSerialNumber, isTrue);
    });

    test('a GTIN-only code has no serial number', () {
      final p = ScannedMedicinePayload.parse('(01)08901234567890');
      expect(p.serialNumber, 'N/A');
      expect(p.hasSerialNumber, isFalse);
    });
  });
}
