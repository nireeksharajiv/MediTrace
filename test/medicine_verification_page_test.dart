import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:meditrace/features/medicine/domain/entities/verification_result.dart';
import 'package:meditrace/features/medicine/presentation/medicine_page.dart';
import 'package:meditrace/features/medicine/presentation/offline_medicine_page.dart';
import 'package:meditrace/features/medicine/presentation/widgets/verification_presentation.dart';
import 'package:meditrace/features/verification/data/medicine_verification_repository.dart';
import 'package:meditrace/features/verification/data/verification_data_source.dart';

import 'helpers/fakes.dart';

const gs = '\u001d';

void main() {
  late FakeVerificationDataSource source;
  late FakeScanHistoryService history;
  late FakeDuplicateSerialService duplicates;

  setUp(() {
    source = FakeVerificationDataSource();
    history = FakeScanHistoryService();
    duplicates = FakeDuplicateSerialService();
  });

  Future<void> pumpScan(
    WidgetTester tester, {
    bool online = true,
    String raw = '0108901234567890' '17291231' '10B-2029$gs' '21SN1',
    FakeDuplicateSerialService? duplicateService,
  }) async {
    await tester.binding.setSurfaceSize(const Size(800, 2400));
    addTearDown(() => tester.binding.setSurfaceSize(null));
    await tester.pumpWidget(MaterialApp(
      home: OfflineMedicinePage(
        payload: ScannedMedicinePayload.parse(raw),
        medicineRepository: FakeMedicineRepository(catalogMedicine),
        verificationRepository: MedicineVerificationRepository(
          dataSource: source,
          chainId: chainId,
          contractAddress: contract,
        ),
        connectivityService: FakeConnectivityService(online: online),
        duplicateSerialService: duplicateService ?? duplicates,
        scanHistoryService: history,
        clock: () => DateTime(2027, 1, 1),
      ),
    ));
    await tester.pumpAndSettle();
  }

  testWidgets('registered unit: shows Registered, ledger record and the disclaimer', (tester) async {
    source.seedRegisteredUnit();
    await pumpScan(tester);

    expect(find.text('Registered'), findsWidgets);
    expect(find.text('Received by the distributor'), findsOneWidget);
    expect(find.text('Paracetamol 500 mg'), findsOneWidget);
    expect(find.text(RegistrationDisclaimer.text), findsOneWidget);
    expect(find.textContaining('Genuine'), findsNothing);
    expect(find.text('Verified'), findsNothing);
    expect(history.logged.single['verificationStatus'], 'Registered');
    expect(duplicates.calls, 1);
  });

  testWidgets('unknown serial: shows Not registered', (tester) async {
    source.seedRegisteredUnit();
    await pumpScan(tester, raw: '0108901234567890' '21UNKNOWN');

    expect(find.text('Not registered'), findsWidgets);
    expect(find.text('Ledger record'), findsNothing);
    expect(history.logged.single['verificationStatus'], 'NotRegistered');
    expect(duplicates.calls, 0, reason: 'copied-code detection only for registered serials');
  });

  testWidgets('recalled batch: shows Recalled with the reason', (tester) async {
    source.seedRegisteredUnit();
    source.patch('batches', 'MFR_$mfrKey', {'isRecalled': true, 'recallReason': 'Contamination'});
    await pumpScan(tester);

    expect(find.text('Recalled'), findsWidgets);
    expect(find.text('Reason: Contamination'), findsOneWidget);
  });

  testWidgets('registered but scanned elsewhere: shows Suspicious', (tester) async {
    source.seedRegisteredUnit();
    await pumpScan(tester, duplicateService: FakeDuplicateSerialService(suspicious: true));

    expect(find.text('⚠ Suspicious Medicine'), findsOneWidget);
    await tester.tap(find.text('OK'));
    await tester.pumpAndSettle();
    expect(find.text('Suspicious'), findsWidgets);
    expect(history.logged.single['verificationStatus'], 'Suspicious');
  });

  testWidgets('package batch differing from the ledger is reported', (tester) async {
    source.seedRegisteredUnit();
    await pumpScan(tester, raw: '0108901234567890' '17291231' '10B-9999$gs' '21SN1');

    expect(find.textContaining('differs from the registered batch'), findsOneWidget);
  });

  testWidgets('stale indexer: result shown with an out-of-date notice', (tester) async {
    source.seedRegisteredUnit();
    source.patch('indexer_checkpoints', '${chainId}_$contract', {'status': 'HALTED'});
    await pumpScan(tester);

    expect(find.text('Registered'), findsWidgets);
    expect(find.textContaining('not up to date (status: HALTED)'), findsOneWidget);
  });

  testWidgets('Firestore unavailable: shows Unavailable and retry recovers', (tester) async {
    source.seedRegisteredUnit();
    source.error = const VerificationDataException('unavailable');
    await pumpScan(tester);

    expect(find.text('Unavailable'), findsWidgets);
    expect(find.textContaining('could not be reached'), findsOneWidget);
    expect(history.logged, isEmpty, reason: 'failed checks are not logged as scans');

    source.error = null;
    await tester.tap(find.text('Retry ledger check'));
    await tester.pumpAndSettle();
    expect(find.text('Registered'), findsWidgets);
    expect(history.logged.single['verificationStatus'], 'Registered');
  });

  testWidgets('offline: decoded data only, never shown as registered', (tester) async {
    source.seedRegisteredUnit();
    await pumpScan(tester, online: false);

    expect(find.text('Not verified (offline)'), findsWidgets);
    expect(find.text('B-2029'), findsOneWidget);
    expect(find.text('SN1'), findsOneWidget);
    expect(source.reads, isEmpty);
    expect(history.logged, isEmpty);
  });

  testWidgets('code without a serial number: Cannot verify', (tester) async {
    await pumpScan(tester, raw: '(01)08901234567890(17)291231');

    expect(find.text('Cannot verify'), findsWidgets);
    expect(find.textContaining('no serial number'), findsOneWidget);
  });

  testWidgets('manual GTIN search shows product info only, without catalog status', (tester) async {
    await tester.pumpWidget(MaterialApp(
      home: MedicinePage(medicine: catalogMedicine, scanHistoryService: history),
    ));
    await tester.pumpAndSettle();

    expect(find.text('Product info only'), findsWidgets);
    expect(find.text('Genuine'), findsNothing);
    expect(find.text('Verified'), findsNothing);
    expect(history.logged.single['serialNumber'], 'N/A');
    expect(history.logged.single['verificationStatus'], 'ProductInfoOnly');
  });
}
