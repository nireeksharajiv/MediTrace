// Result model and safety rules for medicine verification.
//
// Mirrors indexer/BACKEND_DATA_CONTRACT.md and
// indexer/src/readModel/verification.ts.

/// Answer to "is this GTIN + serial number registered on the ledger?".
enum VerificationVerdict {
  /// Registered on-chain; see lifecycle and safety.
  registered,

  /// No on-chain registration is indexed for this GTIN + serial number.
  notRegistered,

  /// More than one on-chain registration maps to this scan.
  ambiguous,

  /// The scan does not contain a usable GTIN or serial number.
  invalidInput,

  /// The verification records could not be read (network, permissions,
  /// timeout or malformed data).
  unavailable,
}

/// Effective safety, in the contract's precedence order plus expiry.
enum SafetyStatus {
  normal,
  quarantined,
  recalled,
  expired,

  /// Safety could not be determined (for example a batch record is
  /// missing). Never to be shown as safe.
  unverified,
}

class EffectiveSafety {
  const EffectiveSafety(this.status, [this.reason = '']);

  final SafetyStatus status;
  final String reason;

  bool get isSafe => status == SafetyStatus.normal;
}

/// The subset of a medicine_units document the app uses.
class UnitRecord {
  const UnitRecord({
    required this.medicineId,
    required this.gtin,
    required this.serialNumber,
    required this.batchNumber,
    required this.expiryDate,
    required this.expiryTimestamp,
    required this.registeredBy,
    required this.status,
    required this.mfrBatchKey,
    required this.globalBatchKey,
    this.dispatchedTo,
    this.receivedBy,
    this.isQuarantined = false,
    this.quarantineReason,
    this.isRecalled = false,
    this.recallReason,
  });

  final String medicineId;
  final String gtin;
  final String serialNumber;
  final String batchNumber;
  final String expiryDate;

  /// Unix seconds at 23:59:59 UTC of the expiry date.
  final int expiryTimestamp;
  final String registeredBy;

  /// 'Registered', 'Dispatched' or 'Received'.
  final String status;
  final String mfrBatchKey;
  final String globalBatchKey;
  final String? dispatchedTo;
  final String? receivedBy;
  final bool isQuarantined;
  final String? quarantineReason;
  final bool isRecalled;
  final String? recallReason;

  static const _lifecycleStates = {'Registered', 'Dispatched', 'Received'};

  /// Throws FormatException if required fields are missing or invalid.
  factory UnitRecord.fromMap(String id, Map<String, dynamic> data) {
    final status = _requireString(data, 'status');
    if (!_lifecycleStates.contains(status)) {
      throw FormatException('medicine_units/$id has unknown status "$status".');
    }
    final expiryTimestamp = data['expiryTimestamp'];
    if (expiryTimestamp is! num) {
      throw FormatException('medicine_units/$id is missing expiryTimestamp.');
    }
    return UnitRecord(
      medicineId: id,
      gtin: _requireString(data, 'gtin'),
      serialNumber: _requireString(data, 'serialNumber'),
      batchNumber: _requireString(data, 'batchNumber'),
      expiryDate: _requireString(data, 'expiryDate'),
      expiryTimestamp: expiryTimestamp.toInt(),
      registeredBy: _requireString(data, 'registeredBy'),
      status: status,
      mfrBatchKey: _requireString(data, 'mfrBatchKey'),
      globalBatchKey: _requireString(data, 'globalBatchKey'),
      dispatchedTo: data['dispatchedTo'] as String?,
      receivedBy: data['receivedBy'] as String?,
      isQuarantined: data['isQuarantined'] == true,
      quarantineReason: data['quarantineReason'] as String?,
      isRecalled: data['isRecalled'] == true,
      recallReason: data['recallReason'] as String?,
    );
  }
}

/// The subset of a batches document the app uses.
class BatchRecord {
  const BatchRecord({
    required this.batchKey,
    required this.batchType,
    required this.gtin,
    required this.batchNumber,
    this.manufacturer,
    this.isQuarantined = false,
    this.quarantineReason,
    this.isRecalled = false,
    this.recallReason,
  });

  final String batchKey;

  /// 'MANUFACTURER' or 'GLOBAL'.
  final String batchType;
  final String gtin;
  final String batchNumber;
  final String? manufacturer;
  final bool isQuarantined;
  final String? quarantineReason;
  final bool isRecalled;
  final String? recallReason;

  factory BatchRecord.fromMap(String id, Map<String, dynamic> data) {
    return BatchRecord(
      batchKey: _requireString(data, 'batchKey'),
      batchType: _requireString(data, 'batchType'),
      gtin: _requireString(data, 'gtin'),
      batchNumber: _requireString(data, 'batchNumber'),
      manufacturer: data['manufacturer'] as String?,
      isQuarantined: data['isQuarantined'] == true,
      quarantineReason: data['quarantineReason'] as String?,
      isRecalled: data['isRecalled'] == true,
      recallReason: data['recallReason'] as String?,
    );
  }
}

String _requireString(Map<String, dynamic> data, String field) {
  final value = data[field];
  if (value is! String || value.isEmpty) {
    throw FormatException('Field "$field" is missing or invalid.');
  }
  return value;
}

/// Effective safety of a unit at [nowSec] (Unix seconds).
///
/// Order (mirrors MediTrace.sol _checkRestriction, then expiry):
/// unit recall, manufacturer-batch recall, global-batch recall,
/// unit quarantine, manufacturer-batch quarantine, global-batch quarantine,
/// expired, normal. Without both batch records (or with records that do not
/// belong to the unit) the result is [SafetyStatus.unverified], never normal.
EffectiveSafety computeEffectiveSafety(
  UnitRecord unit,
  BatchRecord? mfrBatch,
  BatchRecord? globalBatch,
  int nowSec,
) {
  if (mfrBatch != null &&
      (mfrBatch.batchType != 'MANUFACTURER' ||
          mfrBatch.gtin != unit.gtin ||
          mfrBatch.batchNumber != unit.batchNumber ||
          (mfrBatch.manufacturer ?? '').toLowerCase() != unit.registeredBy.toLowerCase())) {
    return const EffectiveSafety(
      SafetyStatus.unverified,
      'Manufacturer batch record does not match this unit.',
    );
  }
  if (globalBatch != null &&
      (globalBatch.batchType != 'GLOBAL' ||
          globalBatch.gtin != unit.gtin ||
          globalBatch.batchNumber != unit.batchNumber)) {
    return const EffectiveSafety(
      SafetyStatus.unverified,
      'Global batch record does not match this unit.',
    );
  }

  if (unit.isRecalled) {
    return EffectiveSafety(SafetyStatus.recalled, unit.recallReason ?? 'Unit recalled');
  }
  if (mfrBatch?.isRecalled ?? false) {
    return EffectiveSafety(
      SafetyStatus.recalled,
      mfrBatch!.recallReason ?? 'Manufacturer batch recalled',
    );
  }
  if (globalBatch?.isRecalled ?? false) {
    return EffectiveSafety(
      SafetyStatus.recalled,
      globalBatch!.recallReason ?? 'Batch recalled',
    );
  }
  if (unit.isQuarantined) {
    return EffectiveSafety(
      SafetyStatus.quarantined,
      unit.quarantineReason ?? 'Unit quarantined',
    );
  }
  if (mfrBatch?.isQuarantined ?? false) {
    return EffectiveSafety(
      SafetyStatus.quarantined,
      mfrBatch!.quarantineReason ?? 'Manufacturer batch quarantined',
    );
  }
  if (globalBatch?.isQuarantined ?? false) {
    return EffectiveSafety(
      SafetyStatus.quarantined,
      globalBatch!.quarantineReason ?? 'Batch quarantined',
    );
  }
  if (mfrBatch == null || globalBatch == null) {
    return const EffectiveSafety(
      SafetyStatus.unverified,
      'Batch safety records are unavailable, so recalls and quarantines could not be checked.',
    );
  }
  if (nowSec > unit.expiryTimestamp) {
    return const EffectiveSafety(SafetyStatus.expired, 'Medicine has expired');
  }
  return const EffectiveSafety(SafetyStatus.normal);
}

/// Freshness of the indexed ledger data.
class IndexerFreshness {
  const IndexerFreshness({
    this.status,
    this.lastIndexedBlock,
    this.checkpointTime,
    this.degraded = true,
  });

  final String? status;
  final int? lastIndexedBlock;
  final DateTime? checkpointTime;

  /// True when the indexer is HALTED or RECOVERING (or no checkpoint
  /// exists): the data may be out of date.
  final bool degraded;
}

class MedicineVerification {
  const MedicineVerification({
    required this.verdict,
    this.scanKey,
    this.unit,
    this.safety,
    this.conflicts = const [],
    this.indexer = const IndexerFreshness(),
    this.fromCache = false,
    this.message,
  });

  final VerificationVerdict verdict;
  final String? scanKey;

  /// The registered unit (only for [VerificationVerdict.registered]).
  final UnitRecord? unit;

  /// Null unless the unit is registered.
  final EffectiveSafety? safety;

  /// Disagreements, for example between the package and the ledger.
  final List<String> conflicts;
  final IndexerFreshness indexer;

  /// True when any record was served from the device cache rather than
  /// the server.
  final bool fromCache;

  /// Explanation for [VerificationVerdict.invalidInput] and
  /// [VerificationVerdict.unavailable].
  final String? message;

  bool get isRegisteredAndSafe =>
      verdict == VerificationVerdict.registered && (safety?.isSafe ?? false);
}
