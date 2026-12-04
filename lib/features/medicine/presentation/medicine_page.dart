import 'package:flutter/material.dart';
import 'package:meditrace/core/services/device_info_service.dart';
import 'package:meditrace/core/services/duplicate_serial_service.dart';
import 'package:meditrace/core/services/expiry_validation_service.dart';
import 'package:meditrace/core/services/scan_history_service.dart';
import 'package:meditrace/features/medicine/domain/entities/medicine.dart';
import 'package:meditrace/features/medicine/domain/entities/verification_state.dart';
import 'package:meditrace/features/medicine/presentation/widgets/verification_badge.dart';
import 'package:meditrace/features/medicine/presentation/widgets/verification_dialogs.dart';
import 'package:meditrace/features/medicine/presentation/widgets/verification_presentation.dart';

/// Catalog product information for a manually searched GTIN.
///
/// A GTIN alone identifies a product, not an individual pack, so this page
/// never shows a verification result: the pack's Data Matrix must be scanned
/// for the ledger check.
class MedicinePage extends StatefulWidget {
  const MedicinePage({
    super.key,
    required this.medicine,
    this.duplicateSerialService,
    this.scanHistoryService,
  });

  final Medicine medicine;
  /// Retained for API compatibility. A manual search has no scanned serial
  /// number, so copied-code detection does not apply here.
  final DuplicateSerialDetectionService? duplicateSerialService;
  final ScanHistoryService? scanHistoryService;

  @override
  State<MedicinePage> createState() => _MedicinePageState();
}

class _MedicinePageState extends State<MedicinePage> {
  late final ScanHistoryService _scanHistoryService;

  VerificationState _verificationState = VerificationState.productInfoOnly;

  @override
  void initState() {
    super.initState();
    _scanHistoryService = widget.scanHistoryService ?? ScanHistoryService();

    final isExpired = ExpiryValidationService.isExpired(widget.medicine.expiryDate);
    _verificationState =
        isExpired ? VerificationState.expired : VerificationState.productInfoOnly;

    debugPrint('''
Navigation Target: MedicinePage
↓

MedicineDetails Loaded: ${widget.medicine.medicineName} (GTIN: ${widget.medicine.gtin})
''');

    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted) return;
      _performVerificationChecks(isExpired);
    });
  }

  Future<void> _performVerificationChecks(bool isExpired) async {
    final deviceId = DeviceInfoService.deviceId;
    final location = DeviceInfoService.currentLocation;

    if (isExpired) {
      VerificationDialogs.showExpiredDialog(
        context: context,
        expiryDate: widget.medicine.expiryDate,
      );
    }

    // The catalog's serial number belongs to no particular pack, so it is
    // not logged: logging it would make copied-code detection flag every
    // user who searches the same GTIN.
    await _scanHistoryService.logScan(
      serialNumber: 'N/A',
      gtin: widget.medicine.gtin,
      verificationStatus: VerificationStyle.of(_verificationState).historyStatus,
      latitude: location['latitude'],
      longitude: location['longitude'],
      deviceId: deviceId,
    );
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      appBar: AppBar(
        title: const Text('Medicine Details'),
        actions: [
          Padding(
            padding: const EdgeInsets.only(right: 16),
            child: Center(
              child: VerificationBadge(state: _verificationState),
            ),
          ),
        ],
      ),
      body: ListView(
        padding: const EdgeInsets.all(24),
        children: [
          Text(
            widget.medicine.medicineName,
            style: Theme.of(context).textTheme.headlineSmall,
          ),
          const SizedBox(height: 16),
          VerificationSummaryCard(state: _verificationState),
          const SizedBox(height: 24),
          _MedicineDetail(label: 'Manufacturer', value: widget.medicine.manufacturer),
          _MedicineDetail(label: 'Batch Number', value: widget.medicine.batchNumber),
          _MedicineDetail(
            label: 'Manufacturing Date',
            value: widget.medicine.manufacturingDate,
          ),
          _MedicineDetail(label: 'Expiry Date', value: widget.medicine.expiryDate),
          _MedicineDetail(label: 'GTIN', value: widget.medicine.gtin),
          _MedicineDetail(label: 'Serial Number', value: widget.medicine.serialNumber),
          _MedicineDetail(label: 'Dosage', value: widget.medicine.dosage),
          _MedicineDetail(label: 'Description', value: widget.medicine.description),
          const RegistrationDisclaimer(),
        ],
      ),
    );
  }
}

class _MedicineDetail extends StatelessWidget {
  const _MedicineDetail({required this.label, required this.value});

  final String label;
  final String value;

  @override
  Widget build(BuildContext context) {
    return Padding(
      padding: const EdgeInsets.only(bottom: 16),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(label, style: Theme.of(context).textTheme.labelLarge),
          const SizedBox(height: 4),
          Text(value, style: Theme.of(context).textTheme.bodyLarge),
        ],
      ),
    );
  }
}
