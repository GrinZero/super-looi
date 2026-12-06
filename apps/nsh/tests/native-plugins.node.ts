import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ANDROID_RELEASE_SIGNER_SHA256,
  parseAndroidSignerSha256Digests,
  verifyAndroidReleaseSignerReport,
} from "../scripts/native-plugins.mjs";

const OTHER_SHA256 =
  "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff";

test("verifies build-tools 37.0.0 V3.0 Signer release report", () => {
  const report = [
    "V3.0 Signer: certificate DN: CN=Super LOOI Android Release, O=Super LOOI",
    `V3.0 Signer: certificate SHA-256 digest: ${ANDROID_RELEASE_SIGNER_SHA256}`,
    "V3.0 Signer: certificate SHA-1 digest: ea2feaeb023200522a77e210cb1f5ce570f4b4a8",
    "V3.0 Signer: certificate MD5 digest: 82675e78baba4f618d3bcc58bd6365a9",
  ].join("\n");

  assert.deepEqual(parseAndroidSignerSha256Digests(report), [
    ANDROID_RELEASE_SIGNER_SHA256,
  ]);
  assert.equal(verifyAndroidReleaseSignerReport(report), ANDROID_RELEASE_SIGNER_SHA256);
});

test("verifies additional build-tools 37+ scheme formats, uppercase hex, and CRLF", () => {
  const reports = [
    [
      "V3.0 Signer: (minSdkVersion=28, maxSdkVersion=2147483647) certificate DN: CN=Super LOOI Android Release, O=Super LOOI",
      `V3.0 Signer: (minSdkVersion=28, maxSdkVersion=2147483647) certificate SHA-256 digest: ${ANDROID_RELEASE_SIGNER_SHA256}`,
    ].join("\n"),
    [
      "V3.1 Signer: (minSdkVersion=33 (dev release=true), maxSdkVersion=2147483647) certificate DN: CN=Super LOOI Android Release, O=Super LOOI",
      `V3.1 Signer: (minSdkVersion=33 (dev release=true), maxSdkVersion=2147483647) certificate SHA-256 digest: ${ANDROID_RELEASE_SIGNER_SHA256}`,
    ].join("\n"),
    [
      "V2 Signer: certificate DN: CN=Super LOOI Android Release, O=Super LOOI",
      `V2 Signer: certificate SHA-256 digest: ${ANDROID_RELEASE_SIGNER_SHA256}`,
    ].join("\n"),
    [
      "V1 Signer: certificate DN: CN=Super LOOI Android Release, O=Super LOOI",
      `V1 Signer: certificate SHA-256 digest: ${ANDROID_RELEASE_SIGNER_SHA256}`,
    ].join("\n"),
    [
      "V3.0 Signer: certificate DN: CN=Super LOOI Android Release, O=Super LOOI",
      `V3.0 Signer: certificate SHA-256 digest: ${ANDROID_RELEASE_SIGNER_SHA256.toUpperCase()}`,
    ].join("\r\n"),
  ];

  for (const report of reports) {
    assert.equal(verifyAndroidReleaseSignerReport(report), ANDROID_RELEASE_SIGNER_SHA256);
  }
});

test("verifies legacy build-tools <= 36 Signer formats", () => {
  const legacyNumbered = [
    "Signer #1 certificate DN: CN=Super LOOI Android Release, O=Super LOOI",
    `Signer #1 certificate SHA-256 digest: ${ANDROID_RELEASE_SIGNER_SHA256}`,
    "Signer #1 certificate SHA-1 digest: ea2feaeb023200522a77e210cb1f5ce570f4b4a8",
  ].join("\n");
  const legacyRotated = [
    "Signer (minSdkVersion=33, maxSdkVersion=2147483647) certificate DN: CN=Super LOOI Android Release, O=Super LOOI",
    `Signer (minSdkVersion=33, maxSdkVersion=2147483647) certificate SHA-256 digest: ${ANDROID_RELEASE_SIGNER_SHA256}`,
  ].join("\n");

  assert.equal(verifyAndroidReleaseSignerReport(legacyNumbered), ANDROID_RELEASE_SIGNER_SHA256);
  assert.equal(verifyAndroidReleaseSignerReport(legacyRotated), ANDROID_RELEASE_SIGNER_SHA256);
});

test("rejects mismatched SHA-256 digest while preserving report context", () => {
  const wrongV3 = [
    "V3.0 Signer: certificate DN: CN=Android Debug, O=Android, C=US",
    `V3.0 Signer: certificate SHA-256 digest: ${OTHER_SHA256}`,
  ].join("\n");
  const wrongLegacy = [
    "Signer #1 certificate DN: CN=Android Debug, O=Android, C=US",
    `Signer #1 certificate SHA-256 digest: ${OTHER_SHA256}`,
  ].join("\n");

  assert.throws(
    () => verifyAndroidReleaseSignerReport(wrongV3),
    new RegExp(`Android release signer mismatch:.*${OTHER_SHA256}`, "s"),
  );
  assert.throws(
    () => verifyAndroidReleaseSignerReport(wrongLegacy),
    new RegExp(`Android release signer mismatch:.*Signer #1.*${OTHER_SHA256}`, "s"),
  );
});

test("rejects multi-signer reports even when one digest matches", () => {
  const multiSignerReports = [
    [
      `Signer #1 certificate SHA-256 digest: ${ANDROID_RELEASE_SIGNER_SHA256}`,
      `Signer #2 certificate SHA-256 digest: ${OTHER_SHA256}`,
    ].join("\n"),
    [
      `V2 Signer #1: certificate SHA-256 digest: ${ANDROID_RELEASE_SIGNER_SHA256}`,
      `V2 Signer #2: certificate SHA-256 digest: ${OTHER_SHA256}`,
    ].join("\n"),
    [
      `V3.1 Signer: (minSdkVersion=33, maxSdkVersion=2147483647) certificate SHA-256 digest: ${ANDROID_RELEASE_SIGNER_SHA256}`,
      `V3.0 Signer: (minSdkVersion=28, maxSdkVersion=32) certificate SHA-256 digest: ${OTHER_SHA256}`,
    ].join("\n"),
  ];

  for (const report of multiSignerReports) {
    assert.throws(
      () => verifyAndroidReleaseSignerReport(report),
      /Android release signer mismatch:/,
    );
  }
});

test("ignores Source Stamp Signer lines when counting primary APK signers", () => {
  const stampOnly = [
    "Source Stamp Signer: certificate DN: CN=Stamp",
    `Source Stamp Signer: certificate SHA-256 digest: ${ANDROID_RELEASE_SIGNER_SHA256}`,
    `Source Stamp Signer certificate SHA-256 digest: ${ANDROID_RELEASE_SIGNER_SHA256}`,
  ].join("\n");

  assert.deepEqual(parseAndroidSignerSha256Digests(stampOnly), []);
  assert.throws(
    () => verifyAndroidReleaseSignerReport(stampOnly),
    /Android release signer mismatch:/,
  );

  const releasePlusStamp = [
    `V3.0 Signer: certificate SHA-256 digest: ${ANDROID_RELEASE_SIGNER_SHA256}`,
    `Source Stamp Signer: certificate SHA-256 digest: ${OTHER_SHA256}`,
  ].join("\n");

  assert.deepEqual(parseAndroidSignerSha256Digests(releasePlusStamp), [
    ANDROID_RELEASE_SIGNER_SHA256,
  ]);
  assert.equal(
    verifyAndroidReleaseSignerReport(releasePlusStamp),
    ANDROID_RELEASE_SIGNER_SHA256,
  );
});

test("rejects empty or malformed apksigner output", () => {
  for (const report of [
    "",
    "   \n  ",
    "V3.0 Signer: certificate SHA-256 digest: not-hex",
    "V3.0 Signer: certificate SHA-256 digest: abcd",
    "V3.0 Signer: certificate SHA-1 digest: ea2feaeb023200522a77e210cb1f5ce570f4b4a8",
  ]) {
    assert.throws(
      () => verifyAndroidReleaseSignerReport(report),
      /Android release signer mismatch:/,
    );
  }
});
