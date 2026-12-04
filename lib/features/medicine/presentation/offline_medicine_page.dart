import 'dart:async';

import 'package:flutter/material.dart';
import 'package:meditrace/core/services/connectivity_service.dart';
import 'package:meditrace/core/services/device_info_service.dart';
import 'package:meditrace/core/services/duplicate_serial_service.dart';
import 'package:meditrace/core/services/expiry_validation_service.dart';
import 'package:meditrace/core/services/scan_history_service.dart';
import 'package:meditrace/core/services/scan_pipeline_logger.dart';
import 'package:meditrace/features/medicine/data/medicine_repository.dart';
import 'package:meditrace/features/medicine/domain/entities/medicine.dart';
import 'package:meditrace/features/medicine/domain/entities/verification_result.dart';
import 'package:meditrace/features/medicine/domain/entities/verification_state.dart';
import 'package:meditrace/features/medicine/presentation/widgets/verification_badge.dart';
import 'package:meditrace/features/medicine/presentation/widgets/verification_dialogs.dart';
import 'package:meditrace/features/medicine/presentation/widgets/verification_presentation.dart';
import 'package:meditrace/features/verification/data/medicine_verification_repository.dart';
import 'package:meditrace/features/verification/domain/medicine_verification.dart';

/// Shows the decoded GS1 payload immediately, then checks the code against
/// the MediTrace ledger (indexed in Firestore) and loads catalog product
/// information when online.
class OfflineMedicinePage extends StatefulWidget {
  const OfflineMedicinePage({
    super.key,
    required this.payload,
    this.medicineRepository,
    this.verificationRepository,
    this.connectivityService,
    this.duplicateSerialService,
    this.scanHistoryService,
    this.clock,
  });

  final ScannedMedicinePayload payload;
  final MedicineRepository? medicineRepository;
  final MedicineVerificationRepository? verificationRepository;
  final ConnectivityService? connectivityService;
  final DuplicateSerialDetectionService? duplicateSerialService;
  final ScanHistoryService? scanHistoryService;

  /// Current time source (tests).
  final DateTime Function()? clock;

  @override
  State<OfflineMedicinePage> createState() => _OfflineMedicinePageState();
}

class _OfflineMedicinePageState extends State<OfflineMedicinePage> {
  late final MedicineRepository _medicineRepository;
  late final MedicineVerificationRepository _verificationRepository;
  late final ConnectivityService _connectivityService;
  late final DuplicateSerialDetectionService _duplicateSerialService;
  late final ScanHistoryService _scanHistoryService;
  late final bool _packageExpired;

  StreamSubscription<bool>? _connectivitySubscription;
  Medicine? _medicine;
  MedicineVerification? _verification;
  bool _isOnline = false;
  bool _isLookingUp = false;
  bool _hasPromptedDialog = false;
  bool _hasLoggedScan = false;

  VerificationState _verificationState = VerificationState.checking;

  DateTime _now() => widget.clock?.call() ?? DateTime.now();

  @override
  void initState() {
    super.initState();
    _medicineRepository = widget.medicineRepository ?? MedicineRepository();
    _verificationRepository =
        widget.verificationRepository ?? MedicineVerificationRepository();
    _connectivityService = widget.connectivityService ?? ConnectivityService();
    _duplicateSerialService =
        widget.duplicateSerialService ?? DuplicateSerialDetectionService();
    _scanHistoryService = widget.scanHistoryService ?? ScanHistoryService();

    // Immediate offline expiry check of the date printed in the code.
    _packageExpired = ExpiryValidationService.isExpired(widget.payload.expiryDate, _now());

    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted) return;

      if (_packageExpired && !_hasPromptedDialog) {
        _hasPromptedDialog = true;
        VerificationDialogs.showExpiredDialog(
          context: context,
          expiryDate: widget.payload.expiryDate,
        );
      }

      _connectivitySubscription = _connectivityService.onOnlineStatusChanged
          .listen(_handleConnectivityChange);
      _checkInitialConnectivity();
    });
  }

  Future<void> _checkInitialConnectivity() async {
    final isOnline = await _connectivityService.isOnline;
    await _handleConnectivityChange(isOnline);
  }

  Future<void> _handleConnectivityChange(bool isOnline) async {
    if (!mounted) return;
    setState(() {
      _isOnline = isOnline;
      if (!isOnline && _verification == null) {
        _verificationState =
            _packageExpired ? VerificationState.expired : VerificationState.offline;
      }
    });

    if (isOnline) {
      await _verifyOnline();
    } else {
      // Offline scan debug log without contacting Firestore
      ScanPipelineLogger.printLog(
        rawBarcode: widget.payload.rawBarcode,
        barcodeFormat: widget.payload.barcodeFormat,
        decodedText: widget.payload.rawBarcode,
        parsedGtin: widget.payload.gtin,
        parsedExpiry: widget.payload.expiryDate,
        parsedSerial: widget.payload.serialNumber,
        internetAvailable: false,
        firestoreDocRequested: 'None (Offline)',
        documentExists: 'N/A',
        repositoryResult: 'Skipped (Offline)',
      );
    }
  }

  Future<Medicine?> _loadCatalog() async {
    if (_medicine != null) return _medicine;
    try {
      return await _medicineRepository.getMedicineByGtin(widget.payload.gtin);
    } catch (e) {
      debugPrint('Catalog lookup failed: $e');
      return null;
    }
  }

  Future<void> _verifyOnline() async {
    final previous = _verification;
    if (_isLookingUp ||
        (previous != null && previous.verdict != VerificationVerdict.unavailable)) {
      return;
    }

    setState(() {
      _isLookingUp = true;
      _verificationState = VerificationState.checking;
    });

    try {
      final results = await Future.wait<Object?>([
        _loadCatalog(),
        _verificationRepository.verify(
          gtin: widget.payload.gtin,
          serialNumber: widget.payload.serialNumber,
          packageBatchNumber: widget.payload.batchNumber,
          packageExpiryDate: widget.payload.expiryDate,
          now: _now(),
        ),
      ]);
      final medicine = results[0] as Medicine?;
      final verification = results[1]! as MedicineVerification;

      ScanPipelineLogger.printLog(
        rawBarcode: widget.payload.rawBarcode,
        barcodeFormat: widget.payload.barcodeFormat,
        decodedText: widget.payload.rawBarcode,
        parsedGtin: widget.payload.gtin,
        parsedExpiry: widget.payload.expiryDate,
        parsedSerial: widget.payload.serialNumber,
        internetAvailable: true,
        firestoreDocRequested: 'medicine_lookup/${verification.scanKey ?? '-'}',
        documentExists: (verification.verdict == VerificationVerdict.registered).toString(),
        repositoryResult: '${verification.verdict.name}'
            '${verification.message == null ? '' : ' (${verification.message})'}',
      );

      if (!mounted) return;

      var state = stateForVerification(verification, packageExpired: _packageExpired);
      setState(() {
        _medicine = medicine;
        _verification = verification;
        _verificationState = state;
      });

      if (verification.verdict == VerificationVerdict.unavailable) {
        return;
      }

      final deviceId = DeviceInfoService.deviceId;
      final location = DeviceInfoService.currentLocation;

      // Copied-code detection only makes sense for a registered serial.
      if (state == VerificationState.registered) {
        final isSuspicious = await _duplicateSerialService.checkIsSuspicious(
          serialNumber: widget.payload.serialNumber,
          currentDeviceId: deviceId,
          currentLatitude: location['latitude'],
          currentLongitude: location['longitude'],
        );
        if (!mounted) return;
        if (isSuspicious) {
          state = VerificationState.suspicious;
          setState(() => _verificationState = state);
          if (!_hasPromptedDialog) {
            _hasPromptedDialog = true;
            VerificationDialogs.showSuspiciousDialog(context: context);
          }
        }
      }

      if (state == VerificationState.expired && !_hasPromptedDialog) {
        _hasPromptedDialog = true;
        VerificationDialogs.showExpiredDialog(
          context: context,
          expiryDate: verification.unit?.expiryDate ?? widget.payload.expiryDate,
        );
      }

      if (!_hasLoggedScan) {
        _hasLoggedScan = true;
        await _scanHistoryService.logScan(
          serialNumber: widget.payload.serialNumber,
          gtin: widget.payload.gtin,
          verificationStatus: VerificationStyle.of(state).historyStatus,
          latitude: location['latitude'],
          longitude: location['longitude'],
          deviceId: deviceId,
        );
      }
    } catch (e) {
      ScanPipelineLogger.printLog(
        rawBarcode: widget.payload.rawBarcode,
        barcodeFormat: widget.payload.barcodeFormat,
        decodedText: widget.payload.rawBarcode,
        parsedGtin: widget.payload.gtin,
        parsedExpiry: widget.payload.expiryDate,
        parsedSerial: widget.payload.serialNumber,
        internetAvailable: true,
        firestoreDocRequested: 'medicine_lookup',
        documentExists: 'unknown',
        repositoryResult: 'failure ($e)',
      );
      if (mounted) {
        setState(() => _verificationState = VerificationState.unavailable);
      }
    } finally {
      if (mounted) {
        setState(() => _isLookingUp = false);
      }
    }
  }

  Future<void> _retry() async {
    final isOnline = await _connectivityService.isOnline;
    await _handleConnectivityChange(isOnline);
  }

  @override
  void dispose() {
    _connectivitySubscription?.cancel();
    super.dispose();
  }

  List<String> _summaryDetails() {
    final verification = _verification;
    final details = <String>[];
    if (verification == null) return details;

    final safety = verification.safety;
    if (safety != null && safety.reason.isNotEmpty && !safety.isSafe) {
      details.add('Reason: ${safety.reason}');
    }
    if (verification.message != null) {
      details.add(verification.message!);
    }
    return details;
  }

  List<Widget> _notices() {
    final verification = _verification;
    if (verification == null) return const [];
    final notices = <Widget>[];

    if (verification.fromCache) {
      notices.add(const VerificationNotice(
        icon: Icons.history,
        text: 'Some records were loaded from this device\'s cache and may be out of date.',
      ));
    }
    final ledgerChecked = verification.verdict != VerificationVerdict.unavailable &&
        verification.verdict != VerificationVerdict.invalidInput;
    if (ledgerChecked && verification.indexer.degraded) {
      final status = verification.indexer.status;
      notices.add(VerificationNotice(
        icon: Icons.update_disabled,
        text: status == null
            ? 'The ledger index is not available, so this result may be out of date.'
            : 'The ledger index is not up to date (status: $status), so this result may be out of date.',
      ));
    }
    for (final conflict in verification.conflicts) {
      notices.add(VerificationNotice(icon: Icons.compare_arrows, text: conflict));
    }
    return notices;
  }

  static String _lifecycleText(UnitRecord unit) {
    switch (unit.status) {
      case 'Dispatched':
        return 'Dispatched by the manufacturer to a distributor';
      case 'Received':
        return 'Received by the distributor';
      default:
        return 'Registered by the manufacturer';
    }
  }

  @override
  Widget build(BuildContext context) {
    final medicine = _medicine;
    final verification = _verification;
    final unit = verification?.unit;
    final unavailable = _isOnline ? 'Unavailable' : 'Unavailable (Offline)';
    final canRetry = !_isLookingUp &&
        (_verificationState == VerificationState.unavailable ||
            _verificationState == VerificationState.offline);

    return Scaffold(
      appBar: AppBar(
        title: const Text('Medicine Verification'),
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
          if (_isLookingUp) const LinearProgressIndicator(),
          if (_isLookingUp) const SizedBox(height: 16),

          VerificationSummaryCard(
            state: _verificationState,
            details: _summaryDetails(),
          ),
          ..._notices(),
          if (canRetry)
            Align(
              alignment: Alignment.centerLeft,
              child: TextButton.icon(
                onPressed: _retry,
                icon: const Icon(Icons.refresh),
                label: const Text('Retry ledger check'),
              ),
            ),
          const SizedBox(height: 16),

          const _SectionTitle('Printed on the pack'),
          _MedicineDetail(label: 'GTIN', value: widget.payload.gtin),
          _MedicineDetail(label: 'Serial Number', value: widget.payload.serialNumber),
          _MedicineDetail(label: 'Batch Number', value: widget.payload.batchNumber),
          _MedicineDetail(label: 'Expiry Date', value: widget.payload.expiryDate),
          // Manufacturing Date is intentionally removed from Offline Verification screen.

          if (unit != null) ...[
            const _SectionTitle('Ledger record'),
            _MedicineDetail(label: 'Supply chain status', value: _lifecycleText(unit)),
            _MedicineDetail(label: 'Registered batch', value: unit.batchNumber),
            _MedicineDetail(label: 'Registered expiry date', value: unit.expiryDate),
            _MedicineDetail(label: 'Registered by (manufacturer address)', value: unit.registeredBy),
            if (verification!.indexer.lastIndexedBlock != null)
              _MedicineDetail(
                label: 'Ledger data indexed up to block',
                value: verification.indexer.lastIndexedBlock.toString(),
              ),
          ],

          const _SectionTitle('Product information (catalog)'),
          _MedicineDetail(
            label: 'Medicine Name',
            value: medicine?.medicineName ?? unavailable,
          ),
          _MedicineDetail(
            label: 'Manufacturer',
            value: medicine?.manufacturer ?? unavailable,
          ),
          _MedicineDetail(
            label: 'Dosage',
            value: medicine?.dosage ?? unavailable,
          ),
          _MedicineDetail(
            label: 'Description',
            value: medicine?.description ?? unavailable,
          ),

          const RegistrationDisclaimer(),
        ],
      ),
    );
  }
}

class _SectionTitle extends StatelessWidget {
  const _SectionTitle(this.text);

  final String text;

  @override
  Widget build(BuildContext context) {
    return Padding(
      padding: const EdgeInsets.only(top: 8, bottom: 12),
      child: Text(text, style: Theme.of(context).textTheme.titleSmall),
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
