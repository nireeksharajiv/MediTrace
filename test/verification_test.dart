import 'package:flutter_test/flutter_test.dart';
import 'package:meditrace/features/medicine/domain/entities/verification_state.dart';
import 'package:meditrace/features/medicine/presentation/widgets/verification_presentation.dart';
import 'package:meditrace/features/verification/data/medicine_verification_repository.dart';
import 'package:meditrace/features/verification/data/verification_data_source.dart';
import 'package:meditrace/features/verification/domain/gtin.dart';
import 'package:meditrace/features/verification/domain/medicine_verification.dart';

import 'helpers/fakes.dart';

final beforeExpiry = DateTime.utc(2027, 1, 1);
final afterExpiry = DateTime.utc(2030, 1, 2);

void main() {
  group('GTIN normalization (same rules and test values as the indexer)', () {
    test('normalizes GTIN-8/12/13/14 to 14 digits and rejects anything else', () {
      expect(Gtin.normalize(gtin13), gtin14);
      expect(Gtin.normalize(gtin14), gtin14);
      expect(Gtin.normalize('12345670'), '00000012345670');
      expect(Gtin.normalize('012345678905'), '00012345678905');
      expect(Gtin.normalize(' $gtin13 '), gtin14);
      for (final bad in ['', '123', '89012345678901234', '89012345678A4', '-890123456789']) {
        expect(Gtin.normalize(bad), isNull, reason: bad);
      }
    });

    test('validates GS1 check digits', () {
      expect(Gtin.hasValidCheckDigit(gtin14), isTrue);
      expect(Gtin.hasValidCheckDigit('08901234567894'), isFalse);
    });

    test('builds the same scan key as the indexer (encodeURIComponent)', () {
      expect(Gtin.scanKey(gtin13, 'SN/1 2'), '${gtin14}_SN%2F1%202');
      expect(Gtin.scanKey(gtin13, 'SN/1 2'), Gtin.scanKey(gtin14, 'SN/1 2'));
      expect(Gtin.scanKey(gtin13, "A-_.!~*'()"), "${gtin14}_A-_.!~*'()");
      expect(Gtin.scanKey(gtin13, ''), isNull);
      expect(Gtin.scanKey('abc', 'SN1'), isNull);
    });
  });

  group('MedicineVerificationRepository', () {
    late FakeVerificationDataSource source;
    late MedicineVerificationRepository repo;

    setUp(() {
      source = FakeVerificationDataSource();
      repo = MedicineVerificationRepository(
        dataSource: source,
        chainId: chainId,
        contractAddress: contract.toUpperCase().replaceFirst('0X', '0x'),
      );
    });

    Future<MedicineVerification> verify({
      String gtin = gtin14,
      String serialNumber = serial,
      String? batchNumber,
      String? expiryDate,
      DateTime? now,
    }) =>
        repo.verify(
          gtin: gtin,
          serialNumber: serialNumber,
          packageBatchNumber: batchNumber,
          packageExpiryDate: expiryDate,
          now: now ?? beforeExpiry,
        );

    test('a 14-digit scan of a 13-digit registration is registered and safe', () async {
      source.seedRegisteredUnit();
      final v = await verify(batchNumber: batch, expiryDate: expiry);
      expect(v.verdict, VerificationVerdict.registered);
      expect(v.safety!.status, SafetyStatus.normal);
      expect(v.unit!.status, 'Received');
      expect(v.conflicts, isEmpty);
      expect(v.indexer.degraded, isFalse);
      expect(v.indexer.lastIndexedBlock, 120);
      expect(v.fromCache, isFalse);
      expect(stateForVerification(v, packageExpired: false), VerificationState.registered);
      expect(source.reads, isNot(contains(startsWith('medicines/'))),
          reason: 'the catalog is never used for verification');
    });

    test('an unknown serial number is not registered', () async {
      source.seedRegisteredUnit();
      final v = await verify(serialNumber: 'FAKE');
      expect(v.verdict, VerificationVerdict.notRegistered);
      expect(v.safety, isNull);
      expect(stateForVerification(v, packageExpired: false), VerificationState.notRegistered);
    });

    test('a lookup from another deployment is ignored', () async {
      source.seedRegisteredUnit();
      source.patch('medicine_lookup', '${gtin14}_$serial', {'contractAddress': '0x${'1' * 40}'});
      expect((await verify()).verdict, VerificationVerdict.notRegistered);
    });

    test('a lookup whose unit is gone is not registered', () async {
      source.seedRegisteredUnit();
      source.remove('medicine_units', medicineId);
      final v = await verify();
      expect(v.verdict, VerificationVerdict.notRegistered);
      expect(v.conflicts, hasLength(1));
    });

    test('colliding registrations are ambiguous', () async {
      source.seedRegisteredUnit();
      source.patch('medicine_lookup', '${gtin14}_$serial', {
        'ambiguous': true,
        'medicineIds': [medicineId, '0xother'],
      });
      final v = await verify();
      expect(v.verdict, VerificationVerdict.ambiguous);
      expect(stateForVerification(v, packageExpired: false), VerificationState.ambiguous);
    });

    test('codes without a serial number or valid GTIN cannot be verified', () async {
      expect((await verify(serialNumber: 'N/A')).verdict, VerificationVerdict.invalidInput);
      expect((await verify(gtin: '12AB')).verdict, VerificationVerdict.invalidInput);
      expect(source.reads, isEmpty);
    });

    test('unit recall takes precedence over batch quarantine', () async {
      source.seedRegisteredUnit();
      source.patch('medicine_units', medicineId, {'isRecalled': true, 'recallReason': 'Contamination'});
      source.patch('batches', 'MFR_$mfrKey', {'isQuarantined': true, 'quarantineReason': 'Cold chain'});
      final v = await verify();
      expect(v.safety!.status, SafetyStatus.recalled);
      expect(v.safety!.reason, 'Contamination');
      expect(stateForVerification(v, packageExpired: false), VerificationState.recalled);
    });

    test('a global batch recall applies to the unit', () async {
      source.seedRegisteredUnit();
      source.patch('batches', 'GLOBAL_$globalKey', {'isRecalled': true, 'recallReason': 'Regulator recall'});
      final v = await verify();
      expect(v.safety!.status, SafetyStatus.recalled);
      expect(v.safety!.reason, 'Regulator recall');
    });

    test('a manufacturer batch quarantine applies to the unit', () async {
      source.seedRegisteredUnit();
      source.patch('batches', 'MFR_$mfrKey', {'isQuarantined': true, 'quarantineReason': 'Cold chain'});
      final v = await verify();
      expect(v.safety!.status, SafetyStatus.quarantined);
      expect(stateForVerification(v, packageExpired: false), VerificationState.quarantined);
    });

    test('expiry is evaluated at the current time from the registered date', () async {
      source.seedRegisteredUnit();
      final v = await verify(now: afterExpiry);
      expect(v.safety!.status, SafetyStatus.expired);
      expect(stateForVerification(v, packageExpired: false), VerificationState.expired);
    });

    test('an expired printed date is shown as expired even if the ledger says normal', () async {
      source.seedRegisteredUnit();
      final v = await verify();
      expect(stateForVerification(v, packageExpired: true), VerificationState.expired);
    });

    test('a missing batch record means safety is not verified, never safe', () async {
      source.seedRegisteredUnit();
      source.remove('batches', 'GLOBAL_$globalKey');
      final v = await verify();
      expect(v.verdict, VerificationVerdict.registered);
      expect(v.safety!.status, SafetyStatus.unverified);
      expect(v.isRegisteredAndSafe, isFalse);
      expect(stateForVerification(v, packageExpired: false), VerificationState.safetyUnverified);
    });

    test('a batch record for another unit means safety is not verified', () async {
      source.seedRegisteredUnit();
      source.patch('batches', 'MFR_$mfrKey', {'batchNumber': 'OTHER'});
      expect((await verify()).safety!.status, SafetyStatus.unverified);
    });

    test('package batch and expiry differences are reported', () async {
      source.seedRegisteredUnit();
      final v = await verify(batchNumber: 'B-9999', expiryDate: '2030-06-30');
      expect(v.verdict, VerificationVerdict.registered);
      expect(v.conflicts, hasLength(2));
      expect(v.conflicts.first, contains('B-9999'));
    });

    test('flags stale ledger data when the indexer is halted or has no checkpoint', () async {
      source.seedRegisteredUnit();
      source.patch('indexer_checkpoints', '${chainId}_$contract', {'status': 'HALTED'});
      var v = await verify();
      expect(v.verdict, VerificationVerdict.registered);
      expect(v.indexer.degraded, isTrue);

      source.remove('indexer_checkpoints', '${chainId}_$contract');
      v = await verify();
      expect(v.indexer.degraded, isTrue);
      expect(v.indexer.status, isNull);
    });

    test('reports cached reads', () async {
      source.seedRegisteredUnit();
      source.cached.add('medicine_units/$medicineId');
      expect((await verify()).fromCache, isTrue);
    });

    test('Firestore errors make the result unavailable, with a reason', () async {
      source.seedRegisteredUnit();
      source.error = const VerificationDataException('unavailable');
      var v = await verify();
      expect(v.verdict, VerificationVerdict.unavailable);
      expect(v.message, contains('could not be reached'));
      expect(stateForVerification(v, packageExpired: false), VerificationState.unavailable);

      source.error = const VerificationDataException('permission-denied');
      v = await verify();
      expect(v.message, contains('not allowed'));

      source.error = const VerificationDataException('timeout');
      expect((await verify()).verdict, VerificationVerdict.unavailable);
    });

    test('a malformed record makes the result unavailable instead of crashing', () async {
      source.seedRegisteredUnit();
      source.patch('medicine_units', medicineId, {'status': 'Teleported'});
      final v = await verify();
      expect(v.verdict, VerificationVerdict.unavailable);
      expect(v.message, contains('malformed'));
    });
  });

  test('no state is labelled genuine or (positively) verified', () {
    for (final state in VerificationState.values) {
      final label = VerificationStyle.of(state).label.toLowerCase();
      expect(label, isNot(contains('genuine')));
      expect(RegExp(r'(?<!not )verified').hasMatch(label), isFalse, reason: label);
    }
  });
}
