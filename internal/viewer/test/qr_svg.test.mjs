import test from 'node:test';
import assert from 'node:assert/strict';
import { buildQRMatrix, formatInfoBitsL, versionInfoBits, renderQRSVG } from '../web/qr-svg.mjs';

test('QR format info BCH(15,5) matches ISO/IEC 18004 Table C.1 for ECC-L masks 0..7', () => {
  const expected = [0x77c4, 0x72f3, 0x7daa, 0x789d, 0x662f, 0x6318, 0x6c41, 0x6976];
  for (let m = 0; m < 8; m++) {
    assert.equal(formatInfoBitsL(m), expected[m], `mask ${m}`);
  }
});

test('QR version info Golay(18,6) matches ISO/IEC 18004 Table D.1 for V7..V10', () => {
  assert.equal(versionInfoBits(7), 0x07c94);
  assert.equal(versionInfoBits(8), 0x085bc);
  assert.equal(versionInfoBits(9), 0x09a99);
  assert.equal(versionInfoBits(10), 0x0a4d3);
});

test('QR matrix encodes real 155-byte OpenCloudXR LAN pairing URL with valid finder & timing patterns', () => {
  const url = 'http://192.168.1.248:8080/?hash=511c2cbea7bbca19047227b0663645bf8dc0544db28cc8177cb93a15c1aacf1c&wt=https%3A%2F%2F192.168.1.248%3A4433%2Fq72b';
  const qr = buildQRMatrix(url);
  assert.equal(qr.version, 7);
  assert.equal(qr.size, 45);
  const at = (r, c) => qr.modules[r * qr.size + c];
  // Top-left finder center 3x3 solid dark + 7x7 outer border
  for (let dr = 2; dr <= 4; dr++) for (let dc = 2; dc <= 4; dc++) assert.equal(at(dr, dc), 1);
  // White separator around top-left finder
  for (let i = 0; i < 8; i++) { assert.equal(at(7, i), 0); assert.equal(at(i, 7), 0); }
  // Mandatory dark module at (4*V + 9, 8)
  assert.equal(at(qr.size - 8, 8), 1);
  // Timing strip alternates dark/light
  for (let i = 8; i < qr.size - 8; i++) {
    assert.equal(at(6, i), (i & 1) === 0 ? 1 : 0);
    assert.equal(at(i, 6), (i & 1) === 0 ? 1 : 0);
  }
  const svg = renderQRSVG(url);
  assert.ok(svg.startsWith('<svg ') && svg.includes('viewBox="0 0 53 53"') && svg.endsWith('</svg>'));
});

test('QR supports V10 payloads up to 271 bytes with 16-bit byte length indicator', () => {
  const longURL = 'https://example.simnova.com/?p=' + 'a'.repeat(235);
  const qr = buildQRMatrix(longURL);
  assert.equal(qr.version, 10);
  assert.equal(qr.size, 57);
  assert.throws(() => buildQRMatrix('x'.repeat(280)), /payload too long/);
});
