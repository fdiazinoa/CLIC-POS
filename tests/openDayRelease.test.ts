import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const script = readFileSync(new URL('../scripts/release-android.sh', import.meta.url), 'utf8');

test('stable V3 enables open-day recovery and refuses a disabled override', () => {
    const start = script.indexOf('if [[ "${VITE_LARGE_MASTER_SYNC_V3_STABLE-false}"');
    assert.ok(start > 0);
    const policy = script.slice(start, script.indexOf('\nfi', start) + 3);
    const run = (flag?: string) => spawnSync('bash', ['-c',
        `fail() { exit 1; }\n${policy}\nprintenv VITE_POS_OPEN_DAY_ENABLED`], {
        encoding: 'utf8', env: { PATH: process.env.PATH, VITE_LARGE_MASTER_SYNC_V3_STABLE: 'true', VITE_POS_OPEN_DAY_ENABLED: flag }
    });
    assert.equal(run().stdout.trim(), 'true');
    assert.equal(run('true').status, 0);
    assert.equal(run('false').status, 1);
});

test('release stops before signing if enabled recovery is missing from packaged JS', t => {
    const root = mkdtempSync(join(tmpdir(), 'open-day-release-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const start = script.indexOf("import fs from 'node:fs';", script.indexOf('ASSET_REPORT='));
    const producer = script.slice(start, script.indexOf('\nNODE', start));
    const run = (js: string) => {
        for (const path of ['dist', 'android/app/src/main/assets/public']) {
            const dir = join(root, path, 'assets');
            mkdirSync(dir, { recursive: true });
            writeFileSync(join(dir, 'runtime.js'), js);
        }
        return spawnSync(process.execPath, ['--input-type=module', '-', root, join(root, 'report.json'), 'sha'], {
            input: producer, encoding: 'utf8', env: { VITE_POS_OPEN_DAY_ENABLED: 'true' }
        });
    };
    assert.match(run('const enabled = false').stderr, /Falta recuperación/);
    assert.equal(run('const mode = "clic-pos:open-day:v1"').status, 0);
});
