import 'package:test/test.dart';
import 'package:whale_protocol/whale_protocol.dart';

void main() {
  final fingerprint = List<String>.filled(32, 'ab').join();

  final payload = PairingPayload(
    host: '192.168.1.20',
    port: 47800,
    token: 'pair-token',
    publicKeyBase64: 'host-public-key',
    tlsCertSha256Fingerprint: fingerprint,
    name: 'WhaleChat',
  );

  group('TLS-bound QR pairing payload', () {
    test('round-trips the certificate fingerprint', () {
      final parsed = PairingPayload.parse(payload.encode());
      expect(parsed.host, payload.host);
      expect(parsed.port, payload.port);
      expect(parsed.token, payload.token);
      expect(parsed.publicKeyBase64, payload.publicKeyBase64);
      expect(parsed.tlsCertSha256Fingerprint, fingerprint);
      expect(parsed.name, payload.name);
    });

    test('rejects legacy QR codes without a TLS certificate fingerprint', () {
      expect(
        () => PairingPayload.parse(
          'whale://pair?h=192.168.1.20&p=47800&t=pair-token&k=host-public-key',
        ),
        throwsA(isA<ProtocolException>()),
      );
    });

    test('rejects malformed and duplicate certificate fingerprints', () {
      final base =
          'whale://pair?h=192.168.1.20&p=47800&t=pair-token&k=host-public-key';
      expect(
        () => PairingPayload.parse('$base&f=invalid'),
        throwsA(isA<ProtocolException>()),
      );
      expect(
        () => PairingPayload.parse('$base&f=$fingerprint&f=$fingerprint'),
        throwsA(isA<ProtocolException>()),
      );
    });

    test('rejects non-pair whale URIs', () {
      expect(
        () => PairingPayload.parse('whale://other?h=host&p=47800&t=t&k=k&f=$fingerprint'),
        throwsA(isA<ProtocolException>()),
      );
    });
  });
}
