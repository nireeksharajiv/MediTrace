import 'package:cloud_firestore/cloud_firestore.dart' show Timestamp;
import 'package:meditrace/core/services/connectivity_service.dart';
import 'package:meditrace/core/services/duplicate_serial_service.dart';
import 'package:meditrace/core/services/scan_history_service.dart';
import 'package:meditrace/features/medicine/data/medicine_repository.dart';
import 'package:meditrace/features/medicine/domain/entities/medicine.dart';
import 'package:meditrace/features/verification/data/verification_data_source.dart';

const chainId = 31337;
const contract = '0xcf7ed3acca5a467e9e704c703e8d87f634fb0fc9';
const gtin13 = '8901234567890';
const gtin14 = '08901234567890';
const serial = 'SN1';
const medicineId = '0x7d7874305ed1c68a42065516567014eb90b8200ef5ebae71f6a5504679c292a8';
const manufacturer = '0x70997970c51812dc3a010c7d01b50e0d17dc79c8';
const mfrKey = '0x1111111111111111111111111111111111111111111111111111111111111111';
const globalKey = '0x2222222222222222222222222222222222222222222222222222222222222222';
const batch = 'B-2029';
const expiry = '2029-12-31';
final expiryTimestamp = DateTime.utc(2029, 12, 31, 23, 59, 59).millisecondsSinceEpoch ~/ 1000;

/// In-memory documents keyed by "collection/id".
class FakeVerificationDataSource implements VerificationDataSource {
  final Map<String, Map<String, dynamic>> docs = {};
  final Set<String> cached = {};
  VerificationDataException? error;
  final List<String> reads = [];

  void put(String collection, String id, Map<String, dynamic> data) {
    docs['$collection/$id'] = data;
  }

  void remove(String collection, String id) => docs.remove('$collection/$id');

  @override
  Future<VerificationDocument?> getDocument(String collection, String id) async {
    reads.add('$collection/$id');
    final failure = error;
    if (failure != null) throw failure;
    final data = docs['$collection/$id'];
    if (data == null) return null;
    return VerificationDocument(id, Map.of(data), fromCache: cached.contains('$collection/$id'));
  }

  /// A registered, received, unrestricted unit with both batch records and
  /// a SYNCED checkpoint.
  void seedRegisteredUnit({String chainGtin = gtin13}) {
    put('indexer_checkpoints', '${chainId}_$contract', {
      'status': 'SYNCED',
      'lastIndexedBlock': 120,
      'checkpointTimestamp': Timestamp.fromDate(DateTime.utc(2027, 1, 1)),
    });
    put('medicine_lookup', '${gtin14}_$serial', {
      'medicineId': medicineId,
      'medicineIds': [medicineId],
      'ambiguous': false,
      'chainGtin': chainGtin,
      'chainId': chainId,
      'contractAddress': contract,
    });
    put('medicine_units', medicineId, {
      'medicineId': medicineId,
      'gtin': chainGtin,
      'serialNumber': serial,
      'batchNumber': batch,
      'expiryDate': expiry,
      'expiryTimestamp': expiryTimestamp,
      'registeredBy': manufacturer,
      'status': 'Received',
      'dispatchedTo': '0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc',
      'receivedBy': '0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc',
      'mfrBatchKey': mfrKey,
      'globalBatchKey': globalKey,
      'isQuarantined': false,
      'quarantineReason': null,
      'isRecalled': false,
      'recallReason': null,
    });
    put('batches', 'MFR_$mfrKey', {
      'batchKey': mfrKey,
      'batchType': 'MANUFACTURER',
      'gtin': chainGtin,
      'batchNumber': batch,
      'manufacturer': manufacturer,
      'isQuarantined': false,
      'isRecalled': false,
    });
    put('batches', 'GLOBAL_$globalKey', {
      'batchKey': globalKey,
      'batchType': 'GLOBAL',
      'gtin': chainGtin,
      'batchNumber': batch,
      'manufacturer': null,
      'isQuarantined': false,
      'isRecalled': false,
    });
  }

  void patch(String collection, String id, Map<String, dynamic> changes) {
    docs['$collection/$id'] = {...docs['$collection/$id']!, ...changes};
  }
}

class FakeConnectivityService extends ConnectivityService {
  FakeConnectivityService({required this.online});

  bool online;

  @override
  Future<bool> get isOnline async => online;

  @override
  Stream<bool> get onOnlineStatusChanged => const Stream.empty();
}

class FakeDuplicateSerialService implements DuplicateSerialDetectionService {
  FakeDuplicateSerialService({this.suspicious = false});

  final bool suspicious;
  int calls = 0;

  @override
  Future<bool> checkIsSuspicious({
    required String serialNumber,
    required String currentDeviceId,
    double? currentLatitude,
    double? currentLongitude,
  }) async {
    calls++;
    return suspicious;
  }
}

class FakeScanHistoryService implements ScanHistoryService {
  final List<Map<String, Object?>> logged = [];

  @override
  Future<void> logScan({
    required String serialNumber,
    required String gtin,
    required String verificationStatus,
    double? latitude,
    double? longitude,
    String? deviceId,
  }) async {
    logged.add({
      'serialNumber': serialNumber,
      'gtin': gtin,
      'verificationStatus': verificationStatus,
    });
  }
}

class FakeMedicineRepository implements MedicineRepository {
  FakeMedicineRepository([this.medicine]);

  final Medicine? medicine;

  @override
  Future<Medicine?> getMedicineByGtin(String gtin) async => medicine;
}

const catalogMedicine = Medicine(
  gtin: gtin13,
  medicineName: 'Paracetamol 500 mg',
  manufacturer: 'Example Pharma',
  batchNumber: 'CATALOG-BATCH',
  manufacturingDate: '2026-01-01',
  expiryDate: '2029-12-31',
  dosage: '500 mg',
  status: 'Genuine',
  description: 'Pain reliever',
);
