import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { validatePromotionEvidence } from '../scripts/qa/apk-release-gate.mjs';

const digest = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const baseline = JSON.parse(readFileSync(new URL('../qa/baselines/apk-1.1.363.json', import.meta.url), 'utf8'));
const manifest = {
  buildMode: 'stable-v3', stableV3: true, signedV3StableOptIn: true, idlePrefetch: true,
  sourceCommit: 'a'.repeat(40), versionCode: 1845, versionName: '1.1.845',
  packageName: 'com.clicpos.app', downloadOrigin: 'https://example.invalid',
};
function evidence() {
  const data = JSON.parse(readFileSync(new URL('../qa/release-evidence.template.json', import.meta.url), 'utf8'));
  for (const group of [data.topologies, data.contracts]) for (const key in group) group[key] = true;
  Object.assign(data.devices[0], { versionCode: 1845, versionName: '1.1.845', processStable: true });
  return { ...data, ...manifest, lastDistributedVersionCode: 1844,
    certificateSha256: baseline.certificateSha256, apkSha256: digest('example') };
}

test('stable-v3 requires explicit mode, version progression, isolated provenance and all prior contracts', () => {
  for (const change of [
    { buildMode: undefined }, { buildMode: 'normal-v2' }, { operationalV3Candidate: true },
    { signedV3Canary: true }, { nonpromotable: true }, { lastDistributedVersionCode: 1843 },
    { lastDistributedVersionCode: 1845 }, { lastDistributedVersionCode: undefined },
    { downloadOrigin: 'http://example.invalid' }, { downloadOrigin: 'https://example.invalid/path' },
    { stableV3: false }, { signedV3StableOptIn: false }, { idlePrefetch: false }, { contracts: {} },
    { packageName: 'com.clicpos.phase1qa' },
  ]) {
    assert.throws(() => validatePromotionEvidence(baseline, { ...evidence(), ...change }),
      /no promovible|lastDistributedVersionCode|downloadOrigin|stableV3|signedV3StableOptIn|idlePrefetch|Contrato|packageName/);
  }
  assert.throws(() => validatePromotionEvidence(baseline, evidence()), /apkPath/);
});

test('stable-v3 checks archive bytes, tool results and exact signed asset set', () => {
  // Synthetic ZIP. Only Android SDK output is simulated, never a signed release.
  const dir = mkdtempSync(join(tmpdir(), 'stable-test-'));
  const original = process.env.ANDROID_HOME;
  try {
    process.env.ANDROID_HOME = dir;
    const tools = join(dir, 'build-tools/35.0.0');
    mkdirSync(tools, { recursive: true });
    const output = (tool: string, line: string) => writeFileSync(join(tools, tool),
      '#!/bin/sh\necho "' + line + '"\n', { mode: 0o700 });
    output('apksigner', 'Signer #1 certificate SHA-256 digest: ' + baseline.certificateSha256);
    output('aapt', "package: name='com.clicpos.app' versionCode='1845' versionName='1.1.845'");
    const apkPath = join(dir, 'fixture.zip');
    mkdirSync(join(dir, 'assets/public/assets'), { recursive: true });
    writeFileSync(join(dir, 'assets/public/index.html'), 'html');
    const origin = JSON.stringify(manifest.downloadOrigin);
    const marker = JSON.stringify('clic-pos:stable-v3:idle-prefetch:v1');
    const bundle = origin + ';' + marker;
    // A JS file outside dist/assets must never satisfy either check.
    writeFileSync(join(dir, 'assets/public/other.js'), bundle);
    function archive(extra: object, script = bundle) {
      writeFileSync(join(dir, 'assets/public/assets/app.js'), script);
      const hashes = { 'index.html': digest('html'), 'assets/app.js': digest(script), 'other.js': digest(bundle) };
      writeFileSync(join(dir, 'assets/clic-pos-stable.json'), JSON.stringify({ ...manifest, hashes, ...extra }));
      rmSync(apkPath, { force: true });
      execFileSync('zip', ['-qr', apkPath, 'assets'], { cwd: dir });
      return { ...evidence(), apkPath, apkSha256: digest(readFileSync(apkPath)) };
    }
    const valid = archive({});
    assert.equal(validatePromotionEvidence(baseline, valid), true);
    assert.throws(() => validatePromotionEvidence(baseline, { ...valid, apkSha256: digest('other') }), /apkSha256/);
    for (const change of [{ buildMode: 'normal-v2' }, { operationalV3Candidate: true },
      { sourceCommit: 'b'.repeat(40) }, { idlePrefetch: false }, { hashes: {} },
      { hashes: { 'index.html': digest('html'), 'other.js': digest(bundle), 'assets/app.js': digest('tampered') } }]) {
      assert.throws(() => validatePromotionEvidence(baseline, archive(change)), /manifiesto|inventario|hash de/);
    }
    assert.throws(() => validatePromotionEvidence(baseline, archive({}, origin)), /marca JS/);
    assert.throws(() => validatePromotionEvidence(baseline, archive({}, marker)), /downloadOrigin/);
    const current = archive({});
    output('aapt', "package: name='com.clicpos.phase1qa' versionCode='1845' versionName='1.1.845'");
    assert.throws(() => validatePromotionEvidence(baseline, current), /paquete/);
    output('apksigner', 'Signer #1 certificate SHA-256 digest: ' + digest('other'));
    assert.throws(() => validatePromotionEvidence(baseline, current), /certificateSha256/);
  } finally {
    if (original === undefined) delete process.env.ANDROID_HOME;
    else process.env.ANDROID_HOME = original;
    rmSync(dir, { recursive: true, force: true });
  }
});
