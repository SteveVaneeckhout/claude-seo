/**
 * Regression: extension installers must not source-inject credentials.
 * Ported from test_extension_installer_injection.py.
 *
 * Before the fix, the DataForSEO / Firecrawl / Banana shell installers
 * interpolated user-supplied credentials directly into a `python3 -c`
 * source string, so a credential containing `'''` broke out of the
 * literal and executed arbitrary code. The fix passes credentials as
 * argv via a quoted heredoc and writes settings atomically with 0600 perms.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');

const INSTALLERS = {
  'extensions/dataforseo/install.sh': 4,
  'extensions/firecrawl/install.sh': 2,
  'extensions/banana/install.sh': 2,
};

const HEREDOC_RE = /<<'PY'\n([\s\S]*?)\nPY\n/;

describe('extension installer credential injection prevention', () => {
  for (const [rel, argc] of Object.entries(INSTALLERS)) {
    const installPath = path.join(REPO_ROOT, rel);

    test(`${rel} uses safe credential pattern`, () => {
      if (!fs.existsSync(installPath)) return; // extension not present — skip
      const text = fs.readFileSync(installPath, 'utf8');
      assert.ok(!text.includes("'''${"),
        `${rel} still interpolates credentials into Python source`);
      assert.ok(text.includes("<<'PY'"), `${rel} missing quoted heredoc`);
      assert.ok(text.includes('sys.argv'), `${rel} not reading credentials from argv`);
      assert.ok(text.includes('0o600'), `${rel} not writing settings with 0600 perms`);
    });

    test(`${rel} credential injection is inert`, () => {
      if (!fs.existsSync(installPath)) return;
      const text = fs.readFileSync(installPath, 'utf8');
      const match = HEREDOC_RE.exec(text);
      if (!match) return; // no heredoc found — other checks cover this

      const tmpDir = fs.mkdtempSync(path.join(
        (process.env.TMPDIR || '/tmp'), 'ext-inj-test-'
      ));
      try {
        const writerPath = path.join(tmpDir, 'writer.py');
        fs.writeFileSync(writerPath, match[1], 'utf8');

        const settingsPath = path.join(tmpDir, 'settings.json');
        const markerPath = path.join(tmpDir, 'PWNED');
        const payload = `x'''; open('${markerPath}', 'w').write('pwned'); y='''`;

        const args = [writerPath, settingsPath, payload, ...Array(argc - 2).fill('filler')];
        const result = spawnSync('python3', args, { cwd: tmpDir, encoding: 'utf8' });

        // If python3 not available, skip gracefully
        if (result.error && result.error.code === 'ENOENT') return;

        assert.equal(result.status, 0, `writer.py failed: ${result.stderr}`);
        assert.ok(!fs.existsSync(markerPath),
          `${rel}: credential injection executed code (PWNED marker exists)`);

        const stored = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
        const stored_str = JSON.stringify(stored);
        assert.ok(stored_str.includes(payload),
          `${rel}: credential not stored literally`);

        const mode = fs.statSync(settingsPath).mode;
        assert.equal(mode & 0o777, 0o600, `${rel}: settings not mode 0600`);
      } finally {
        fs.rmSync(tmpDir, { recursive: true });
      }
    });
  }
});
