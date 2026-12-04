import 'package:cloud_firestore/cloud_firestore.dart' show Timestamp;
import 'package:meditrace/core/config/backend_config.dart';
import 'package:meditrace/features/verification/data/verification_data_source.dart';
import 'package:meditrace/features/verification/domain/gtin.dart';
import 'package:meditrace/features/verification/domain/medicine_verification.dart';

/// Resolves a scanned GTIN + serial number against the indexer's
/// blockchain-derived Firestore read model, following
/// indexer/BACKEND_DATA_CONTRACT.md:
///
///   indexer_checkpoints/{chainId}_{contract}  freshness
///   medicine_lookup/{gtin14}_{serial}         identity (medicineId)
///   medicine_units/{medicineId}               lifecycle, unit restrictions
///   batches/MFR_{key}, batches/GLOBAL_{key}   batch restrictions
///
/// The product catalog (`medicines`) is never used for this decision.
class MedicineVerificationRepository {
  MedicineVerificationRepository({
    VerificationDataSource? dataSource,
    int? chainId,
    String? contractAddress,
  })  : _dataSource = dataSource ??
            FirestoreVerificationDataSource(timeout: BackendConfig.readTimeout),
        chainId = chainId ?? BackendConfig.chainId,
        contractAddress = (contractAddress ?? BackendConfig.contractAddress).toLowerCase();

  final VerificationDataSource _dataSource;
  final int chainId;
  final String contractAddress;

  static const collectionCheckpoints = 'indexer_checkpoints';
  static const collectionLookup = 'medicine_lookup';
  static const collectionUnits = 'medicine_units';
  static const collectionBatches = 'batches';

  /// [packageBatchNumber] and [packageExpiryDate] are the values printed in
  /// the scanned code; differences from the ledger are reported as
  /// conflicts. [now] defaults to the current time.
  Future<MedicineVerification> verify({
    required String gtin,
    required String serialNumber,
    String? packageBatchNumber,
    String? packageExpiryDate,
    DateTime? now,
  }) async {
    final nowSec = (now ?? DateTime.now()).millisecondsSinceEpoch ~/ 1000;
    final gtin14 = Gtin.normalize(gtin);
    final hasSerial = serialNumber.isNotEmpty &&
        serialNumber != 'N/A' &&
        serialNumber != 'Unavailable';

    if (gtin14 == null) {
      return const MedicineVerification(
        verdict: VerificationVerdict.invalidInput,
        message: 'The scanned code does not contain a valid GTIN.',
      );
    }
    if (!hasSerial) {
      return const MedicineVerification(
        verdict: VerificationVerdict.invalidInput,
        message: 'The scanned code has no serial number, so this unit cannot be checked.',
      );
    }
    final scanKey = Gtin.scanKey(gtin14, serialNumber)!;

    var fromCache = false;
    Future<VerificationDocument?> read(String collection, String id) async {
      final doc = await _dataSource.getDocument(collection, id);
      if (doc != null && doc.fromCache) fromCache = true;
      return doc;
    }

    try {
      final indexer = _freshness(await read(collectionCheckpoints, '${chainId}_$contractAddress'));

      MedicineVerification result(
        VerificationVerdict verdict, {
        UnitRecord? unit,
        EffectiveSafety? safety,
        List<String> conflicts = const [],
      }) =>
          MedicineVerification(
            verdict: verdict,
            scanKey: scanKey,
            unit: unit,
            safety: safety,
            conflicts: conflicts,
            indexer: indexer,
            fromCache: fromCache,
          );

      final lookup = await read(collectionLookup, scanKey);
      if (lookup == null ||
          lookup.data['chainId'] != chainId ||
          (lookup.data['contractAddress'] as String?)?.toLowerCase() != contractAddress) {
        return result(VerificationVerdict.notRegistered);
      }

      if (lookup.data['ambiguous'] == true) {
        final ids = lookup.data['medicineIds'];
        final count = ids is List ? ids.length : 2;
        return result(
          VerificationVerdict.ambiguous,
          conflicts: ['$count ledger registrations match this GTIN and serial number.'],
        );
      }

      final medicineId = lookup.data['medicineId'];
      if (medicineId is! String || medicineId.isEmpty) {
        throw const FormatException('medicine_lookup entry has no medicineId.');
      }

      final unitDoc = await read(collectionUnits, medicineId);
      if (unitDoc == null) {
        // Derived index entry whose registration is no longer on the ledger
        // (for example removed by a chain reorganization).
        return result(
          VerificationVerdict.notRegistered,
          conflicts: ['The registration this code pointed to is no longer on the ledger.'],
        );
      }
      final unit = UnitRecord.fromMap(medicineId, unitDoc.data);

      final batchDocs = await Future.wait([
        read(collectionBatches, 'MFR_${unit.mfrBatchKey.toLowerCase()}'),
        read(collectionBatches, 'GLOBAL_${unit.globalBatchKey.toLowerCase()}'),
      ]);
      final mfrBatch = batchDocs[0] == null ? null : BatchRecord.fromMap(batchDocs[0]!.id, batchDocs[0]!.data);
      final globalBatch =
          batchDocs[1] == null ? null : BatchRecord.fromMap(batchDocs[1]!.id, batchDocs[1]!.data);

      final conflicts = <String>[
        ..._packageConflicts(unit, packageBatchNumber, packageExpiryDate),
      ];
      final safety = computeEffectiveSafety(unit, mfrBatch, globalBatch, nowSec);

      return result(
        VerificationVerdict.registered,
        unit: unit,
        safety: safety,
        conflicts: conflicts,
      );
    } on VerificationDataException catch (e) {
      return MedicineVerification(
        verdict: VerificationVerdict.unavailable,
        scanKey: scanKey,
        fromCache: fromCache,
        message: _messageFor(e),
      );
    } on FormatException catch (e) {
      return MedicineVerification(
        verdict: VerificationVerdict.unavailable,
        scanKey: scanKey,
        fromCache: fromCache,
        message: 'The verification record is malformed (${e.message}).',
      );
    }
  }

  IndexerFreshness _freshness(VerificationDocument? checkpoint) {
    if (checkpoint == null) {
      return const IndexerFreshness();
    }
    final data = checkpoint.data;
    final status = data['status'] as String?;
    final ts = data['checkpointTimestamp'];
    final block = data['lastIndexedBlock'];
    return IndexerFreshness(
      status: status,
      lastIndexedBlock: block is num ? block.toInt() : null,
      checkpointTime: ts is Timestamp ? ts.toDate() : (ts is DateTime ? ts : null),
      degraded: status == null || status == 'HALTED' || status == 'RECOVERING',
    );
  }

  static List<String> _packageConflicts(
    UnitRecord unit,
    String? packageBatchNumber,
    String? packageExpiryDate,
  ) {
    bool present(String? v) =>
        v != null && v.isNotEmpty && v != 'N/A' && !v.startsWith('Unavailable');

    final conflicts = <String>[];
    if (present(packageBatchNumber) && packageBatchNumber!.trim() != unit.batchNumber) {
      conflicts.add(
        'The batch number on the package ($packageBatchNumber) differs from the registered batch (${unit.batchNumber}).',
      );
    }
    if (present(packageExpiryDate) && packageExpiryDate!.trim() != unit.expiryDate) {
      conflicts.add(
        'The expiry date on the package ($packageExpiryDate) differs from the registered expiry date (${unit.expiryDate}).',
      );
    }
    return conflicts;
  }

  static String _messageFor(VerificationDataException e) {
    switch (e.code) {
      case 'unavailable':
      case 'timeout':
      case 'deadline-exceeded':
        return 'The verification service could not be reached. Check your connection and try again.';
      case 'permission-denied':
      case 'unauthenticated':
        return 'The app is not allowed to read verification records.';
      default:
        return 'Verification failed (${e.code}).';
    }
  }
}
