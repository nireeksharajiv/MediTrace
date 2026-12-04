abstract final class Gs1ParserService {
  /// GS1 group separator (FNC1 inside the data), ASCII 29.
  static const String groupSeparator = '\u001d';

  /// Symbology identifiers some scanners prepend (Data Matrix, QR, GS1-128,
  /// DataBar, GS1 composite).
  static const List<String> _symbologyIdentifiers = [
    ']d2',
    ']Q3',
    ']C1',
    ']e0',
    ']J1',
  ];

  /// Fixed-length AIs (length of the value, excluding the AI).
  static const Map<String, int> _fixedLengthAis = {
    '00': 18,
    '01': 14,
    '02': 14,
    '11': 6,
    '12': 6,
    '13': 6,
    '15': 6,
    '16': 6,
    '17': 6,
    '20': 2,
  };

  /// Variable-length AIs (maximum length of the value), terminated by the
  /// group separator or the end of the data.
  static const Map<String, int> _variableLengthAis = {
    '10': 20,
    '21': 20,
    '22': 20,
    '240': 30,
    '241': 30,
    '30': 8,
    '37': 8,
    '90': 30,
    '91': 90,
    '92': 90,
    '93': 90,
    '94': 90,
    '95': 90,
    '96': 90,
    '97': 90,
    '98': 90,
    '99': 90,
  };

  /// Decodes a GS1 Data Matrix payload: AI (01) GTIN, AI (10) batch/lot,
  /// AI (17) expiry date and AI (21) serial number.
  ///
  /// Accepts raw GS1 element strings (with group separators and an optional
  /// symbology identifier), bracketed human-readable notation and the
  /// key=value test format. Returns the keys gtin, expiryDate, serialNumber
  /// and batchNumber. Missing values are 'Unavailable' (expiry) or 'N/A'.
  /// Throws FormatException('Unable to decode GS1 Data Matrix.') if no GTIN
  /// can be decoded.
  static Map<String, String> parsePayload(String rawPayload) {
    final normalized = rawPayload
        .replaceAll('\r\n', '\n')
        .replaceAll('\r', '\n')
        .trim();

    if (normalized.isEmpty) {
      throw const FormatException('Unable to decode GS1 Data Matrix.');
    }

    String gtin = '';
    String expiryDate = '';
    String serialNumber = '';
    String batchNumber = '';

    // 1. Raw GS1 element string: 01<14 digits>17<YYMMDD>10<lot><GS>21<serial>
    final elements = parseElementString(normalized);
    if (elements != null) {
      gtin = elements['01'] ?? '';
      batchNumber = elements['10'] ?? '';
      serialNumber = elements['21'] ?? '';
      final expiry = elements['17'];
      if (expiry != null) {
        expiryDate = _formatYymmdd(expiry);
      }
    }

    // 2. Bracketed GS1 AI format: (01)...(17)...(10)...(21)...
    if (gtin.isEmpty &&
        (normalized.contains('(01)') ||
            normalized.contains('(17)') ||
            normalized.contains('(21)'))) {
      final gtinMatch = RegExp(r'\(01\)\s*(\d{8,14})').firstMatch(normalized);
      if (gtinMatch != null) {
        gtin = gtinMatch.group(1)!;
      }

      final expMatch = RegExp(r'\(17\)\s*(\d{6})').firstMatch(normalized);
      if (expMatch != null) {
        expiryDate = _formatYymmdd(expMatch.group(1)!);
      }

      final snMatch = RegExp(r'\(21\)\s*([^\(\s\u001d]+)').firstMatch(normalized);
      if (snMatch != null) {
        serialNumber = snMatch.group(1)!;
      }

      final batchMatch = RegExp(r'\(10\)\s*([^\(\s\u001d]+)').firstMatch(normalized);
      if (batchMatch != null) {
        batchNumber = batchMatch.group(1)!;
      }
    }

    // 3. Key-value / label format: GTIN=... EXP=... SN=... BATCH=...
    if (gtin.isEmpty) {
      final gtinMatch = RegExp(
        r'(?:GTIN|01)\s*[:=]\s*(\d{8,14})',
        caseSensitive: false,
      ).firstMatch(normalized);
      if (gtinMatch != null) {
        gtin = gtinMatch.group(1)!;
      }
    }

    if (expiryDate.isEmpty) {
      final expMatch = RegExp(
        r'(?:Expiry\s*Date|EXP|17)\s*[:=]\s*([0-9]{4}-[0-9]{2}-[0-9]{2}|[0-9]{6})',
        caseSensitive: false,
      ).firstMatch(normalized);
      if (expMatch != null) {
        final val = expMatch.group(1)!;
        expiryDate = val.length == 6 ? _formatYymmdd(val) : val;
      }
    }

    if (serialNumber.isEmpty) {
      final snMatch = RegExp(
        r'(?:Serial\s*(?:Number)?|SN|21)\s*[:=]\s*([A-Za-z0-9_-]+)',
        caseSensitive: false,
      ).firstMatch(normalized);
      if (snMatch != null) {
        serialNumber = snMatch.group(1)!;
      }
    }

    if (batchNumber.isEmpty) {
      final batchMatch = RegExp(
        r'(?:Batch\s*(?:Number)?|LOT|10)\s*[:=]\s*([A-Za-z0-9_\-/.]+)',
        caseSensitive: false,
      ).firstMatch(normalized);
      if (batchMatch != null) {
        batchNumber = batchMatch.group(1)!;
      }
    }

    // 4. Last-resort fallbacks for unstructured text: a standalone GTIN and
    // an ISO date. Serial and batch are never guessed from free text.
    if (gtin.isEmpty) {
      final standaloneGtin = RegExp(r'\b\d{13,14}\b').firstMatch(normalized);
      if (standaloneGtin != null) {
        gtin = standaloneGtin.group(0)!;
      }
    }
    if (expiryDate.isEmpty && gtin.isNotEmpty) {
      final dateMatch = RegExp(r'\b([0-9]{4}-[0-9]{2}-[0-9]{2})\b').firstMatch(normalized);
      if (dateMatch != null) {
        expiryDate = dateMatch.group(1)!;
      }
    }

    // Clean GTIN by stripping any lingering non-numeric characters
    final cleanGtin = gtin.replaceAll(RegExp(r'[^\d]'), '').trim();

    if (cleanGtin.isEmpty) {
      throw const FormatException('Unable to decode GS1 Data Matrix.');
    }

    return {
      'gtin': cleanGtin,
      'expiryDate': expiryDate.isEmpty ? 'Unavailable' : expiryDate,
      'serialNumber': serialNumber.isEmpty ? 'N/A' : serialNumber,
      'batchNumber': batchNumber.isEmpty ? 'N/A' : batchNumber,
    };
  }

  /// Parses a raw GS1 element string into AI -> value. Returns null when the
  /// data is not a GS1 element string starting with a GTIN (AI 01 or 02).
  /// Parsing stops at the first unknown AI; values decoded before it are kept.
  static Map<String, String>? parseElementString(String input) {
    var data = input;
    for (final id in _symbologyIdentifiers) {
      if (data.startsWith(id)) {
        data = data.substring(id.length);
        break;
      }
    }
    // A leading FNC1 may be transmitted as a group separator.
    while (data.startsWith(groupSeparator)) {
      data = data.substring(1);
    }

    if (!RegExp(r'^0[12]\d{14}').hasMatch(data)) {
      return null;
    }

    final values = <String, String>{};
    var i = 0;
    while (i < data.length) {
      if (data[i] == groupSeparator) {
        i++;
        continue;
      }

      final ai = _matchAi(data, i);
      if (ai == null) {
        break;
      }
      i += ai.length;

      final fixedLength = _fixedLengthAis[ai];
      if (fixedLength != null) {
        if (i + fixedLength > data.length) {
          break;
        }
        final value = data.substring(i, i + fixedLength);
        if (!RegExp(r'^\d+$').hasMatch(value)) {
          break;
        }
        values[ai] = value;
        i += fixedLength;
        continue;
      }

      final maxLength = _variableLengthAis[ai]!;
      var end = data.indexOf(groupSeparator, i);
      if (end < 0) {
        end = data.length;
      }
      if (end - i > maxLength) {
        end = i + maxLength;
      }
      final value = data.substring(i, end).trim();
      if (value.isNotEmpty) {
        values[ai] = value;
      }
      i = end;
    }

    if (!values.containsKey('01') && values.containsKey('02')) {
      values['01'] = values['02']!;
    }
    return values.containsKey('01') ? values : null;
  }

  static String? _matchAi(String data, int index) {
    if (index + 3 <= data.length) {
      final three = data.substring(index, index + 3);
      if (_variableLengthAis.containsKey(three)) {
        return three;
      }
    }
    if (index + 2 <= data.length) {
      final two = data.substring(index, index + 2);
      if (_fixedLengthAis.containsKey(two) || _variableLengthAis.containsKey(two)) {
        return two;
      }
    }
    return null;
  }

  /// Formats GS1 YYMMDD into YYYY-MM-DD. Day 00 means the last day of the
  /// month.
  static String _formatYymmdd(String yymmdd) {
    if (yymmdd.length != 6) return yymmdd;
    try {
      final yy = int.parse(yymmdd.substring(0, 2));
      final mm = int.parse(yymmdd.substring(2, 4));
      var dd = int.parse(yymmdd.substring(4, 6));

      final year = yy >= 50 ? 1900 + yy : 2000 + yy;

      if (dd == 0) {
        final lastDay = DateTime(year, mm + 1, 0).day;
        dd = lastDay;
      }

      final mmStr = mm.toString().padLeft(2, '0');
      final ddStr = dd.toString().padLeft(2, '0');
      return '$year-$mmStr-$ddStr';
    } catch (_) {
      return yymmdd;
    }
  }
}
