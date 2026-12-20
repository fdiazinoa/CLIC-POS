import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const check = (condition, field) => {
  if (!condition) throw Error('APK stable-v3 inválido: ' + field);
};

function buildTools() {
  const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT || path.join(homedir(), 'Library/Android/sdk');
  const dir = path.join(sdk, 'build-tools');
  const latest = readdirSync(dir).filter(v => /^\d+\.\d+\.\d+$/.test(v))
    .sort((a, b) => a.localeCompare(b, 'en', {numeric:true})).at(-1);
  check(latest, 'Android build-tools');
  return path.join(dir, latest);
}

function verifyArchive(apk, evidence) {
  check(sha256(readFileSync(apk)) === evidence.apkSha256.toLowerCase(), 'apkSha256');
  const tools = buildTools();
  const signature = execFileSync(path.join(tools, 'apksigner'), ['verify', '--print-certs', apk], {encoding:'utf8'});
  const signers = [...signature.matchAll(/^Signer #\d+ certificate SHA-256 digest: ([a-f0-9]{64})$/gmi)];
  check(signers.length === 1 && signers[0][1].toLowerCase() === evidence.certificateSha256.toLowerCase(), 'certificateSha256');
  const badging = execFileSync(path.join(tools, 'aapt'), ['dump', 'badging', apk], {encoding:'utf8'});
  const pkg = badging.match(/^package: name='([^']+)' versionCode='(\d+)' versionName='([^']+)'/m);
  check(pkg && pkg[1] === evidence.packageName && pkg[2] === String(evidence.versionCode)
    && pkg[3] === evidence.versionName && !/^application-debuggable/m.test(badging), 'paquete o versión');

  const read = entry => execFileSync('unzip', ['-p', apk, entry], {maxBuffer:64 * 1024 * 1024});
  const entries = execFileSync('unzip', ['-Z1', apk], {encoding:'utf8'}).trimEnd().split('\n');
  const marker = 'assets/clic-pos-stable.json';
  check(entries.includes(marker) && new Set(entries).size === entries.length, 'manifiesto ausente o entradas duplicadas');
  const manifest = JSON.parse(read(marker));
  const fields = ['buildMode', 'sourceCommit', 'versionCode', 'versionName', 'packageName',
    'stableV3', 'signedV3StableOptIn', 'idlePrefetch', 'downloadOrigin'];
  for (const key of fields) check(manifest[key] === evidence[key], 'manifiesto ' + key);
  check(Object.keys(manifest).every(key => fields.includes(key) || key === 'hashes'), 'campos del manifiesto');
  const prefix = 'assets/public/';
  const files = entries.filter(name => name.startsWith(prefix) && !name.endsWith('/'));
  const hashes = manifest.hashes;
  check(hashes && typeof hashes === 'object' && !Array.isArray(hashes)
    && Object.keys(hashes).length === files.length && files.includes(prefix + 'index.html')
    && files.some(name => name.endsWith('.js') && name.startsWith(prefix + 'assets/')), 'inventario de assets');
  let originPresent = false;
  let markerPresent = false;
  for (const entry of files) {
    const name = entry.slice(prefix.length);
    check(!/[?*[\\]/.test(name) && name.split('/').every(seg => seg && seg !== '.' && seg !== '..'), 'ruta de asset');
    const bytes = read(entry);
    if (name.startsWith('assets/') && name.endsWith('.js')) {
      originPresent ||= bytes.includes(JSON.stringify(evidence.downloadOrigin));
      markerPresent ||= bytes.includes(JSON.stringify('clic-pos:stable-v3:idle-prefetch:v1'));
    }
    check(sha256(bytes) === hashes[name], 'hash de ' + name);
    if (['cordova.js','cordova_plugins.js'].includes(name)) check(!bytes.length, name);
  }
  check(markerPresent, 'marca JS stable-v3 ausente');
  check(originPresent, 'downloadOrigin ausente en assets');
}

export function verifyStableV3(evidence) {
  const {apkPath, lastDistributedVersionCode: last, downloadOrigin} = evidence;
  check(Number.isSafeInteger(last) && last >= 1844 && last < evidence.versionCode, 'lastDistributedVersionCode');
  check(evidence.packageName === 'com.clicpos.app', 'packageName');
  for (const key of ['stableV3','signedV3StableOptIn','idlePrefetch']) check(evidence[key] === true, key);
  check(typeof downloadOrigin === 'string' && downloadOrigin.startsWith('https://')
    && new URL(downloadOrigin).origin === downloadOrigin, 'downloadOrigin');
  check(typeof apkPath === 'string' && path.isAbsolute(apkPath), 'apkPath');
  // Inspect a private snapshot throughout, without unpacking archive paths on disk.
  const temp = mkdtempSync(path.join(tmpdir(), 'clic-stable-'));
  try {
    const apk = path.join(temp, 'verified.apk');
    copyFileSync(apkPath, apk);
    verifyArchive(apk, evidence);
  } finally {
    rmSync(temp, {recursive:true, force:true});
  }
}
