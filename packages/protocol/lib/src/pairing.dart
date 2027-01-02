import 'dart:convert';

import 'package:cryptography/cryptography.dart'
    show KeyPairType, SimplePublicKey;

import 'errors.dart';

/// QR pairing data. The TLS fingerprint binds WSS/HTTPS to the scanned host.
class PairingPayload {
  const PairingPayload({
    required this.host,
    required this.port,
    required this.token,
    required this.publicKeyBase64,
    required this.tlsCertSha256Fingerprint,
    this.name = '',
  });

  static const String scheme = 'whale';
  static const String hostAndPath = 'pair';

  final String host;
  final int port;

  /// One-time pairing token, valid for five minutes.
  final String token;

  /// Host X25519 public key (base64).
  final String publicKeyBase64;

  /// SHA-256 fingerprint of the host TLS certificate (lowercase hex).
  final String tlsCertSha256Fingerprint;

  /// Host display name.
  final String name;

  Uri toUri() => Uri(
        scheme: scheme,
        host: hostAndPath,
        queryParameters: {
          'h': host,
          'p': '$port',
          't': token,
          'k': publicKeyBase64,
          'f': tlsCertSha256Fingerprint,
          if (name.isNotEmpty) 'n': name,
        },
      );

  String encode() => toUri().toString();

  static PairingPayload parse(String raw) {
    final uri = Uri.tryParse(raw.trim());
    if (uri == null ||
        uri.scheme != scheme ||
        uri.host != hostAndPath ||
        uri.path.isNotEmpty) {
      throw const ProtocolException('不是鲸聊配对二维码', field: 'qr');
    }

    final host = uri.queryParameters['h'];
    final port = int.tryParse(uri.queryParameters['p'] ?? '');
    final token = uri.queryParameters['t'];
    final key = uri.queryParameters['k'];
    final fingerprints = uri.queryParametersAll['f'] ?? const <String>[];
    final fingerprint = fingerprints.length == 1
        ? fingerprints.single.toLowerCase()
        : null;

    if (host == null ||
        host.isEmpty ||
        port == null ||
        port <= 0 ||
        port > 65535) {
      throw const ProtocolException('配对二维码缺少主机信息', field: 'qr');
    }
    if (token == null || token.isEmpty || key == null || key.isEmpty) {
      throw const ProtocolException('配对二维码缺少 token 或公钥', field: 'qr');
    }
    if (fingerprint == null ||
        !RegExp(r'^[a-f0-9]{64}$').hasMatch(fingerprint)) {
      throw const ProtocolException(
        '配对二维码缺少或包含无效的 TLS 证书指纹，请重新扫码',
        field: 'qr',
      );
    }

    return PairingPayload(
      host: host,
      port: port,
      token: token,
      publicKeyBase64: key,
      tlsCertSha256Fingerprint: fingerprint,
      name: uri.queryParameters['n'] ?? '',
    );
  }

  /// Decode the base64 host key into an X25519 public key.
  SimplePublicKey toPublicKey() {
    final bytes = base64DecodeSafe(publicKeyBase64);
    if (bytes.length != 32) {
      throw const ProtocolException('公钥长度不对', field: 'k');
    }
    return SimplePublicKey(bytes, type: KeyPairType.x25519);
  }
}

/// Decode base64 while accepting URL-safe variants and missing padding.
List<int> base64DecodeSafe(String value) {
  var normalized = value.replaceAll('-', '+').replaceAll('_', '/');
  while (normalized.length % 4 != 0) {
    normalized += '=';
  }
  try {
    return base64.decode(normalized);
  } on FormatException {
    throw const ProtocolException('公钥不是合法 base64', field: 'k');
  }
}
