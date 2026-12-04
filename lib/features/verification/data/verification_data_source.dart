import 'dart:async';

import 'package:cloud_firestore/cloud_firestore.dart';

/// A document read for verification.
class VerificationDocument {
  const VerificationDocument(this.id, this.data, {this.fromCache = false});

  final String id;
  final Map<String, dynamic> data;
  final bool fromCache;
}

/// Raised when verification data cannot be read.
class VerificationDataException implements Exception {
  const VerificationDataException(this.code, [this.message]);

  /// Firestore error code (for example 'unavailable', 'permission-denied')
  /// or 'timeout'.
  final String code;
  final String? message;

  @override
  String toString() => 'VerificationDataException($code${message == null ? '' : ': $message'})';
}

/// Read-only access to the documents the verification read path needs.
abstract interface class VerificationDataSource {
  /// Returns the document, or null if it does not exist.
  /// Throws [VerificationDataException] if it cannot be read.
  Future<VerificationDocument?> getDocument(String collection, String id);
}

class FirestoreVerificationDataSource implements VerificationDataSource {
  FirestoreVerificationDataSource({
    FirebaseFirestore? firestore,
    this.timeout = const Duration(seconds: 10),
  }) : _firestore = firestore ?? FirebaseFirestore.instance;

  final FirebaseFirestore _firestore;
  final Duration timeout;

  @override
  Future<VerificationDocument?> getDocument(String collection, String id) async {
    try {
      final snapshot = await _firestore.collection(collection).doc(id).get().timeout(timeout);
      final data = snapshot.data();
      if (!snapshot.exists || data == null) {
        return null;
      }
      return VerificationDocument(
        snapshot.id,
        data,
        fromCache: snapshot.metadata.isFromCache,
      );
    } on FirebaseException catch (e) {
      throw VerificationDataException(e.code, e.message);
    } on TimeoutException {
      throw const VerificationDataException('timeout');
    }
  }
}
