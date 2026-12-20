#!/usr/bin/env bash

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
COMMON_GIT_DIR="$(git -C "${REPO_ROOT}" rev-parse --path-format=absolute --git-common-dir)"
SOURCE_REPO_ROOT="$(dirname "${COMMON_GIT_DIR}")"
WORKSPACE_ROOT="$(dirname "${SOURCE_REPO_ROOT}")"
CANONICAL_BUILD_WORKTREE="${WORKSPACE_ROOT}/_worktrees/CLIC-POS/CLIC-POS-mobile-sqlite"
SOURCE_REF="${1:-origin/develop}"
# CLIC-POS Master/Cliente communicates over the store LAN on port 3001. Keep
# direct Gradle release builds strict, but make the canonical release protocol
# explicitly opt in to the cleartext LAN transport required by the product.
LAN_HTTP_ENABLED="${CLIC_POS_RELEASE_LAN_HTTP_ENABLED:-true}"
V3_CANARY_ENABLED="${VITE_LARGE_MASTER_SYNC_V3_CANARY-false}"
SIGNED_V3_CANARY_OPT_IN="${CLIC_POS_SIGNED_V3_CANARY-false}"
V3_CANDIDATE_ENABLED="${VITE_LARGE_MASTER_SYNC_V3_CANDIDATE-false}"
SIGNED_V3_CANDIDATE_OPT_IN="${CLIC_POS_SIGNED_V3_CANDIDATE-false}"
V3_STABLE_ENABLED="${VITE_LARGE_MASTER_SYNC_V3_STABLE-false}"
SIGNED_V3_STABLE_OPT_IN="${CLIC_POS_SIGNED_V3_STABLE-false}"
PLAIN_VERSION_NAME="${CLIC_POS_RELEASE_PLAIN_VERSION_NAME-false}"

fail() {
  echo "ERROR: $*" >&2
  exit 1
}

for stable_flag in "${V3_STABLE_ENABLED}" "${SIGNED_V3_STABLE_OPT_IN}"; do
  [[ "${stable_flag}" == "true" || "${stable_flag}" == "false" ]] || fail "Bandera estable inválida."
done
[[ "${V3_STABLE_ENABLED}" == "${SIGNED_V3_STABLE_OPT_IN}" ]] || fail "V3 estable requiere ambas banderas coincidentes."
export VITE_LARGE_MASTER_SYNC_V3_STABLE="${V3_STABLE_ENABLED}"
export CLIC_POS_SIGNED_V3_STABLE="${SIGNED_V3_STABLE_OPT_IN}"
if [[ "${V3_STABLE_ENABLED}" == "true" ]]; then
  [[ "${V3_CANARY_ENABLED}" == "false" && "${V3_CANDIDATE_ENABLED}" == "false" ]] || fail "V3 estable excluye candidato y canario."
  [[ "${VITE_POS_FISCAL_IDLE_PREFETCH-}" == "true" ]] || fail "V3 estable requiere VITE_POS_FISCAL_IDLE_PREFETCH=true explícito."
  for diagnostic in CLIC_POS_DIAGNOSTICS CLIC_POS_WEBVIEW_PROFILE CLIC_POS_TABLE_LATENCY_QA \
    CLIC_POS_BROAD_DIAGNOSTICS CLIC_POS_SCANNER_FOCUS_DIAGNOSTICS CLIC_POS_DEBUG_SYNC CLIC_POS_QA_DCPTEST \
    VITE_POS_FISCAL_LOCAL_SIGNING_QA VITE_POS_FISCAL_LOCAL_PRINT_QA VITE_POS_SETTINGS_RETURN_TRACE VITE_TABLE_LATENCY_QA; do
    [[ "${!diagnostic-false}" == "false" ]] || fail "V3 estable excluye ${diagnostic}."
    export "${diagnostic}=false"
  done
fi

for canary_flag in "${V3_CANARY_ENABLED}" "${SIGNED_V3_CANARY_OPT_IN}"; do
  [[ "${canary_flag}" == "true" || "${canary_flag}" == "false" ]] \
    || fail "Las banderas del canario firmado deben ser true o false."
done
for candidate_flag in "${V3_CANDIDATE_ENABLED}" "${SIGNED_V3_CANDIDATE_OPT_IN}"; do
  [[ "${candidate_flag}" == "true" || "${candidate_flag}" == "false" ]] \
    || fail "Las banderas del candidato firmado deben ser true o false."
done
if [[ "${V3_CANDIDATE_ENABLED}" != "${SIGNED_V3_CANDIDATE_OPT_IN}" ]]; then
  fail "El candidato V3 firmado requiere VITE_LARGE_MASTER_SYNC_V3_CANDIDATE y CLIC_POS_SIGNED_V3_CANDIDATE coincidentes."
fi
if [[ "${V3_CANARY_ENABLED}" == "true" && "${V3_CANDIDATE_ENABLED}" == "true" ]]; then
  fail "El candidato V3 operativo no puede combinarse con el canario de laboratorio."
fi
if [[ "${V3_CANARY_ENABLED}" != "${SIGNED_V3_CANARY_OPT_IN}" ]]; then
  fail "El canario V3 firmado requiere VITE_LARGE_MASTER_SYNC_V3_CANARY=true y CLIC_POS_SIGNED_V3_CANARY=true simultáneamente."
fi
if [[ "${V3_CANDIDATE_ENABLED}" == "true" ]] && {
  [[ "${CLIC_POS_DIAGNOSTICS-false}" != "false" ]] ||
  [[ "${CLIC_POS_WEBVIEW_PROFILE-false}" != "false" ]] ||
  [[ "${CLIC_POS_TABLE_LATENCY_QA-false}" != "false" ]];
}; then
  fail "El candidato V3 firmado no puede combinarse con otros modos diagnósticos."
fi
[[ "${PLAIN_VERSION_NAME}" == "true" || "${PLAIN_VERSION_NAME}" == "false" ]] \
  || fail "CLIC_POS_RELEASE_PLAIN_VERSION_NAME debe ser true o false."
if [[ "${PLAIN_VERSION_NAME}" == "true" && "${V3_CANDIDATE_ENABLED}" != "true" ]]; then
  fail "El nombre sin sufijos requiere el modo operativo V3 explícito; no cambia la política de promoción."
fi
export CLIC_POS_RELEASE_PLAIN_VERSION_NAME="${PLAIN_VERSION_NAME}"
# Explicit false overrides Vite dotenv files as well as caller environment.
if [[ "${VITE_LARGE_MASTER_SYNC_V3_STABLE-false}" == "true" ]]; then
  [[ "${VITE_POS_OPEN_DAY_ENABLED-true}" == "true" ]] || fail "V3 estable requiere recuperación de jornada."
  export VITE_POS_OPEN_DAY_ENABLED=true
fi
export VITE_LARGE_MASTER_SYNC_V3_CANARY="${V3_CANARY_ENABLED}"
export VITE_LARGE_MASTER_SYNC_V3_CANDIDATE="${V3_CANDIDATE_ENABLED}"
export CLIC_POS_SIGNED_V3_CANARY="${SIGNED_V3_CANARY_OPT_IN}"
export CLIC_POS_SIGNED_V3_CANDIDATE="${SIGNED_V3_CANDIDATE_OPT_IN}"
# Validate the explicit caller value before touching the signing worktree. Vite
# dotenv fallback is not acceptable provenance for an operational V3 candidate.
V3_DOWNLOAD_ORIGIN=""
if [[ "${V3_CANDIDATE_ENABLED}" == "true" || "${V3_STABLE_ENABLED}" == "true" ]]; then
  V3_DOWNLOAD_ORIGIN="$(node --input-type=module <<'NODE'
const value = process.env.VITE_LARGE_MASTER_SYNC_V3_BASE_URL;
try {
  if (!value?.trim()) throw new Error();
  const url = new URL(value.trim());
  if (process.env.VITE_LARGE_MASTER_SYNC_V3_STABLE === 'true' &&
    (!/^https:\/\/[^/?#@\\\s]+\/?$/i.test(value) || url.protocol !== 'https:')) throw new Error();
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback))
    || url.username || url.password || url.search || url.hash || url.pathname !== '/') throw new Error();
  process.stdout.write(url.origin);
} catch {
  console.error('ERROR: El candidato V3 requiere VITE_LARGE_MASTER_SYNC_V3_BASE_URL con un origen válido explícito.');
  process.exit(1);
}
NODE
  )" || exit 1
  export VITE_LARGE_MASTER_SYNC_V3_BASE_URL="${V3_DOWNLOAD_ORIGIN}"
fi
NONPROMOTABLE=false
if [[ "${V3_CANARY_ENABLED}" == "true" || "${V3_CANDIDATE_ENABLED}" == "true" ]]; then
  NONPROMOTABLE=true
fi
if [[ "${V3_CANARY_ENABLED}" == "true" ]] && {
  [[ "${CLIC_POS_DIAGNOSTICS:-false}" == "true" ]] ||
  [[ "${CLIC_POS_WEBVIEW_PROFILE:-false}" == "true" ]] ||
  [[ "${CLIC_POS_TABLE_LATENCY_QA:-false}" == "true" ]];
}; then
  fail "El canario V3 firmado no puede combinarse con otros modos diagnósticos."
fi

case "${LAN_HTTP_ENABLED}" in
  true|false) ;;
  *) fail "CLIC_POS_RELEASE_LAN_HTTP_ENABLED debe ser true o false" ;;
esac

info() {
  echo "[release-android] $*"
}

require_file() {
  local path="$1"
  [[ -f "${path}" ]] || fail "No existe el archivo requerido: ${path}"
}

extract_version_code_from_metadata() {
  local metadata_file="$1"
  node --input-type=module -e '
    import fs from "node:fs";

    const file = process.argv[1];
    const json = JSON.parse(fs.readFileSync(file, "utf8"));
    const values = Array.isArray(json?.elements)
      ? json.elements.map(item => Number(item?.versionCode)).filter(Number.isFinite)
      : [];
    console.log(values.length ? Math.max(...values) : 0);
  ' "${metadata_file}"
}

extract_version_name_from_metadata() {
  local metadata_file="$1"
  node --input-type=module -e '
    import fs from "node:fs";

    const file = process.argv[1];
    const json = JSON.parse(fs.readFileSync(file, "utf8"));
    const latest = (Array.isArray(json?.elements) ? json.elements : [])
      .filter(item => Number.isFinite(Number(item?.versionCode)) && typeof item?.versionName === "string")
      .sort((left, right) => Number(right.versionCode) - Number(left.versionCode))[0];
    console.log(latest ? `${Number(latest.versionCode)}|${latest.versionName}` : "0|");
  ' "${metadata_file}"
}

update_gradle_version() {
  local gradle_file="$1"
  local version_code="$2"
  local version_name="$3"

  node --input-type=module -e '
    import fs from "node:fs";

    const [file, code, name] = process.argv.slice(1);
    let source = fs.readFileSync(file, "utf8");
    source = source.replace(/versionCode\s+\d+/, `versionCode ${code}`);
    source = source.replace(/versionName\s+"[^"]+"/, `versionName "${name}"`);
    fs.writeFileSync(file, source);
  ' "${gradle_file}" "${version_code}" "${version_name}"
}

resolve_next_version_code() {
  local gradle_file="$1"
  local max_version
  local metadata_version

  max_version="$(awk '/versionCode[[:space:]]+[0-9]+/ { print $2; exit }' "${gradle_file}")"
  [[ -n "${max_version}" ]] || fail "No pude leer versionCode desde ${gradle_file}"

  while IFS= read -r metadata_file; do
    metadata_version="$(extract_version_code_from_metadata "${metadata_file}")"
    if [[ "${metadata_version}" =~ ^[0-9]+$ ]] && (( metadata_version > max_version )); then
      max_version="${metadata_version}"
    fi
  done < <(
    for worktree_dir in "${WORKSPACE_ROOT}/_worktrees/CLIC-POS"/*; do
      [[ -d "${worktree_dir}" ]] || continue
      find "${worktree_dir}/android/app/build/outputs/apk/release" \
        -maxdepth 1 -type f -name 'output-metadata*.json' -print 2>/dev/null
    done | sort -u
  )

  echo $((max_version + 1))
}

resolve_latest_version_name() {
  local max_version_code=0
  local latest_version_name=""
  local metadata_entry
  local metadata_version_code
  local metadata_version_name

  while IFS= read -r metadata_file; do
    metadata_entry="$(extract_version_name_from_metadata "${metadata_file}")"
    metadata_version_code="${metadata_entry%%|*}"
    metadata_version_name="${metadata_entry#*|}"
    if [[ "${metadata_version_code}" =~ ^[0-9]+$ ]] && (( metadata_version_code > max_version_code )); then
      max_version_code="${metadata_version_code}"
      latest_version_name="${metadata_version_name}"
    fi
  done < <(
    for worktree_dir in "${WORKSPACE_ROOT}/_worktrees/CLIC-POS"/*; do
      [[ -d "${worktree_dir}" ]] || continue
      find "${worktree_dir}/android/app/build/outputs/apk/release" \
        -maxdepth 1 -type f -name 'output-metadata*.json' -print 2>/dev/null
    done | sort -u
  )

  echo "${latest_version_name}"
}

resolve_sdk_dir() {
  local local_properties="$1"
  local sdk_dir

  sdk_dir="$(sed -n 's/^sdk\.dir=//p' "${local_properties}" | tail -n1)"
  [[ -n "${sdk_dir}" ]] || sdk_dir="${ANDROID_SDK_ROOT:-${ANDROID_HOME:-}}"
  [[ -n "${sdk_dir}" ]] || fail "No pude resolver sdk.dir desde ${local_properties} ni desde ANDROID_SDK_ROOT/ANDROID_HOME"
  [[ -d "${sdk_dir}" ]] || fail "Android SDK no existe en ${sdk_dir}"

  echo "${sdk_dir}"
}

resolve_apksigner() {
  local sdk_dir="$1"
  local build_tools_version
  local apksigner

  build_tools_version="$(ls -1 "${sdk_dir}/build-tools" | sort -V | tail -n1)"
  [[ -n "${build_tools_version}" ]] || fail "No encontré build-tools dentro de ${sdk_dir}"

  apksigner="${sdk_dir}/build-tools/${build_tools_version}/apksigner"
  [[ -x "${apksigner}" ]] || fail "No encontré apksigner ejecutable en ${apksigner}"

  echo "${apksigner}"
}

resolve_aapt() {
  local sdk_dir="$1"
  local build_tools_version
  local aapt

  build_tools_version="$(ls -1 "${sdk_dir}/build-tools" | sort -V | tail -n1)"
  [[ -n "${build_tools_version}" ]] || fail "No encontré build-tools dentro de ${sdk_dir}"

  aapt="${sdk_dir}/build-tools/${build_tools_version}/aapt"
  [[ -x "${aapt}" ]] || fail "No encontré aapt ejecutable en ${aapt}"

  echo "${aapt}"
}

verify_apk_network_policy() {
  local aapt="$1"
  local apk="$2"
  local lan_http_enabled="$3"
  local cleartext_attribute

  cleartext_attribute="$("${aapt}" dump xmltree "${apk}" AndroidManifest.xml \
    | grep 'android:usesCleartextTraffic' \
    | head -n1)"
  [[ -n "${cleartext_attribute}" ]] || fail "El APK no declara android:usesCleartextTraffic"

  if [[ "${lan_http_enabled}" == "true" ]]; then
    [[ "${cleartext_attribute}" == *'0xffffffff'* ]] \
      || fail "El APK bloquea HTTP LAN aunque el release solicitó Master/Cliente LAN habilitado"
  else
    [[ "${cleartext_attribute}" == *'(type 0x12)0x0'* ]] \
      || fail "El APK permite HTTP LAN aunque el release solicitó política estricta"
  fi
}

# Android packaging owns its output directory and may replace it without `clean`.
# Keep versioned deliverables outside app/build and restore missing history afterward.
sync_release_artifacts() {
  node --input-type=module - "$1" "$2" <<'NODE'
import fs from 'node:fs';
import path from 'node:path';
const [source, destination] = process.argv.slice(2);
if (fs.existsSync(source)) {
  fs.mkdirSync(destination, { recursive: true });
  for (const item of fs.readdirSync(source, { withFileTypes: true })) {
    if (!item.isFile() || !/\d+\.\d+\.\d+/.test(item.name)) continue;
    const target = path.join(destination, item.name);
    if (!fs.existsSync(target)) fs.copyFileSync(path.join(source, item.name), target);
  }
}
NODE
}

git -C "${REPO_ROOT}" fetch origin --quiet

SOURCE_COMMIT="$(git -C "${REPO_ROOT}" rev-parse --verify "${SOURCE_REF}")" || fail "No pude resolver el ref fuente: ${SOURCE_REF}"
SOURCE_COMMIT_SHORT="$(git -C "${REPO_ROOT}" rev-parse --short "${SOURCE_COMMIT}")"
SOURCE_BRANCH="$(git -C "${REPO_ROOT}" rev-parse --abbrev-ref "${SOURCE_REF}" 2>/dev/null || true)"
[[ -n "${SOURCE_BRANCH}" ]] || SOURCE_BRANCH="${SOURCE_REF}"

[[ -d "${CANONICAL_BUILD_WORKTREE}" ]] || fail "No existe la worktree canónica: ${CANONICAL_BUILD_WORKTREE}"

CANONICAL_STATUS="$(git -C "${CANONICAL_BUILD_WORKTREE}" status --porcelain)"
if [[ -n "${CANONICAL_STATUS}" ]]; then
  fail "La worktree canónica no está limpia. Corrige eso antes de compilar."
fi

RELEASE_OUTPUT_DIR="${CANONICAL_BUILD_WORKTREE}/android/app/build/outputs/apk/release"
RELEASE_HISTORY_DIR="${WORKSPACE_ROOT}/_releases/CLIC-POS"
sync_release_artifacts "${RELEASE_OUTPUT_DIR}" "${RELEASE_HISTORY_DIR}"

KEY_PROPERTIES="${CANONICAL_BUILD_WORKTREE}/android/key.properties"
KEYSTORE_FILE="${CANONICAL_BUILD_WORKTREE}/android/keys/clic-pos-release.keystore"
LOCAL_PROPERTIES="${CANONICAL_BUILD_WORKTREE}/android/local.properties"

require_file "${KEY_PROPERTIES}"
require_file "${KEYSTORE_FILE}"
require_file "${LOCAL_PROPERTIES}"

SDK_DIR="$(resolve_sdk_dir "${LOCAL_PROPERTIES}")"
APKSIGNER="$(resolve_apksigner "${SDK_DIR}")"
AAPT="$(resolve_aapt "${SDK_DIR}")"

CANONICAL_GRADLE_FILE="${CANONICAL_BUILD_WORKTREE}/android/app/build.gradle"
require_file "${CANONICAL_GRADLE_FILE}"

NEXT_VERSION_CODE="$(resolve_next_version_code "${CANONICAL_GRADLE_FILE}")"
LATEST_RELEASE_VERSION_NAME="$(resolve_latest_version_name)"
SOURCE_VERSION_CODE="$(git -C "${REPO_ROOT}" show "${SOURCE_COMMIT}:android/app/build.gradle" | awk '/versionCode[[:space:]]+[0-9]+/ { print $2; exit }')"
SOURCE_VERSION_NAME="$(git -C "${REPO_ROOT}" show "${SOURCE_COMMIT}:android/app/build.gradle" | sed -n 's/.*versionName[[:space:]]*"\([^"]*\)".*/\1/p' | head -n1)"

if [[ "${SOURCE_VERSION_CODE}" =~ ^[0-9]+$ ]] && (( SOURCE_VERSION_CODE > NEXT_VERSION_CODE )); then
  NEXT_VERSION_CODE="${SOURCE_VERSION_CODE}"
fi

if [[ "${SOURCE_VERSION_CODE}" == "${NEXT_VERSION_CODE}" && -n "${SOURCE_VERSION_NAME}" ]]; then
  VERSION_NAME="${SOURCE_VERSION_NAME}"
elif [[ "${LATEST_RELEASE_VERSION_NAME}" =~ ^([0-9]+)\.([0-9]+)\.([0-9]+)(-(diagnostic|profile|canary|v3-candidate))*$ ]]; then
  VERSION_NAME="${BASH_REMATCH[1]}.${BASH_REMATCH[2]}.$((BASH_REMATCH[3] + 1))"
elif [[ "${SOURCE_VERSION_NAME}" =~ ^([0-9]+)\.([0-9]+)\.([0-9]+)$ ]]; then
  VERSION_NAME="${BASH_REMATCH[1]}.${BASH_REMATCH[2]}.$((BASH_REMATCH[3] + 1))"
else
  VERSION_NAME="1.0.${NEXT_VERSION_CODE}"
fi

ARTIFACT_VERSION_NAME="${VERSION_NAME}"
if [[ "${CLIC_POS_DIAGNOSTICS:-false}" == "true" ]]; then
  ARTIFACT_VERSION_NAME="${VERSION_NAME}-diagnostic"
fi
if [[ "${CLIC_POS_WEBVIEW_PROFILE:-false}" == "true" ]]; then
  ARTIFACT_VERSION_NAME="${ARTIFACT_VERSION_NAME}-profile"
fi
if [[ "${V3_CANARY_ENABLED}" == "true" ]]; then
  ARTIFACT_VERSION_NAME="${VERSION_NAME}-canary"
fi
if [[ "${V3_CANDIDATE_ENABLED:-false}" == "true" && "${PLAIN_VERSION_NAME:-false}" != "true" ]]; then
  ARTIFACT_VERSION_NAME="${VERSION_NAME}-v3-candidate"
fi

info "Fuente del release: ${SOURCE_REF} (${SOURCE_COMMIT_SHORT})"
info "VersionCode siguiente: ${NEXT_VERSION_CODE}"
info "VersionName siguiente: ${VERSION_NAME}"
info "HTTP LAN Master/Cliente: ${LAN_HTTP_ENABLED}"
info "Canario V3 firmado, sin ventas: ${V3_CANARY_ENABLED}"
info "Candidato V3 operativo no promovible: ${V3_CANDIDATE_ENABLED}"
info "V3 estable: ${V3_STABLE_ENABLED}"
info "Worktree de firma: ${CANONICAL_BUILD_WORKTREE}"

# Build in the canonical checkout; signing material stays in its original location.
git -C "${CANONICAL_BUILD_WORKTREE}" checkout --detach "${SOURCE_COMMIT}"
BUILD_WORKTREE="${CANONICAL_BUILD_WORKTREE}"
info "Instalando dependencias del commit fuente"
(cd "${BUILD_WORKTREE}" && npm ci)
# Selective JS diagnostics deliberately do not patch Capacitor or SQLite sources.

RELEASE_GATE_REPORT="$(mktemp /private/tmp/clicpos-release-gate-XXXXXX)"
info "Ejecutando puerta antirregresión prebuild contra baseline 1.1.363"
(cd "${BUILD_WORKTREE}" && node scripts/qa/apk-release-gate.mjs \
  --stage prebuild \
  --source-commit "${SOURCE_COMMIT}" \
  --require-clean \
  --report "${RELEASE_GATE_REPORT}")

BUILD_GRADLE_FILE="${BUILD_WORKTREE}/android/app/build.gradle"
update_gradle_version "${BUILD_GRADLE_FILE}" "${NEXT_VERSION_CODE}" "${VERSION_NAME}"

info "Ejecutando npm run build"
(cd "${BUILD_WORKTREE}" && npm run build)

info "Ejecutando npx cap sync android"
(cd "${BUILD_WORKTREE}" && npx cap sync android)

STABLE_MARKER="${BUILD_WORKTREE}/android/app/src/main/assets/clic-pos-stable.json"
[[ ! -e "${STABLE_MARKER}" && ! -L "${STABLE_MARKER}" ]] || fail "Ya existe un marcador de release estable."
info "Verificando assets Capacitor antes de firmar"
ASSET_REPORT="$(mktemp /private/tmp/clicpos-packaged-assets-XXXXXX)"
node --input-type=module - "${BUILD_WORKTREE}" "${ASSET_REPORT}" "${SOURCE_COMMIT}" "${NEXT_VERSION_CODE}" "${ARTIFACT_VERSION_NAME}" <<'NODE'
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
const [root, report, sourceCommit, code, versionName] = process.argv.slice(2);
const dist = path.join(root, 'dist');
const packaged = path.join(root, 'android/app/src/main/assets/public');
const hashes = Object.create(null);
const stableV3 = process.env.VITE_LARGE_MASTER_SYNC_V3_STABLE === 'true';
const signedV3StableOptIn = process.env.CLIC_POS_SIGNED_V3_STABLE === 'true';
const idlePrefetch = process.env.VITE_POS_FISCAL_IDLE_PREFETCH === 'true';
const operationalV3Candidate = process.env.VITE_LARGE_MASTER_SYNC_V3_CANDIDATE === 'true';
const downloadOrigin = stableV3 || operationalV3Candidate ? process.env.VITE_LARGE_MASTER_SYNC_V3_BASE_URL : null;
const downloadOriginAssets = [];
const stableModeAssets = [];
let openDayPackaged = false;
const walk = (dir, relative = '') => {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const name = path.join(relative, entry.name);
    if (entry.isDirectory()) walk(path.join(dir, entry.name), name);
    else {
      if (stableV3 && (!entry.isFile() || !fs.lstatSync(path.join(packaged, name)).isFile())) throw new Error('Asset irregular');
      const original = fs.readFileSync(path.join(dist, name));
      const copy = fs.readFileSync(path.join(packaged, name));
      if (!original.equals(copy)) throw new Error(`Asset distinto: ${name}`);
      if (name.startsWith('assets/') && name.endsWith('.js') && copy.includes('clic-pos:open-day:v1')) {
        openDayPackaged = true;
      }
      hashes[name] = crypto.createHash('sha256').update(copy).digest('hex');
      if (stableV3 && name.startsWith('assets/') && name.endsWith('.js') && copy.includes(JSON.stringify('clic-pos:stable-v3:idle-prefetch:v1'))) {
        stableModeAssets.push(name);
      }
      if ((operationalV3Candidate || (stableV3 && name.startsWith('assets/'))) && name.endsWith('.js') && downloadOrigin
        && copy.toString('utf8').includes(JSON.stringify(downloadOrigin))) downloadOriginAssets.push(name);
    }
  }
};
walk(dist);
if ((stableV3 || process.env.VITE_POS_OPEN_DAY_ENABLED === 'true') && !openDayPackaged) {
  throw new Error('Falta recuperación de jornada en el JavaScript del APK estable');
}
if (!Object.keys(hashes).length) throw new Error('dist está vacío');
if ((stableV3 || operationalV3Candidate) && !downloadOriginAssets.length) {
  throw new Error('El origen V3 validado no está presente en los assets JavaScript empaquetados');
}
if (stableV3) {
  if (!Object.hasOwn(hashes, 'index.html')) throw new Error('Falta index.html en el paquete estable');
  if (!stableModeAssets.length) throw new Error('El paquete JavaScript no acredita V3 estable con 2C');
  if (!signedV3StableOptIn || !idlePrefetch || operationalV3Candidate ||
      process.env.VITE_LARGE_MASTER_SYNC_V3_CANARY === 'true' || !/^[0-9a-f]{40}$/.test(sourceCommit) ||
      !/^[1-9][0-9]*$/.test(code) || !/^\d+\.\d+\.\d+$/.test(versionName)) throw new Error('Identidad estable inválida');
  for (const name of fs.readdirSync(packaged, {recursive:true})) {
    const file = path.join(packaged, name);
    const stat = fs.lstatSync(file);
    if (stat.isDirectory()) continue;
    if (!stat.isFile()) throw new Error('Asset empaquetado irregular');
    if (Object.hasOwn(hashes, name)) continue;
    if (!['cordova.js','cordova_plugins.js'].includes(name) || stat.size) throw new Error('Asset adicional inesperado');
    hashes[name] = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  }
}
fs.mkdirSync(path.dirname(report), { recursive: true });
fs.writeFileSync(report, JSON.stringify({ sourceCommit, assetsVerified: true, hashes,
  stableV3, signedV3StableOptIn, idlePrefetch, stableModeAssets,
  downloadOrigin, downloadOriginAssets, downloadOriginVerified: stableV3 || operationalV3Candidate ? true : null }, null, 2));
if (stableV3) {
  const marker = {buildMode:'stable-v3',sourceCommit,versionCode:Number(code),versionName,
    packageName:'com.clicpos.app',stableV3,signedV3StableOptIn,idlePrefetch,downloadOrigin,hashes};
  fs.writeFileSync(path.join(packaged,'..','clic-pos-stable.json'), JSON.stringify(marker), {flag:'wx'});
}
console.log(`Assets verificados: ${Object.keys(hashes).length}`);
NODE

if [[ "${V3_STABLE_ENABLED}" == "true" ]]; then
  trap 'rm -f -- "${STABLE_MARKER}"' EXIT
fi
# Gradle owns the canonical output directory. Historical deliverables remain in
# RELEASE_HISTORY_DIR; only the APK produced by this run stays in app/build.
info "Ejecutando ./gradlew assembleRelease"
(cd "${BUILD_WORKTREE}/android" && ./gradlew assembleRelease \
  "-PclicPosAllowReleaseCleartext=${LAN_HTTP_ENABLED}")

APK_SRC="${BUILD_WORKTREE}/android/app/build/outputs/apk/release/Clic-Pos-${ARTIFACT_VERSION_NAME}-release.apk"
METADATA_SRC="${BUILD_WORKTREE}/android/app/build/outputs/apk/release/output-metadata.json"

require_file "${APK_SRC}"
require_file "${METADATA_SRC}"

ACTUAL_VERSION_NAME="$(extract_version_name_from_metadata "${METADATA_SRC}")"
[[ "${ACTUAL_VERSION_NAME}" == "${NEXT_VERSION_CODE}|${ARTIFACT_VERSION_NAME}" ]] \
  || fail "El metadata Android no coincide con la identidad del APK esperado: ${ARTIFACT_VERSION_NAME}"

# Preserve actual Gradle identity and attach validated mode provenance.
node --input-type=module - "${METADATA_SRC}" "${SOURCE_COMMIT}" <<'NODE'
import fs from 'node:fs';
const [file, sourceCommit] = process.argv.slice(2);
const metadata = JSON.parse(fs.readFileSync(file, 'utf8'));
const stableV3 = process.env.VITE_LARGE_MASTER_SYNC_V3_STABLE === 'true';
const signedV3StableOptIn = process.env.CLIC_POS_SIGNED_V3_STABLE === 'true';
const idlePrefetch = process.env.VITE_POS_FISCAL_IDLE_PREFETCH === 'true';
const operationalV3Candidate = process.env.VITE_LARGE_MASTER_SYNC_V3_CANDIDATE === 'true';
const signedV3Canary = process.env.VITE_LARGE_MASTER_SYNC_V3_CANARY === 'true';
Object.assign(metadata, {
  sourceCommit, operationalV3Candidate, signedV3Canary, stableV3, signedV3StableOptIn, idlePrefetch,
  plainVersionName: process.env.CLIC_POS_RELEASE_PLAIN_VERSION_NAME === 'true',
  downloadOrigin: stableV3 || operationalV3Candidate ? process.env.VITE_LARGE_MASTER_SYNC_V3_BASE_URL : null,
  signedV3CandidateOptIn: process.env.CLIC_POS_SIGNED_V3_CANDIDATE === 'true',
  signedV3CanaryOptIn: process.env.CLIC_POS_SIGNED_V3_CANARY === 'true',
  nonpromotable: operationalV3Candidate || signedV3Canary,
  canaryNonPromotable: signedV3Canary, salesEnabled: !signedV3Canary,
  buildMode: stableV3 ? 'stable-v3' : operationalV3Candidate ? 'operational-v3-candidate' : signedV3Canary ? 'laboratory-v3-canary' : 'normal-v2',
});
fs.writeFileSync(file, `${JSON.stringify(metadata, null, 2)}\n`);
NODE

info "Verificando política HTTP LAN del manifiesto"
verify_apk_network_policy "${AAPT}" "${APK_SRC}" "${LAN_HTTP_ENABLED}"

info "Verificando firma"
"${APKSIGNER}" verify --print-certs "${APK_SRC}"

DEST_DIR="${CANONICAL_BUILD_WORKTREE}/android/app/build/outputs/apk/release"
mkdir -p "${DEST_DIR}"

APK_DEST="${DEST_DIR}/Clic-Pos-${ARTIFACT_VERSION_NAME}-release.apk"
METADATA_DEST="${DEST_DIR}/output-metadata-${ARTIFACT_VERSION_NAME}.json"
REPORT_DEST="${DEST_DIR}/release-report-${ARTIFACT_VERSION_NAME}.txt"
ASSET_REPORT_DEST="${DEST_DIR}/packaged-assets-${ARTIFACT_VERSION_NAME}.json"
RELEASE_GATE_REPORT_DEST="${DEST_DIR}/release-gate-${ARTIFACT_VERSION_NAME}.json"

[[ "${APK_SRC}" == "${APK_DEST}" ]] || cp "${APK_SRC}" "${APK_DEST}"
cp "${METADATA_SRC}" "${METADATA_DEST}"
cp "${ASSET_REPORT}" "${ASSET_REPORT_DEST}"
rm "${ASSET_REPORT}"
cp "${RELEASE_GATE_REPORT}" "${RELEASE_GATE_REPORT_DEST}"
rm "${RELEASE_GATE_REPORT}"

cat > "${REPORT_DEST}" <<EOF
versionCode=${NEXT_VERSION_CODE}
openDayEnabled=${VITE_POS_OPEN_DAY_ENABLED-false}
versionName=${ARTIFACT_VERSION_NAME}
functionalBaselineVersion=${SOURCE_VERSION_NAME}
diagnosticBuild=${CLIC_POS_DIAGNOSTICS:-false}
webviewProfileQa=${CLIC_POS_WEBVIEW_PROFILE:-false}
signedV3Canary=${V3_CANARY_ENABLED}
signedV3CanaryOptIn=${SIGNED_V3_CANARY_OPT_IN}
canaryNonPromotable=${V3_CANARY_ENABLED}
stableV3=${V3_STABLE_ENABLED}
signedV3StableOptIn=${SIGNED_V3_STABLE_OPT_IN}
idlePrefetch=${VITE_POS_FISCAL_IDLE_PREFETCH-false}
operationalV3Candidate=${V3_CANDIDATE_ENABLED}
plainVersionName=${PLAIN_VERSION_NAME}
downloadOrigin=${V3_DOWNLOAD_ORIGIN}
downloadOriginVerified=$([[ "${V3_CANDIDATE_ENABLED}" == "true" || "${V3_STABLE_ENABLED}" == "true" ]] && echo true || echo not-applicable)
signedV3CandidateOptIn=${SIGNED_V3_CANDIDATE_OPT_IN}
nonpromotable=${NONPROMOTABLE}
buildMode=$([[ "${V3_STABLE_ENABLED}" == "true" ]] && echo stable-v3 || { [[ "${V3_CANDIDATE_ENABLED}" == "true" ]] && echo operational-v3-candidate || { [[ "${V3_CANARY_ENABLED}" == "true" ]] && echo laboratory-v3-canary || echo normal-v2; }; })
salesEnabled=$([[ "${V3_CANARY_ENABLED}" == "true" ]] && echo false || echo true)
sourceRef=${SOURCE_REF}
sourceBranch=${SOURCE_BRANCH}
sourceCommit=${SOURCE_COMMIT}
sourceCommitShort=${SOURCE_COMMIT_SHORT}
lanHttpEnabled=${LAN_HTTP_ENABLED}
manifestNetworkPolicyVerified=true
packagedAssetsVerified=true
packagedAssetsReport=${ASSET_REPORT_DEST}
releaseGatePrebuildPassed=true
releaseGateReport=${RELEASE_GATE_REPORT_DEST}
promotionGatePassed=false
canonicalBuildWorktree=${CANONICAL_BUILD_WORKTREE}
artifact=${APK_DEST}
metadata=${METADATA_DEST}
builtAt=$(date '+%Y-%m-%d %H:%M:%S %Z')
EOF

sync_release_artifacts "${DEST_DIR}" "${RELEASE_HISTORY_DIR}"
info "APK listo"
echo "APK=${APK_DEST}"
echo "METADATA=${METADATA_DEST}"
echo "REPORT=${REPORT_DEST}"
echo "SOURCE_COMMIT=${SOURCE_COMMIT_SHORT}"
echo "VERSION_NAME=${ARTIFACT_VERSION_NAME}"
