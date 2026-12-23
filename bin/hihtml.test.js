import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert';
import { stripVTControlCharacters } from 'node:util';

import { validate } from '../src/adapters/validate.js';
import { checkCode, checkCodeString } from '../src/adapters/check-code.js';
import { checkLinks, checkLinksString } from '../src/adapters/check-links.js';
import { minify, minifyString } from '../src/adapters/minify.js';
import { collect, read } from '../src/lib/files.js';
import { loadConfig } from '../src/lib/config.js';
import { makeProgress } from '../src/lib/progress.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const scriptPath = path.join(__dirname, 'hihtml.js');
const { version } = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf-8'));
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hihtml-'));

// Permission bits don’t apply to root, and `chmod` is a no-op on Windows
const canTestPermissions = process.platform !== 'win32' && process.getuid?.() !== 0;

function run(args, stdinInput = '', cwd = undefined) {
  const result = spawnSync('node', [scriptPath, ...args], {
    encoding: 'utf-8',
    input: stdinInput,
    ...(cwd !== undefined ? { cwd } : {}),
  });
  return {
    stdout: stripVTControlCharacters(result.stdout),
    stderr: stripVTControlCharacters(result.stderr),
    status: result.status,
  };
}

// Fixtures

const HTML_CLEAN = '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>Test</title></head><body><p>Yes</p></body></html>';
const HTML_DEPRECATED = '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>Test</title></head><body><center>Not anymore</center></body></html>';
const HTML_INVALID = '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>Test</title></head><body><p><div>No</div></p></body></html>';
// `close-order` is only in the standard preset, `empty-heading` only in the a11y preset
const HTML_INVALID_A11Y = '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>Test</title></head><body><h1></h1><p><div>No</div></p></body></html>';

/** @type {http.Server} */
let testServer;
/** @type {number} */
let testServerPort;
/** @type {string} */
let testServerBase;

before(async () => {
  fs.writeFileSync(path.join(tempDir, 'clean.html'), HTML_CLEAN);
  fs.writeFileSync(path.join(tempDir, 'deprecated.html'), HTML_DEPRECATED);
  fs.writeFileSync(path.join(tempDir, 'invalid.html'), HTML_INVALID);

  testServer = await new Promise(resolve => {
    const server = http.createServer((req, res) => {
      const url = new URL(req.url, `http://127.0.0.1`);
      switch (url.pathname) {
        case '/ok':
          res.writeHead(200); res.end(); break;
        case '/not-found':
          res.writeHead(404); res.end(); break;
        case '/server-error':
          res.writeHead(500); res.end(); break;
        case '/redirect-perm':
          res.writeHead(301, { Location: `http://127.0.0.1:${server.address().port}/ok` }); res.end(); break;
        case '/redirect-temp':
          res.writeHead(302, { Location: `http://127.0.0.1:${server.address().port}/ok` }); res.end(); break;
        case '/redirect-perm-broken':
          res.writeHead(301, { Location: `http://127.0.0.1:${server.address().port}/not-found` }); res.end(); break;
        case '/head-not-allowed':
          if (req.method === 'HEAD') { res.writeHead(405); res.end(); }
          else { res.writeHead(200); res.end(); }
          break;
        case '/requires-accept':
          res.writeHead(req.headers.accept ? 200 : 403); res.end(); break;
        case '/requires-user-agent':
          res.writeHead(req.headers['user-agent'] === `hihtml/${version} (+https://github.com/j9t/hihtml; link-checker)` ? 200 : 403); res.end(); break;
        case "/you_aren't_gonna_need_it":
          res.writeHead(200); res.end(); break;
        case '/slow':
          setTimeout(() => { res.writeHead(200); res.end(); }, 2000); break;
        default:
          res.writeHead(404); res.end();
      }
    });
    server.listen(0, '127.0.0.1', () => resolve(server));
  });

  testServerPort = /** @type {import('node:net').AddressInfo} */ (testServer.address()).port;
  testServerBase = `http://127.0.0.1:${testServerPort}`;

  fs.writeFileSync(path.join(tempDir, 'links_ok.html'),
    `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>T</title></head><body><a href="${testServerBase}/ok">OK</a></body></html>`);
  fs.writeFileSync(path.join(tempDir, 'links_broken.html'),
    `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>T</title></head><body><a href="${testServerBase}/not-found">Broken</a></body></html>`);
  fs.writeFileSync(path.join(tempDir, 'links_mixed.html'),
    `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>T</title></head><body><a href="${testServerBase}/ok">OK</a><a href="${testServerBase}/not-found">Broken</a></body></html>`);
  fs.writeFileSync(path.join(tempDir, 'links_none.html'),
    `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>T</title></head><body><a href="/relative">Relative</a><a href="mailto:test@example.com">Mail</a></body></html>`);
  fs.writeFileSync(path.join(tempDir, 'links_redirect_perm.html'),
    `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>T</title></head><body><a href="${testServerBase}/redirect-perm">Redirect</a></body></html>`);
  fs.writeFileSync(path.join(tempDir, 'links_500.html'),
    `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>T</title></head><body><a href="${testServerBase}/server-error">Error</a></body></html>`);
  fs.writeFileSync(path.join(tempDir, 'links_head_not_allowed.html'),
    `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>T</title></head><body><a href="${testServerBase}/head-not-allowed">GET only</a></body></html>`);

  fs.writeFileSync(path.join(tempDir, 'links_apostrophe.html'),
    `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>T</title></head><body><a href="${testServerBase}/you_aren't_gonna_need_it">Link</a></body></html>`);

  // CLI-safe fixture: contains a URL on a closed port so the OS refuses it instantly
  // (`spawnSync` blocks the parent event loop, so we can’t use the live test server in CLI tests)
  fs.writeFileSync(path.join(tempDir, 'links_refused.html'),
    `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>T</title></head><body><a href="http://127.0.0.1:1/broken">Broken</a></body></html>`);
  fs.writeFileSync(path.join(tempDir, 'links_fragment.html'),
    `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>T</title></head><body><a href="#foo">Foo</a>\n<a href="#bar">Bar</a><p id="foo"></p></body></html>`);
});

after(async () => {
  fs.rmSync(tempDir, { recursive: true, force: true });
  await new Promise(resolve => testServer.close(resolve));
});

// CLI: Basic flags

describe('CLI flags', () => {
  test('Prints a version number with `--version`', () => {
    const { stdout, status } = run(['-v']);
    assert.match(stdout.trim(), /^\d+\.\d+\.\d+(-[\w.]+)?$/);
    assert.strictEqual(status, 0);
  });

  test('Prints usage with `--help`', () => {
    const { stdout, status } = run(['-h']);
    assert.ok(stdout.includes('hihtml'));
    assert.ok(stdout.includes('--check-code'));
    assert.ok(stdout.includes('--minify'));
    assert.strictEqual(status, 0);
  });

  // A path that isn’t there used to collect no files and exit `0`, reading as a clean run
  test('Fails on a path that does not exist', () => {
    const { stderr, status } = run([path.join(tempDir, 'nonexistent')]);
    assert.match(stderr, /No such file or directory/);
    assert.strictEqual(status, 1);
  });

  test('Fails on a `--input` path that does not exist', () => {
    const { stderr, status } = run(['-i', path.join(tempDir, 'nonexistent')]);
    assert.match(stderr, /No such file or directory/);
    assert.strictEqual(status, 1);
  });

  test('Fails on a directory it cannot read', { skip: !canTestPermissions }, () => {
    const dirLocked = path.join(tempDir, 'locked_input');
    fs.mkdirSync(dirLocked, { recursive: true });
    fs.chmodSync(dirLocked, 0o000);
    try {
      const { stderr, status } = run([dirLocked]);
      assert.match(stderr, /Cannot read/);
      assert.strictEqual(status, 1);
    } finally {
      fs.chmodSync(dirLocked, 0o755);
      fs.rmSync(dirLocked, { recursive: true, force: true });
    }
  });

  // `statSync` fails with `EACCES` here, for an input that is nonetheless there
  test('Fails on an input whose parent cannot be searched', { skip: !canTestPermissions }, () => {
    const dirParent = path.join(tempDir, 'locked_parent');
    const dirChild = path.join(dirParent, 'child');
    fs.mkdirSync(dirChild, { recursive: true });
    fs.chmodSync(dirParent, 0o000);
    try {
      const { stderr, status } = run([dirChild]);
      assert.match(stderr, /Cannot read/);
      assert.strictEqual(status, 1);
    } finally {
      fs.chmodSync(dirParent, 0o755);
      fs.rmSync(dirParent, { recursive: true, force: true });
    }
  });

  test('Runs check and minify with `-c -m`', () => {
    const outDir = path.join(tempDir, 'cm_out');
    const { stdout, status } = run(['-c', '-m', '-i', path.join(tempDir, 'clean.html'), '-o', outDir]);
    assert.ok(stdout.includes('Validation'));
    assert.ok(stdout.includes('Minification'));
    assert.strictEqual(status, 0);
    fs.rmSync(outDir, { recursive: true, force: true });
  });

  test('Runs all three without validation gate with `-c -l -m`', () => {
    const outDir = path.join(tempDir, 'clm_out');
    const { stdout, status } = run(['-c', '-l', '-m', '-i', path.join(tempDir, 'links_none.html'), '-o', outDir]);
    assert.ok(stdout.includes('Validation'));
    assert.ok(stdout.includes('Links'));
    assert.ok(stdout.includes('Minification'));
    assert.strictEqual(status, 0);
    fs.rmSync(outDir, { recursive: true, force: true });
  });

  test('Runs as `--all` when `--all` is combined with other mode flags', () => {
    const outDir = path.join(tempDir, 'all_c_out');
    const { stdout, status } = run(['-a', '-c', '-i', path.join(tempDir, 'links_none.html'), '-o', outDir]);
    assert.strictEqual(status, 0);
    assert.ok(stdout.includes('Validation'));
    assert.ok(stdout.includes('Links'));
    assert.ok(stdout.includes('Minification'));
    fs.rmSync(outDir, { recursive: true, force: true });
  });

  test('Shows the preamble in default mode', () => {
    const { stdout } = run(['-i', path.join(tempDir, 'clean.html')]);
    assert.ok(stdout.includes('HTML code issues'));
    assert.ok(stdout.includes('-a'));
    assert.ok(stdout.includes('-h'));
  });

  test('Does not show the preamble with an explicit `-c`', () => {
    const { stdout } = run(['-c', '-i', path.join(tempDir, 'clean.html')]);
    assert.ok(!stdout.includes('HTML code issues'));
  });

  test('Accepts the input as a positional argument', () => {
    const { stdout, status } = run(['-c', path.join(tempDir, 'deprecated.html')]);
    assert.ok(stdout.includes('center'));
    assert.strictEqual(status, 1);
  });

  test('Checks the working directory when no path is given', () => {
    const { stdout } = run(['-c'], '', tempDir);
    assert.ok(stdout.includes('center'));
  });

  test('Accepts a positional argument and `--input` naming the same directory two ways', () => {
    const { stderr, status } = run(['-c', tempDir, '-i', `${tempDir}${path.sep}`]);
    assert.ok(!stderr.includes('Cannot combine'), 'Same directory should not read as a conflict');
    assert.strictEqual(status, 1, 'Exit reflects the findings, not a CLI error');
  });

  test('Rejects a positional argument combined with a differing `--input`', () => {
    const { stderr, status } = run(['-c', tempDir, '-i', path.join(tempDir, 'clean.html')]);
    assert.ok(stderr.includes('Cannot combine an input path with `--input`'));
    assert.strictEqual(status, 1);
  });

  test('Rejects a `--report` value that is not a `.json` filename', () => {
    const { stderr, status } = run(['-c', '-r', 'report.txt'], '', tempDir);
    assert.ok(stderr.includes('`--report` expects a `.json` filename'));
    assert.strictEqual(status, 1);
  });

  test('Suggests the positional form when `--report` swallowed an existing path', () => {
    // `-r` takes an optional value, so `hihtml -r <dir>` would otherwise write
    // the report over the directory the user meant to check
    const { stderr, status } = run(['-c', '-r', tempDir]);
    assert.ok(stderr.includes(`did you mean \`hihtml ${tempDir} -r\`?`));
    assert.strictEqual(status, 1);
  });

  test('Quotes a swallowed path containing spaces, so the hint stays copyable', () => {
    const dirSpaced = path.join(tempDir, 'my reports');
    fs.mkdirSync(dirSpaced, { recursive: true });
    try {
      const { stderr, status } = run(['-c', '-r', dirSpaced]);
      assert.ok(stderr.includes(`did you mean \`hihtml '${dirSpaced}' -r\`?`), stderr);
      assert.strictEqual(status, 1);
    } finally {
      fs.rmSync(dirSpaced, { recursive: true, force: true });
    }
  });

  test('Leaves a file `--report` swallowed untouched', () => {
    const file = path.join(tempDir, 'clean.html');
    const before = fs.readFileSync(file, 'utf8');
    const { status } = run(['-c', '-r', file]);
    assert.strictEqual(status, 1);
    assert.strictEqual(fs.readFileSync(file, 'utf8'), before);
  });

  test('Accepts `--report` with a `.json` filename, in any case', () => {
    for (const name of ['results.json', 'RESULTS.JSON']) {
      const { stdout } = run(['-c', name === 'results.json' ? '-r' : '--report', name], '', tempDir);
      assert.ok(stdout.includes(`Report saved to ${name}`));
      fs.rmSync(path.join(tempDir, name), { force: true });
    }
  });

  test('Accepts `--report` without a value', () => {
    const { stdout } = run(['-c', '-r'], '', tempDir);
    assert.ok(stdout.includes('Report saved to hihtml-report.json'));
    fs.rmSync(path.join(tempDir, 'hihtml-report.json'), { force: true });
  });
});

// CLI: Check code (validate)

describe('CLI `--check-code`', () => {
  test('Exits `0` when no HTML files are found', () => {
    const emptyDir = path.join(tempDir, 'empty');
    fs.mkdirSync(emptyDir, { recursive: true });
    const { status } = run(['-c', '-i', emptyDir]);
    assert.strictEqual(status, 0);
    fs.rmdirSync(emptyDir);
  });

  test('Reports “Validation” section', () => {
    const { stdout } = run(['-c', '-i', path.join(tempDir, 'clean.html')]);
    assert.ok(stdout.includes('Validation'));
  });

  test('Reports “Deprecated markup” section', () => {
    const { stdout } = run(['-c', '-i', path.join(tempDir, 'clean.html')]);
    assert.ok(stdout.includes('Deprecated'));
  });

  test('Detects deprecated `<center>` element', () => {
    const { stdout } = run(['-c', '-i', path.join(tempDir, 'deprecated.html')]);
    assert.ok(stdout.includes('center'));
  });

  test('Reports lines of deprecated markup', () => {
    const file = path.join(tempDir, 'deprecated_lines.html');
    fs.writeFileSync(file, '<!DOCTYPE html>\n<html lang="en">\n<title>T</title>\n<center>A</center>\n<center>B</center>');
    const { stdout } = run(['-c', '-i', file]);
    assert.ok(stdout.includes('Lines 4, 5: Deprecated element: <center>'));
    fs.unlinkSync(file);
  });

  test('Exits `1` when deprecated markup is found', () => {
    const { status } = run(['-c', '-i', path.join(tempDir, 'deprecated.html')]);
    assert.strictEqual(status, 1);
  });

  test('Exits `1` when validation errors are found', () => {
    const { status } = run(['-c', '-i', path.join(tempDir, 'invalid.html')]);
    assert.strictEqual(status, 1);
  });

  test('Exits `0` for clean HTML', () => {
    const { status } = run(['-c', '-i', path.join(tempDir, 'clean.html')]);
    assert.strictEqual(status, 0);
  });

  test('Defaults to `--check-code` behavior without arguments', () => {
    const { stdout } = run(['-i', path.join(tempDir, 'clean.html')]);
    assert.ok(stdout.includes('Validation'));
  });

  test('Numbers sections when multiple are shown', () => {
    const { stdout } = run(['-c', '-i', path.join(tempDir, 'clean.html')]);
    assert.ok(stdout.includes('1. '));
    assert.ok(stdout.includes('2. '));
  });
});

// CLI: Check links
// Note: Most CLI tests use fixtures without http/https links (links_none.html) or with
// a URL on a closed port (links_refused.html, port 1 → instant ECONNREFUSED) to avoid
// blocking the parent event loop via `spawnSync`; actual HTTP behavior is tested via the
// programmatic API above

describe('CLI `--check-links`', () => {
  test('Reports "Links" section', () => {
    const { stdout } = run(['-l', '-i', path.join(tempDir, 'links_none.html')]);
    assert.ok(stdout.includes('Links'));
  });

  test('Reports "no broken links" when no http/https links are found', () => {
    const { stdout } = run(['-l', '-i', path.join(tempDir, 'links_none.html')]);
    assert.ok(stdout.includes('no broken links'));
  });

  test('Reports broken links', () => {
    const { stdout } = run(['-l', '-i', path.join(tempDir, 'links_refused.html')]);
    assert.ok(stdout.includes('broken') || stdout.includes('1'));
  });

  test('Exits `1` with broken links', () => {
    const { status } = run(['-l', '-i', path.join(tempDir, 'links_refused.html')]);
    assert.strictEqual(status, 1);
  });

  test('Exits `0` when broken links are ignored', () => {
    const ignoreDir = path.join(tempDir, 'ignore_test');
    fs.mkdirSync(ignoreDir, { recursive: true });
    fs.writeFileSync(
      path.join(ignoreDir, '.hihtml.json'),
      JSON.stringify({ links: { ignore: ['127.0.0.1'] } })
    );
    fs.writeFileSync(path.join(ignoreDir, 'page.html'),
      `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>T</title></head><body><a href="http://127.0.0.1:1/broken">Broken</a></body></html>`
    );
    const { status } = run(['-l', '-i', ignoreDir], '', ignoreDir);
    assert.strictEqual(status, 0);
    fs.rmSync(ignoreDir, { recursive: true, force: true });
  });

  test('Does not run the markup check with `-l` alone', () => {
    const { stdout } = run(['-l', '-i', path.join(tempDir, 'links_none.html')]);
    assert.ok(!stdout.includes('Validation'));
    assert.ok(!stdout.includes('Deprecated'));
  });

  test('Runs both markup check and link check with `-c -l`', () => {
    const { stdout } = run(['-c', '-l', '-i', path.join(tempDir, 'links_none.html')]);
    assert.ok(stdout.includes('Validation'));
    assert.ok(stdout.includes('Links'));
  });

  test('Includes the link check with `--all`', () => {
    // invalid.html has no http/https links, so link check completes instantly
    const outDir = path.join(tempDir, 'all_links_out');
    const { stdout } = run(['-a', '-i', path.join(tempDir, 'links_none.html'), '-o', outDir]);
    assert.ok(stdout.includes('Links'));
    fs.rmSync(outDir, { recursive: true, force: true });
  });

  test('Still exits `1` for validation errors with `--all` (link check does not change gate)', () => {
    // invalid.html has no http/https links, so link check completes quickly before the gate
    const outDir = path.join(tempDir, 'all_links_invalid_out');
    const { status } = run(['-a', '-i', path.join(tempDir, 'invalid.html'), '-o', outDir]);
    assert.strictEqual(status, 1);
    fs.rmSync(outDir, { recursive: true, force: true });
  });

  test('Includes a “links” section in the report when `-l` is set', () => {
    const reportPath = path.join(tempDir, 'links-report.json');
    run(['-l', '-i', path.join(tempDir, 'links_none.html'), '-r', reportPath]);
    assert.ok(fs.existsSync(reportPath));
    const report = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
    assert.ok('links' in report.results);
    assert.ok('countBroken' in report.results.links);
    assert.ok('countChecked' in report.results.links);
    assert.ok(Array.isArray(report.results.links.files));
    fs.unlinkSync(reportPath);
  });

  test('Reflects the flags used in the report’s command field', () => {
    const reportPath = path.join(tempDir, 'cmd-report.json');
    run(['-c', '-l', '-i', path.join(tempDir, 'links_none.html'), '-r', reportPath]);
    const report = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
    assert.strictEqual(report.command, 'check-code+check-links');
    fs.unlinkSync(reportPath);
  });

  test('Reports missing fragment targets with line numbers and exits `0`', () => {
    const { stdout, status } = run(['-l', '-i', path.join(tempDir, 'links_fragment.html')]);
    assert.ok(stdout.includes('1 missing fragment target'));
    assert.ok(stdout.includes('Line 2: #bar'));
    assert.strictEqual(status, 0);
  });

  test('Reports line numbers for broken links', () => {
    const { stdout } = run(['-l', '-i', path.join(tempDir, 'links_refused.html')]);
    assert.ok(stdout.includes('Line 1: http://127.0.0.1:1/broken'));
  });

  test('Does not number section when only one check is shown', () => {
    const { stdout } = run(['-l', '-i', path.join(tempDir, 'links_none.html')]);
    assert.ok(!stdout.includes('1. '));
  });
});

// CLI: Minify

describe('CLI `--minify`', () => {
  test('Minifies into output directory', () => {
    const outDir = path.join(tempDir, 'minify_out');
    const { status } = run(['-m', '-i', path.join(tempDir, 'clean.html'), '-o', outDir]);
    assert.strictEqual(status, 0);
    assert.ok(fs.existsSync(path.join(outDir, 'clean.html')));
    fs.rmSync(outDir, { recursive: true, force: true });
  });

  test('Reports “Minification” section', () => {
    const outDir = path.join(tempDir, 'minify_out2');
    const { stdout } = run(['-m', '-i', path.join(tempDir, 'clean.html'), '-o', outDir]);
    assert.ok(stdout.includes('Minification'));
    fs.rmSync(outDir, { recursive: true, force: true });
  });

  test('Exits `1` on an unknown `minification.preset`', () => {
    const outDir = path.join(tempDir, 'minify_unknown_preset_out');
    const settingsPath = path.join(tempDir, 'cli-settings-unknown-minify-preset.json');
    fs.writeFileSync(settingsPath, JSON.stringify({ minification: { preset: 'nope' } }));
    const { stderr, status } = run(['-m', '-i', path.join(tempDir, 'clean.html'), '-o', outDir, '-s', settingsPath]);
    assert.strictEqual(status, 1);
    assert.ok(stderr.includes('nope'));
    assert.ok(!fs.existsSync(path.join(outDir, 'clean.html')));
    fs.rmSync(outDir, { recursive: true, force: true });
    fs.unlinkSync(settingsPath);
  });

  test('Does not make the output file larger than the input', () => {
    const outDir = path.join(tempDir, 'minify_out3');
    run(['-m', '-i', path.join(tempDir, 'clean.html'), '-o', outDir]);
    const original = fs.statSync(path.join(tempDir, 'clean.html')).size;
    const minified = fs.statSync(path.join(outDir, 'clean.html')).size;
    assert.ok(minified <= original);
    fs.rmSync(outDir, { recursive: true, force: true });
  });
});

// CLI: All

describe('CLI `--all`', () => {
  test('Runs check and minify when HTML is clean', () => {
    const outDir = path.join(tempDir, 'all_out');
    const { stdout, status } = run(['-a', '-i', path.join(tempDir, 'clean.html'), '-o', outDir]);
    assert.strictEqual(status, 0);
    assert.ok(stdout.includes('Validation'));
    assert.ok(stdout.includes('Minification'));
    assert.ok(fs.existsSync(path.join(outDir, 'clean.html')));
    fs.rmSync(outDir, { recursive: true, force: true });
  });

  test('Skips minification and exits `1` when validation errors are found', () => {
    const outDir = path.join(tempDir, 'all_err_out');
    const { stdout, status } = run(['-a', '-i', path.join(tempDir, 'invalid.html'), '-o', outDir]);
    assert.strictEqual(status, 1);
    assert.ok(!stdout.includes('Minification'));
    assert.ok(!fs.existsSync(path.join(outDir, 'invalid.html')));
  });

  test('Proceeds to minification and exits `0` when all validation errors are ignored via config', async () => {
    const ignoreDir = path.join(tempDir, 'validation_ignore_cli');
    const outDir = path.join(tempDir, 'validation_ignore_cli_out');
    fs.mkdirSync(ignoreDir, { recursive: true });

    const base = await validate([path.join(tempDir, 'invalid.html')]);
    const ruleIds = [...new Set(base.files[0].messages.map(m => m.ruleId))];

    fs.copyFileSync(path.join(tempDir, 'invalid.html'), path.join(ignoreDir, 'page.html'));
    fs.writeFileSync(
      path.join(ignoreDir, '.hihtml.json'),
      JSON.stringify({ validation: { ignore: ruleIds } })
    );

    const { stdout, status } = run(['-a', '-i', ignoreDir, '-o', outDir], '', ignoreDir);
    assert.strictEqual(status, 0);
    assert.ok(stdout.includes('Minification'));
    assert.ok(stdout.includes('ignored'));

    fs.rmSync(ignoreDir, { recursive: true, force: true });
    fs.rmSync(outDir, { recursive: true, force: true });
  });

  test('Runs check and minify and exits `0` when only deprecated markup is found (no validation errors)', () => {
    // Uses a11y preset (via config) + `<tt>` element: ObsoHTML flags it, html-validate:a11y does not
    const srcDir = path.join(tempDir, 'all_deprecated_src');
    const outDir = path.join(tempDir, 'all_deprecated_out');
    fs.mkdirSync(srcDir, { recursive: true });
    fs.writeFileSync(path.join(srcDir, 'page.html'), '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>T</title></head><body><tt>mono</tt></body></html>');
    fs.writeFileSync(path.join(srcDir, '.hihtml.json'), JSON.stringify({ validation: { preset: 'a11y' } }));
    const { stdout, status } = run(['-a', '-i', srcDir, '-o', outDir], '', srcDir);
    assert.strictEqual(status, 0);
    assert.ok(stdout.includes('Minification'));
    assert.ok(fs.existsSync(path.join(outDir, 'page.html')));
    fs.rmSync(srcDir, { recursive: true, force: true });
    fs.rmSync(outDir, { recursive: true, force: true });
  });

  test('Numbers all sections', () => {
    const outDir = path.join(tempDir, 'all_numbered_out');
    const { stdout } = run(['-a', '-i', path.join(tempDir, 'clean.html'), '-o', outDir]);
    assert.ok(stdout.includes('1. '));
    assert.ok(stdout.includes('2. '));
    assert.ok(stdout.includes('3. '));
    assert.ok(stdout.includes('4. '));
    fs.rmSync(outDir, { recursive: true, force: true });
  });
});

// CLI: Report

describe('CLI `--report`', () => {
  const reportPath = path.join(tempDir, 'test-report.json');

  after(() => {
    if (fs.existsSync(reportPath)) fs.unlinkSync(reportPath);
  });

  test('Saves report to specified path', () => {
    run(['-c', '-i', path.join(tempDir, 'clean.html'), '-r', reportPath]);
    assert.ok(fs.existsSync(reportPath));
    const report = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
    assert.ok('timestamp' in report);
    assert.ok('results' in report);
  });

  test('Includes check results in the report', () => {
    run(['-c', '-i', path.join(tempDir, 'clean.html'), '-r', reportPath]);
    const report = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
    assert.ok('checkCode' in report.results);
    assert.ok('validation' in report.results.checkCode);
    assert.ok('deprecation' in report.results.checkCode);
  });

  test('Saves report to default filename when `-r` has no value', () => {
    const defaultReport = path.join(tempDir, 'hihtml-report.json');
    run(['-c', '-i', path.join(tempDir, 'clean.html'), '-r'], '', tempDir);
    assert.ok(fs.existsSync(defaultReport));
    fs.unlinkSync(defaultReport);
  });
});

// CLI: Settings

describe('CLI `--settings`', () => {
  test('Accepts a settings file and runs normally', () => {
    const settingsPath = path.join(tempDir, 'cli-settings-basic.json');
    fs.writeFileSync(settingsPath, JSON.stringify({}));
    const { status } = run(['-c', '-i', path.join(tempDir, 'clean.html'), '-s', settingsPath]);
    assert.strictEqual(status, 0);
    fs.unlinkSync(settingsPath);
  });

  test('Applies multiple validation presets from a settings file', () => {
    const srcDir = path.join(tempDir, 'cli-settings-presets');
    fs.mkdirSync(srcDir, { recursive: true });
    fs.writeFileSync(path.join(srcDir, 'page.html'), HTML_INVALID_A11Y);

    const settingsPath = path.join(tempDir, 'cli-settings-presets.json');
    fs.writeFileSync(settingsPath, JSON.stringify({ validation: { preset: ['standard', 'a11y'] } }));

    const { stdout, status } = run(['-c', '-i', srcDir, '-s', settingsPath]);
    assert.strictEqual(status, 1);
    assert.ok(stdout.includes('close-order'));
    assert.ok(stdout.includes('empty-heading'));

    fs.rmSync(srcDir, { recursive: true, force: true });
    fs.unlinkSync(settingsPath);
  });

  test('Exits `1` on an unknown `validation.preset`', () => {
    const settingsPath = path.join(tempDir, 'cli-settings-unknown-preset.json');
    fs.writeFileSync(settingsPath, JSON.stringify({ validation: { preset: ['standard', 'nope'] } }));
    const { stderr, status } = run(['-c', '-i', path.join(tempDir, 'clean.html'), '-s', settingsPath]);
    assert.strictEqual(status, 1);
    assert.ok(stderr.includes('nope'));
    fs.unlinkSync(settingsPath);
  });

  test('Applies config from a standalone settings file', async () => {
    const srcDir = path.join(tempDir, 'cli-settings-src');
    fs.mkdirSync(srcDir, { recursive: true });
    fs.copyFileSync(path.join(tempDir, 'invalid.html'), path.join(srcDir, 'page.html'));

    const base    = await validate([path.join(tempDir, 'invalid.html')]);
    const ruleIds = [...new Set(base.files[0].messages.map(m => m.ruleId))];

    const settingsPath = path.join(tempDir, 'cli-settings-ignore.json');
    fs.writeFileSync(settingsPath, JSON.stringify({ validation: { ignore: ruleIds } }));

    const { status } = run(['-c', '-i', srcDir, '-s', settingsPath]);
    assert.strictEqual(status, 0);

    fs.rmSync(srcDir, { recursive: true, force: true });
    fs.unlinkSync(settingsPath);
  });

  test('Reads `hihtml` key from settings file', async () => {
    const srcDir = path.join(tempDir, 'cli-settings-pkg-src');
    fs.mkdirSync(srcDir, { recursive: true });
    fs.copyFileSync(path.join(tempDir, 'invalid.html'), path.join(srcDir, 'page.html'));

    const base    = await validate([path.join(tempDir, 'invalid.html')]);
    const ruleIds = [...new Set(base.files[0].messages.map(m => m.ruleId))];

    const settingsPath = path.join(tempDir, 'cli-settings-pkg.json');
    fs.writeFileSync(settingsPath, JSON.stringify({ name: 'my-project', hihtml: { validation: { ignore: ruleIds } } }));

    const { status } = run(['-c', '-i', srcDir, '-s', settingsPath]);
    assert.strictEqual(status, 0);

    fs.rmSync(srcDir, { recursive: true, force: true });
    fs.unlinkSync(settingsPath);
  });

  test('Overrides CWD config when settings file is given', async () => {
    const cwdDir = path.join(tempDir, 'cli-settings-override-cwd');
    fs.mkdirSync(cwdDir, { recursive: true });
    fs.writeFileSync(path.join(cwdDir, '.hihtml.json'), JSON.stringify({}));
    fs.copyFileSync(path.join(tempDir, 'invalid.html'), path.join(cwdDir, 'page.html'));

    const base    = await validate([path.join(tempDir, 'invalid.html')]);
    const ruleIds = [...new Set(base.files[0].messages.map(m => m.ruleId))];

    const settingsPath = path.join(tempDir, 'cli-settings-override.json');
    fs.writeFileSync(settingsPath, JSON.stringify({ validation: { ignore: ruleIds } }));

    const { status: withoutSettings } = run(['-c', '-i', cwdDir], '', cwdDir);
    assert.strictEqual(withoutSettings, 1);

    const { status: withSettings } = run(['-c', '-i', cwdDir, '-s', settingsPath], '', cwdDir);
    assert.strictEqual(withSettings, 0);

    fs.rmSync(cwdDir, { recursive: true, force: true });
    fs.unlinkSync(settingsPath);
  });

  // A settings file the user named is theirs to fix, like any other argument
  test('Exits "1" when settings file does not exist', () => {
    const { status } = run(['-c', '-i', path.join(tempDir, 'clean.html'), '-s', path.join(tempDir, 'nonexistent.json')]);
    assert.strictEqual(status, 1);
  });

  test('Exits "1" on an unusable setting', () => {
    const settingsPath = path.join(tempDir, 'bad_setting.json');
    fs.writeFileSync(settingsPath, JSON.stringify({ links: { concurrency: 'many' } }));
    try {
      const { stderr, status } = run(['-c', '-i', path.join(tempDir, 'clean.html'), '-s', settingsPath]);
      assert.match(stderr, /`links\.concurrency` must be a positive integer/);
      assert.strictEqual(status, 1);
    } finally {
      fs.unlinkSync(settingsPath);
    }
  });
});

// CLI: Quiet mode

describe('CLI `--quiet`', () => {
  test('Produces no STDOUT for clean HTML', () => {
    const { stdout, status } = run(['-q', '-c', '-i', path.join(tempDir, 'clean.html')]);
    assert.strictEqual(stdout.trim(), '');
    assert.strictEqual(status, 0);
  });

  test('Suppresses banner in default (check-code) mode', () => {
    const { stdout } = run(['-q', '-i', path.join(tempDir, 'clean.html')]);
    assert.ok(!stdout.includes('HTML code issues'));
    assert.strictEqual(stdout.trim(), '');
  });

  test('Shows output and exits "1" when validation errors are found', () => {
    const { stdout, status } = run(['-q', '-c', '-i', path.join(tempDir, 'invalid.html')]);
    assert.ok(stdout.trim().length > 0);
    assert.strictEqual(status, 1);
  });

  test('Shows ignored-issue summary when all validation errors are suppressed via ignore list', async () => {
    const base = await validate([path.join(tempDir, 'invalid.html')]);
    const ruleIds = [...new Set(base.files[0].messages.map(m => m.ruleId))];

    const srcDir = path.join(tempDir, 'quiet_ignored_src');
    fs.mkdirSync(srcDir, { recursive: true });
    fs.copyFileSync(path.join(tempDir, 'invalid.html'), path.join(srcDir, 'page.html'));
    fs.writeFileSync(path.join(srcDir, '.hihtml.json'), JSON.stringify({ validation: { ignore: ruleIds } }));

    const { stdout, status } = run(['-q', '-c', '-i', srcDir], '', srcDir);
    assert.ok(stdout.includes('ignored'));
    assert.strictEqual(status, 0);

    fs.rmSync(srcDir, { recursive: true, force: true });
  });

  test('Produces no STDOUT for link check with no http/https links', () => {
    const { stdout, status } = run(['-q', '-l', '-i', path.join(tempDir, 'links_none.html')]);
    assert.strictEqual(stdout.trim(), '');
    assert.strictEqual(status, 0);
  });

  test('Shows broken links and exits "1"', () => {
    const { stdout, status } = run(['-q', '-l', '-i', path.join(tempDir, 'links_refused.html')]);
    assert.ok(stdout.trim().length > 0);
    assert.strictEqual(status, 1);
  });

  test('Shows missing fragment targets and exits "0"', () => {
    const { stdout, status } = run(['-q', '-l', '-i', path.join(tempDir, 'links_fragment.html')]);
    assert.ok(stdout.includes('1 missing fragment target'));
    assert.strictEqual(status, 0);
  });

  test('Produces no STDOUT for clean minification', () => {
    const outDir = path.join(tempDir, 'quiet_minify_out');
    const { stdout, status } = run(['-q', '-m', '-i', path.join(tempDir, 'clean.html'), '-o', outDir]);
    assert.strictEqual(stdout.trim(), '');
    assert.strictEqual(status, 0);
    fs.rmSync(outDir, { recursive: true, force: true });
  });
});

// Internal adapter: `validate`

describe('Validate files', () => {
  const fileClean = path.join(tempDir, 'clean.html');
  const fileInvalid = path.join(tempDir, 'invalid.html');

  test('Returns expected result shape', async () => {
    const result = await validate([fileClean]);
    assert.ok('files' in result);
    assert.ok('countErrors' in result);
    assert.ok('countWarnings' in result);
    assert.ok(Array.isArray(result.files));
  });

  test('Reports no errors for clean HTML', async () => {
    const result = await validate([fileClean]);
    assert.strictEqual(result.countErrors, 0);
  });

  test('Gives each file result a path and messages', async () => {
    const result = await validate([fileClean]);
    assert.strictEqual(result.files[0].path, fileClean);
    assert.ok(Array.isArray(result.files[0].messages));
  });

  test('Validates multiple files', async () => {
    const result = await validate([fileClean, fileInvalid]);
    assert.strictEqual(result.files.length, 2);
  });

  test('Detects validation errors', async () => {
    const result = await validate([fileInvalid]);
    assert.ok(result.countErrors > 0);
  });

  test('Accepts pre-read contents Map', async () => {
    const contents = await read([fileClean]);
    const result = await validate([fileClean], { contents });
    assert.strictEqual(result.countErrors, 0);
  });

  test('Records error for non-existent file', async () => {
    const missing = path.join(tempDir, 'nonexistent.html');
    const result = await validate([missing]);
    assert.strictEqual(result.files[0].messages.length, 1);
    assert.strictEqual(result.files[0].messages[0].severity, 2);
  });

  test('Returns `countIgnored` in result shape', async () => {
    const result = await validate([fileClean]);
    assert.ok('countIgnored' in result);
    assert.strictEqual(result.countIgnored, 0);
  });

  test('Tags ignored rule IDs and does not count them as errors', async () => {
    const base = await validate([fileInvalid]);
    const ruleIds = [...new Set(base.files[0].messages.map(m => m.ruleId))];

    const result = await validate([fileInvalid], { ignore: ruleIds });
    assert.strictEqual(result.countErrors, 0);
    assert.strictEqual(result.countIgnored, base.files[0].messages.length);
    assert.ok(result.files[0].messages.every(m => m.ignored === true));
  });

  test('Combines multiple presets', async () => {
    const contents = new Map([['page.html', HTML_INVALID_A11Y]]);
    const ruleIds = async (preset) => (await validate(['page.html'], { preset, contents })).files[0].messages.map(m => m.ruleId);

    const standard = await ruleIds('standard');
    const a11y = await ruleIds('a11y');
    const combined = await ruleIds(['standard', 'a11y']);

    assert.ok(standard.includes('close-order') && !standard.includes('empty-heading'));
    assert.ok(a11y.includes('empty-heading') && !a11y.includes('close-order'));
    assert.ok(combined.includes('close-order'));
    assert.ok(combined.includes('empty-heading'));
  });

  test('Treats a single-preset array like a preset string', async () => {
    const contents = new Map([['page.html', HTML_INVALID_A11Y]]);
    const fromString = await validate(['page.html'], { preset: 'a11y', contents });
    const fromArray = await validate(['page.html'], { preset: ['a11y'], contents });
    assert.deepStrictEqual(fromArray, fromString);
  });

  test('Rejects an unknown preset', async () => {
    await assert.rejects(() => validate([fileClean], { preset: 'nope' }), /Unknown HTML-validate preset `nope`/);
    await assert.rejects(() => validate([fileClean], { preset: ['standard', 'nope'] }), /Unknown HTML-validate preset `nope`/);
  });

  test('Distinguishes a preset list from a preset name with a comma', async () => {
    await validate([fileClean], { preset: ['standard', 'a11y'] });
    await assert.rejects(() => validate([fileClean], { preset: 'standard,a11y' }), /Unknown HTML-validate preset `standard,a11y`/);
  });

  test('Rejects an empty preset array', async () => {
    await assert.rejects(() => validate([fileClean], { preset: [] }), /preset/);
  });

  test('Does not suppress errors with a non-matching ignore list', async () => {
    const base = await validate([fileInvalid]);
    const result = await validate([fileInvalid], { ignore: ['no-such-rule'] });
    assert.strictEqual(result.countErrors, base.countErrors);
    assert.strictEqual(result.countIgnored, 0);
    assert.ok(result.files[0].messages.every(m => !m.ignored));
  });
});

// Programmatic API: `checkCode`

describe('Check code', () => {
  const fileClean = path.join(tempDir, 'clean.html');
  const fileDeprecated = path.join(tempDir, 'deprecated.html');

  test('Returns expected result shape', async () => {
    const result = await checkCode([fileClean]);
    assert.ok('validation' in result);
    assert.ok('deprecation' in result);
    assert.ok('countErrors' in result.validation);
    assert.ok('countIssues' in result.deprecation);
  });

  test('Reports no issues for clean HTML', async () => {
    const result = await checkCode([fileClean]);
    assert.strictEqual(result.validation.countErrors, 0);
    assert.strictEqual(result.deprecation.countIssues, 0);
    assert.deepStrictEqual(result.deprecation.files[0].elements, []);
    assert.deepStrictEqual(result.deprecation.files[0].attributes, []);
  });

  test('Detects deprecated `<center>` element', async () => {
    const result = await checkCode([fileDeprecated]);
    assert.ok(result.deprecation.countIssues > 0);
    assert.ok(result.deprecation.files[0].elements.includes('center'));
  });

  test('Accepts pre-read contents Map', async () => {
    const contents = await read([fileClean]);
    const result = await checkCode([fileClean], { contents });
    assert.strictEqual(result.deprecation.countIssues, 0);
  });

  test('Passes ignore list through to validation result', async () => {
    const fileInvalid = path.join(tempDir, 'invalid.html');
    const base = await checkCode([fileInvalid]);
    const ruleIds = [...new Set(base.validation.files[0].messages.map(m => m.ruleId))];

    const result = await checkCode([fileInvalid], { ignore: ruleIds });
    assert.strictEqual(result.validation.countErrors, 0);
    assert.strictEqual(result.validation.countIgnored, base.validation.files[0].messages.length);
  });
});

// Programmatic API: `checkCodeString`

describe('Check code string', () => {
  test('Returns expected result shape', async () => {
    const result = await checkCodeString(HTML_CLEAN);
    assert.ok('validation' in result);
    assert.ok('deprecation' in result);
    assert.ok('countErrors' in result.validation);
    assert.ok('countIssues' in result.deprecation);
  });

  test('Reports no issues for clean HTML', async () => {
    const result = await checkCodeString(HTML_CLEAN);
    assert.strictEqual(result.validation.countErrors, 0);
    assert.strictEqual(result.deprecation.countIssues, 0);
  });

  test('Detects deprecated markup', async () => {
    const result = await checkCodeString(HTML_DEPRECATED);
    assert.ok(result.deprecation.countIssues > 0);
    assert.ok(result.deprecation.files[0].elements.includes('center'));
  });

  test('Locates each occurrence of deprecated markup', async () => {
    const result = await checkCodeString('<!DOCTYPE html>\n<title>T</title>\n<font>A</font>\n<p><font>B</font>\n<img src=x.png alt="" align=left>');
    const file = result.deprecation.files[0];
    assert.deepStrictEqual(file.elements, ['font']);
    assert.deepStrictEqual(file.attributes, ['align']);
    assert.deepStrictEqual(file.locations, {
      elements: [{ name: 'font', line: 3, col: 1 }, { name: 'font', line: 4, col: 4 }],
      attributes: [{ name: 'align', line: 5, col: 23 }],
    });
  });

  test('Counts deprecated markup by name, not by occurrence', async () => {
    const result = await checkCodeString('<font>A</font><font>B</font>');
    assert.strictEqual(result.deprecation.countIssues, 1);
  });

  test('Detects validation errors', async () => {
    const result = await checkCodeString(HTML_INVALID);
    assert.ok(result.validation.countErrors > 0);
  });

  test('Passes multiple presets through to validation', async () => {
    const result = await checkCodeString(HTML_INVALID_A11Y, { preset: ['standard', 'a11y'] });
    const ruleIds = result.validation.files[0].messages.map(m => m.ruleId);
    assert.ok(ruleIds.includes('close-order'));
    assert.ok(ruleIds.includes('empty-heading'));
  });

  test('Passes ignore list through to validation result', async () => {
    const base = await checkCodeString(HTML_INVALID);
    const ruleIds = [...new Set(base.validation.files[0].messages.map(m => m.ruleId))];
    const result = await checkCodeString(HTML_INVALID, { ignore: ruleIds });
    assert.strictEqual(result.validation.countErrors, 0);
    assert.strictEqual(result.validation.countIgnored, base.validation.files[0].messages.length);
  });
});

// Programmatic API: `checkLinks`

describe('Check links', () => {
  test('Returns expected result shape', async () => {
    const result = await checkLinks([path.join(tempDir, 'links_ok.html')]);
    assert.ok('files' in result);
    assert.ok('countBroken' in result);
    assert.ok('countChecked' in result);
    assert.ok(Array.isArray(result.files));
  });

  test('Reports ok for 200 response', async () => {
    const result = await checkLinks([path.join(tempDir, 'links_ok.html')]);
    assert.strictEqual(result.countBroken, 0);
    assert.strictEqual(result.countChecked, 1);
    assert.strictEqual(result.files[0].links[0].ok, true);
    assert.strictEqual(result.files[0].links[0].status, 200);
  });

  test('Reports broken for 404 response', async () => {
    const result = await checkLinks([path.join(tempDir, 'links_broken.html')]);
    assert.strictEqual(result.countBroken, 1);
    assert.strictEqual(result.files[0].links[0].ok, false);
    assert.strictEqual(result.files[0].links[0].status, 404);
  });

  test('Reports broken for 500 response', async () => {
    const result = await checkLinks([path.join(tempDir, 'links_500.html')]);
    assert.strictEqual(result.countBroken, 1);
    assert.strictEqual(result.files[0].links[0].ok, false);
    assert.strictEqual(result.files[0].links[0].status, 500);
  });

  test('Follows redirects and reports final status', async () => {
    const result = await checkLinks([path.join(tempDir, 'links_redirect_perm.html')]);
    assert.strictEqual(result.countBroken, 0);
    assert.strictEqual(result.files[0].links[0].ok, true);
    assert.strictEqual(result.files[0].links[0].status, 200);
  });

  test('Falls back from HEAD to GET on 405', async () => {
    const result = await checkLinks([path.join(tempDir, 'links_head_not_allowed.html')]);
    assert.strictEqual(result.countBroken, 0);
    assert.strictEqual(result.files[0].links[0].ok, true);
    assert.strictEqual(result.files[0].links[0].status, 200);
  });

  test('Sends an Accept header for servers that reject requests without one', async () => {
    const acceptFile = path.join(tempDir, 'links_requires_accept.html');
    fs.writeFileSync(acceptFile,
      `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>T</title></head><body><a href="${testServerBase}/requires-accept">Accept</a></body></html>`);
    const result = await checkLinks([acceptFile]);
    assert.strictEqual(result.countBroken, 0);
    assert.strictEqual(result.files[0].links[0].status, 200);
  });

  test('Identifies itself with name, version, and URL in the User-Agent header', async () => {
    const userAgentFile = path.join(tempDir, 'links_requires_user_agent.html');
    fs.writeFileSync(userAgentFile,
      `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>T</title></head><body><a href="${testServerBase}/requires-user-agent">User agent</a></body></html>`);
    const result = await checkLinks([userAgentFile]);
    assert.strictEqual(result.countBroken, 0);
    assert.strictEqual(result.files[0].links[0].status, 200);
  });

  test('Ignores relative and non-http links', async () => {
    const result = await checkLinks([path.join(tempDir, 'links_none.html')]);
    assert.strictEqual(result.countChecked, 0);
    assert.strictEqual(result.files[0].links.length, 0);
  });

  test('Deduplicates URLs across files', async () => {
    const result = await checkLinks([
      path.join(tempDir, 'links_ok.html'),
      path.join(tempDir, 'links_ok.html'),
    ]);
    assert.strictEqual(result.countChecked, 1);
    assert.strictEqual(result.files.length, 2);
    assert.strictEqual(result.files[0].links[0].url, result.files[1].links[0].url);
  });

  test('Reports mixed results per file', async () => {
    const result = await checkLinks([path.join(tempDir, 'links_mixed.html')]);
    assert.strictEqual(result.files[0].links.length, 2);
    assert.strictEqual(result.files[0].countBroken, 1);
    assert.strictEqual(result.countChecked, 2);
    assert.strictEqual(result.countBroken, 1);
  });

  test('Warns on permanent redirect when warnOnPermanentRedirects is set', async () => {
    const result = await checkLinks(
      [path.join(tempDir, 'links_redirect_perm.html')],
      { warnOnPermanentRedirects: true }
    );
    assert.strictEqual(result.files[0].links[0].warning, 'permanent-redirect');
    assert.strictEqual(result.files[0].links[0].ok, true);
  });

  test('Does not warn on permanent redirect by default', async () => {
    const result = await checkLinks([path.join(tempDir, 'links_redirect_perm.html')]);
    assert.strictEqual(result.files[0].links[0].warning, undefined);
  });

  test('Handles timeout', async () => {
    const slowFile = path.join(tempDir, 'links_slow.html');
    fs.writeFileSync(slowFile,
      `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>T</title></head><body><a href="${testServerBase}/slow">Slow</a></body></html>`);
    const result = await checkLinks([slowFile], { timeout: 100 });
    assert.strictEqual(result.files[0].links[0].error, 'Timeout');
    assert.strictEqual(result.files[0].links[0].ok, false);
    fs.unlinkSync(slowFile);
  });

  test('Accepts pre-read contents Map', async () => {
    const filePath = path.join(tempDir, 'links_ok.html');
    const contents = await read([filePath]);
    const result = await checkLinks([filePath], { contents });
    assert.strictEqual(result.countChecked, 1);
    assert.strictEqual(result.files[0].links[0].ok, true);
  });

  test('Skips URLs matching ignore hostname', async () => {
    const result = await checkLinks([path.join(tempDir, 'links_broken.html')], {
      ignore: ['127.0.0.1'],
    });
    assert.strictEqual(result.countBroken, 0);
    assert.strictEqual(result.countSkipped, 1);
    assert.strictEqual(result.countChecked, 0);
    assert.strictEqual(result.files[0].links[0].skipped, true);
    assert.strictEqual(result.files[0].links[0].ok, true);
  });

  test('Skips URLs matching ignore URL prefix', async () => {
    const result = await checkLinks([path.join(tempDir, 'links_broken.html')], {
      ignore: [`${testServerBase}/not-found`],
    });
    assert.strictEqual(result.countBroken, 0);
    assert.strictEqual(result.countSkipped, 1);
  });

  test('Does not count ignored URLs as broken', async () => {
    const result = await checkLinks([path.join(tempDir, 'links_mixed.html')], {
      ignore: ['127.0.0.1'],
    });
    assert.strictEqual(result.countChecked, 0);
    assert.strictEqual(result.countSkipped, 2);
    assert.strictEqual(result.countBroken, 0);
    assert.strictEqual(result.files[0].countBroken, 0);
  });

  test('Sets `countSkipped` to 0 when no ignore list is given', async () => {
    const result = await checkLinks([path.join(tempDir, 'links_ok.html')]);
    assert.strictEqual(result.countSkipped, 0);
  });

  test('Extracts full URL when apostrophe appears in double-quoted href', async () => {
    const result = await checkLinks([path.join(tempDir, 'links_apostrophe.html')]);
    assert.strictEqual(result.countChecked, 1);
    assert.strictEqual(result.countBroken, 0);
    assert.strictEqual(result.files[0].links[0].ok, true);
  });
});

// Programmatic API: `checkLinksString`

describe('Check links string', () => {
  test('Returns expected result shape', async () => {
    const result = await checkLinksString(`<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>T</title></head><body><a href="${testServerBase}/ok">OK</a></body></html>`);
    assert.ok('files' in result);
    assert.ok('countBroken' in result);
    assert.ok('countChecked' in result);
    assert.ok(Array.isArray(result.files));
  });

  test('Reports ok for 200 response', async () => {
    const result = await checkLinksString(`<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>T</title></head><body><a href="${testServerBase}/ok">OK</a></body></html>`);
    assert.strictEqual(result.countBroken, 0);
    assert.strictEqual(result.countChecked, 1);
    assert.strictEqual(result.files[0].links[0].ok, true);
  });

  test('Reports broken for 404 response', async () => {
    const result = await checkLinksString(`<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>T</title></head><body><a href="${testServerBase}/not-found">Broken</a></body></html>`);
    assert.strictEqual(result.countBroken, 1);
    assert.strictEqual(result.files[0].links[0].ok, false);
  });

  test('Returns an empty result without http/https links', async () => {
    const result = await checkLinksString(HTML_CLEAN);
    assert.strictEqual(result.countBroken, 0);
    assert.strictEqual(result.countChecked, 0);
    assert.strictEqual(result.files[0].links.length, 0);
  });
});

// Programmatic API: URL extraction (attributes and quote styles)

describe('URL extraction', () => {
  const ok = () => `${testServerBase}/ok`;
  const found = async (html) => {
    const r = await checkLinksString(html);
    return { checked: r.countChecked, broken: r.countBroken };
  };

  test('Extracts a double-quoted `href`', async () => {
    assert.deepStrictEqual(await found(`<a href="${ok()}">L</a>`), { checked: 1, broken: 0 });
  });

  test('Extracts a single-quoted `href`', async () => {
    assert.deepStrictEqual(await found(`<a href='${ok()}'>L</a>`), { checked: 1, broken: 0 });
  });

  test('Extracts an unquoted `href`', async () => {
    assert.deepStrictEqual(await found(`<a href=${ok()}>L</a>`), { checked: 1, broken: 0 });
  });

  test('Extracts a double-quoted `src`', async () => {
    assert.deepStrictEqual(await found(`<img src="${ok()}">`), { checked: 1, broken: 0 });
  });

  test('Extracts a single-quoted `src`', async () => {
    assert.deepStrictEqual(await found(`<img src='${ok()}'>`), { checked: 1, broken: 0 });
  });

  test('Extracts an unquoted `src`', async () => {
    assert.deepStrictEqual(await found(`<img src=${ok()}>`), { checked: 1, broken: 0 });
  });

  test('Extracts a double-quoted `action`', async () => {
    assert.deepStrictEqual(await found(`<form action="${ok()}"></form>`), { checked: 1, broken: 0 });
  });

  test('Extracts a single-quoted `action`', async () => {
    assert.deepStrictEqual(await found(`<form action='${ok()}'></form>`), { checked: 1, broken: 0 });
  });

  test('Extracts an unquoted `action`', async () => {
    assert.deepStrictEqual(await found(`<form action=${ok()}></form>`), { checked: 1, broken: 0 });
  });

  test('Extracts a double-quoted `srcset`', async () => {
    assert.deepStrictEqual(await found(`<img srcset="${ok()} 2x">`), { checked: 1, broken: 0 });
  });

  test('Extracts a single-quoted `srcset`', async () => {
    assert.deepStrictEqual(await found(`<img srcset='${ok()} 2x'>`), { checked: 1, broken: 0 });
  });

  test('Extracts an `href` with spaces around `=`', async () => {
    assert.deepStrictEqual(await found(`<a href = "${ok()}">link</a>`), { checked: 1, broken: 0 });
  });

  test('Extracts a `srcset` with spaces around `=`', async () => {
    assert.deepStrictEqual(await found(`<img srcset = "${ok()} 2x">`), { checked: 1, broken: 0 });
  });

  test('Does not check URLs inside HTML comments', async () => {
    assert.deepStrictEqual(await found(`<!-- <a href="${ok()}">ignored</a> -->`), { checked: 0, broken: 0 });
  });

  test('Does not check URLs inside `<script>` body', async () => {
    assert.deepStrictEqual(await found(`<script>var u = "${ok()}";</script>`), { checked: 0, broken: 0 });
  });

  test('Still checks `<script src>`', async () => {
    assert.deepStrictEqual(await found(`<script src="${ok()}"></script>`), { checked: 1, broken: 0 });
  });

  test('Does not check URLs inside `<style>` body', async () => {
    assert.deepStrictEqual(await found(`<style>a::before { content: "${ok()}"; }</style>`), { checked: 0, broken: 0 });
  });

  test('Checks prefixed URL attributes like `xlink:href` and `data-src`', async () => {
    assert.deepStrictEqual(await found(`<svg><a xlink:href="${ok()}">L</a></svg>`), { checked: 1, broken: 0 });
    assert.deepStrictEqual(await found(`<img data-src="${ok()}">`), { checked: 1, broken: 0 });
  });

  test('Ignores URL-looking text inside attribute values', async () => {
    assert.deepStrictEqual(await found(`<a title="href='${ok()}'">L</a>`), { checked: 0, broken: 0 });
  });

  test('Ignores URL-looking text in content', async () => {
    assert.deepStrictEqual(await found(`<p>href="${ok()}"</p>`), { checked: 0, broken: 0 });
  });

  test('Does not treat `<!--` in a `<script>` or `<style>` start tag as a comment', async () => {
    assert.deepStrictEqual(await found(`<script data-x="<!--"></script><a href="${ok()}">L</a><p>--></p>`), { checked: 1, broken: 0 });
    assert.deepStrictEqual(await found(`<style data-x="<!--"></style><a href="${ok()}">L</a><p>--></p>`), { checked: 1, broken: 0 });
  });

  test('Skips `</style>` inside comments and `<script>` bodies when finding the `<style>` closer', async () => {
    const hidden = `${testServerBase}/not-found`;
    assert.deepStrictEqual(await found(`<style><!-- </style> --><!-- </style> -->/* <a href="${hidden}"> */</style><a href="${ok()}">L</a>`), { checked: 1, broken: 0 });
    assert.deepStrictEqual(await found(`<style><!-- </style> --><script>"</style>"</script>/* <a href="${hidden}"> */</style><a href="${ok()}">L</a>`), { checked: 1, broken: 0 });
    assert.deepStrictEqual(await found(`<style><script>"</style>"</script><!-- </style> -->/* <a href="${hidden}"> */</style><a href="${ok()}">L</a>`), { checked: 1, broken: 0 });
  });

  test('Checks URLs after an unclosed `<style>` whose closer candidates are all in comments', async () => {
    assert.deepStrictEqual(await found(`<style><!-- </style> --><a href="${ok()}">L</a>`), { checked: 1, broken: 0 });
  });
});

// Programmatic API: line numbers

describe('Link line numbers', () => {
  test('Reports the line of each link', async () => {
    const result = await checkLinksString(`<!DOCTYPE html>\n<title>T</title>\n<a href="${testServerBase}/ok">OK</a>\n<a href="${testServerBase}/not-found">Broken</a>`);
    const byUrl = Object.fromEntries(result.files[0].links.map(l => [l.url, l.lines]));
    assert.deepStrictEqual(byUrl[`${testServerBase}/ok`], [3]);
    assert.deepStrictEqual(byUrl[`${testServerBase}/not-found`], [4]);
  });

  test('Reports every line a URL appears on', async () => {
    const result = await checkLinksString(`<a href="${testServerBase}/ok">1</a>\n<p>\n<img src="${testServerBase}/ok">`);
    assert.strictEqual(result.files[0].links.length, 1);
    assert.deepStrictEqual(result.files[0].links[0].lines, [1, 3]);
  });

  test('Counts lines inside stripped comments, scripts, and styles', async () => {
    const result = await checkLinksString(`<!--\n\n-->\n<script>\n\n</script>\n<style>\n</style>\n<a href="${testServerBase}/ok">OK</a>`);
    assert.deepStrictEqual(result.files[0].links[0].lines, [9]);
  });

  test('Reports the line of each candidate in a multiline `srcset`', async () => {
    const result = await checkLinksString(`<img\n  srcset="${testServerBase}/ok 1x,\n          ${testServerBase}/not-found 2x">`);
    const byUrl = Object.fromEntries(result.files[0].links.map(l => [l.url, l.lines]));
    assert.deepStrictEqual(byUrl[`${testServerBase}/ok`], [2]);
    assert.deepStrictEqual(byUrl[`${testServerBase}/not-found`], [3]);
  });

  test('Reports sorted, unique lines for a URL in both `srcset` and other attributes', async () => {
    const url = `${testServerBase}/ok`;
    const result = await checkLinksString(`<img srcset="${url} 1x">\n<a href="${url}">L</a>\n<img src="${url}" srcset="${url} 2x">`);
    assert.strictEqual(result.files[0].links.length, 1);
    assert.deepStrictEqual(result.files[0].links[0].lines, [1, 2, 3]);
  });

  test('Reports lines for skipped URLs', async () => {
    const result = await checkLinksString(`<p>\n<a href="${testServerBase}/ok">OK</a>`, { ignore: ['127.0.0.1'] });
    assert.deepStrictEqual(result.files[0].links[0].lines, [2]);
  });
});

// Programmatic API: fragment links

describe('Fragment links', () => {
  const missing = async (html, options) => {
    const r = await checkLinksString(html, options);
    return r.files[0].fragmentsMissing.map(f => f.fragment);
  };

  test('Reports fragment without matching ID (issue #57)', async () => {
    const result = await checkLinksString('<!doctype html>\n<title>Test</title>\n<a href=#foo>Foo</a>\n<a href=#bar>Bar</a\t>\n<p id=foo>\n<p id=baar>');
    assert.deepStrictEqual(result.files[0].fragmentsMissing, [{ fragment: '#bar', lines: [4] }]);
    assert.strictEqual(result.countFragmentsChecked, 2);
    assert.strictEqual(result.countFragmentsMissing, 1);
  });

  test('Does not count missing fragments as broken', async () => {
    const result = await checkLinksString('<a href="#nope">Nope</a>');
    assert.strictEqual(result.countBroken, 0);
    assert.strictEqual(result.files[0].countBroken, 0);
  });

  test('Reports every line a missing fragment appears on', async () => {
    const result = await checkLinksString('<a href="#nope">1</a>\n<a href="#nope">2</a>');
    assert.deepStrictEqual(result.files[0].fragmentsMissing, [{ fragment: '#nope', lines: [1, 2] }]);
  });

  test('Accepts IDs with any quoting', async () => {
    assert.deepStrictEqual(await missing(`<a href="#a">A</a><a href='#b'>B</a><a href=#c>C</a><p id="a"><p id='b'><p id=c>`), []);
  });

  test('Accepts IDs on any element, including SVG', async () => {
    assert.deepStrictEqual(await missing('<a href="#icon">I</a><svg><symbol id="icon"></symbol><use href="#icon"></use></svg>'), []);
  });

  test('Accepts `name` on `a` elements', async () => {
    assert.deepStrictEqual(await missing('<a href="#old">Old</a><a name="old"></a>'), []);
  });

  test('Rejects `name` on other elements', async () => {
    assert.deepStrictEqual(await missing('<a href="#field">Field</a><input name="field">'), ['#field']);
  });

  test('Rejects attributes merely ending in “id”', async () => {
    assert.deepStrictEqual(await missing('<a href="#x">X</a><p data-id="x"><p aria-describedby="x">'), ['#x']);
  });

  test('Matches IDs case-sensitively', async () => {
    assert.deepStrictEqual(await missing('<a href="#Foo">Foo</a><p id="foo">'), ['#Foo']);
  });

  test('Accepts `#` and `#top`', async () => {
    assert.deepStrictEqual(await missing('<a href="#">Top</a><a href="#top">Top</a><a href="#TOP">Top</a>'), []);
  });

  test('Prefers an element with ID `top` over the top of the document', async () => {
    assert.deepStrictEqual(await missing('<a href="#top">Top</a><p id="top">'), []);
  });

  test('Matches percent-encoded fragments', async () => {
    assert.deepStrictEqual(await missing('<a href="#caf%C3%A9">Café</a><p id="café">'), []);
  });

  test('Tolerates malformed percent-encoding', async () => {
    assert.deepStrictEqual(await missing('<a href="#100%">100%</a><p id="100%">'), []);
  });

  test('Ignores text fragments', async () => {
    assert.deepStrictEqual(await missing('<a href="#:~:text=hello">Hello</a>'), []);
  });

  test('Checks the element part of a fragment with a text directive', async () => {
    assert.deepStrictEqual(await missing('<a href="#foo:~:text=hello">Hello</a><p id="foo">'), []);
    assert.deepStrictEqual(await missing('<a href="#bar:~:text=hello">Hello</a><p id="foo">'), ['#bar:~:text=hello']);
  });

  test('Ignores links to other documents', async () => {
    assert.deepStrictEqual(await missing(`<a href="page.html#x">X</a><a href="/#x">X</a><a href="${testServerBase}/ok#x">X</a>`), []);
  });

  test('Skips fragment checks when `base` sets a URL', async () => {
    assert.deepStrictEqual(await missing('<base href="https://example.com/"><a href="#x">X</a>'), []);
  });

  test('Ignores fragments inside comments, scripts, and styles', async () => {
    assert.deepStrictEqual(await missing('<!-- <a href="#x">X</a> --><script>"<a href=\'#y\'>"</script><style>/* href="#z" */</style>'), []);
  });

  test('Ignores IDs inside comments', async () => {
    assert.deepStrictEqual(await missing('<a href="#x">X</a><!-- <p id="x"> -->'), ['#x']);
  });

  test('Handles `>` inside quoted attribute values', async () => {
    assert.deepStrictEqual(await missing('<a title="a > b" href="#x">X</a><p data-note="1 > 0" id="x">'), []);
  });

  test('Handles quotes inside unquoted attribute values', async () => {
    assert.deepStrictEqual(await missing('<a title=Don\'t href=#nope>X</a>'), ['#nope']);
    assert.deepStrictEqual(await missing('<a href=#x>X</a><p title=It\'s id=x>'), []);
  });

  test('Decodes character references in fragments and targets', async () => {
    assert.deepStrictEqual(await missing('<a href="#a&amp;b">X</a><p id="a&b">'), []);
    assert.deepStrictEqual(await missing('<a href="#caf&eacute;">X</a><p id="café">'), []);
    assert.deepStrictEqual(await missing('<a href="#&#x41;">X</a><p id="A">'), []);
    assert.deepStrictEqual(await missing('<a href="#x">X</a><p id="&#120;">'), []);
    assert.deepStrictEqual(await missing('<a href="#old">X</a><a name="&#111;ld"></a>'), []);
  });

  test('Treats a fragment written as a character reference as a fragment link', async () => {
    assert.deepStrictEqual(await missing('<a href="&#35;nope">X</a>'), ['&#35;nope']);
  });

  test('Reports missing fragments as written', async () => {
    const result = await checkLinksString('<p>\n<a href="#a&amp;b">X</a>');
    assert.deepStrictEqual(result.files[0].fragmentsMissing, [{ fragment: '#a&amp;b', lines: [2] }]);
  });

  test('Skips fragments matching an ignore entry', async () => {
    assert.deepStrictEqual(await missing('<a href="#/settings">S</a><a href="#!/home">H</a><a href="#x">X</a>', { ignore: ['#/', '#!'] }), ['#x']);
  });

  test('Skips all fragments with ignore entry `#`', async () => {
    const result = await checkLinksString('<a href="#x">X</a>', { ignore: ['#'] });
    assert.deepStrictEqual(result.files[0].fragmentsMissing, []);
    assert.strictEqual(result.countFragmentsChecked, 0);
  });

  test('Applies fragment ignore entries to encoded fragments', async () => {
    assert.deepStrictEqual(await missing('<a href="&#35;route">R</a>', { ignore: ['#'] }), []);
    assert.deepStrictEqual(await missing('<a href="&#35;/settings">S</a>', { ignore: ['#/'] }), []);
  });

  test('Applies fragment ignore entries as reported', async () => {
    assert.deepStrictEqual(await missing('<a href="#a&amp;b">X</a>', { ignore: ['#a&amp;b'] }), []);
  });

  test('Matches fragment ignore entries case-sensitively', async () => {
    assert.deepStrictEqual(await missing('<a href="#X">X</a>', { ignore: ['#x'] }), ['#X']);
  });

  test('Does not apply fragment ignore entries to URLs', async () => {
    const result = await checkLinksString(`<a href="${testServerBase}/not-found">Broken</a>`, { ignore: ['#'] });
    assert.strictEqual(result.countBroken, 1);
  });
});

// Programmatic API: `minify`

describe('Minify files', () => {
  const fileClean = path.join(tempDir, 'clean.html');

  test('Returns expected result shape', async () => {
    const outPath = path.join(tempDir, 'minify_api_out.html');
    const result = await minify([fileClean], [outPath]);
    assert.ok('files' in result);
    assert.ok('saved' in result);
    assert.ok(Array.isArray(result.files));
    fs.unlinkSync(outPath);
  });

  test('Does not make the output file larger than the input', async () => {
    const outPath = path.join(tempDir, 'minify_size_out.html');
    const result = await minify([fileClean], [outPath]);
    assert.ok(result.files[0].sizeOriginal >= result.files[0].sizeMinified);
    fs.unlinkSync(outPath);
  });

  test('Writes output file', async () => {
    const outPath = path.join(tempDir, 'minify_write_out.html');
    await minify([fileClean], [outPath]);
    assert.ok(fs.existsSync(outPath));
    fs.unlinkSync(outPath);
  });

  test('Reflects the bytes reduced in `saved`', async () => {
    const outPath = path.join(tempDir, 'minify_saved_out.html');
    const result = await minify([fileClean], [outPath]);
    const expected = Math.max(0, result.files[0].sizeOriginal - result.files[0].sizeMinified);
    assert.strictEqual(result.saved, expected);
    fs.unlinkSync(outPath);
  });

  test('Accepts pre-read contents Map', async () => {
    const outPath = path.join(tempDir, 'minify_contents_out.html');
    const contents = await read([fileClean]);
    const result = await minify([fileClean], [outPath], { contents });
    assert.ok(!result.files[0].error);
    fs.unlinkSync(outPath);
  });

  test('Records error for non-existent input file', async () => {
    const missing = path.join(tempDir, 'nonexistent.html');
    const outPath = path.join(tempDir, 'nonexistent_out.html');
    const result = await minify([missing], [outPath]);
    assert.ok(typeof result.files[0].error === 'string');
    assert.ok(!fs.existsSync(outPath));
  });

  test('Collapses whitespace by default with the preset', async () => {
    const filePath = path.join(tempDir, 'whitespace.html');
    const outPath = path.join(tempDir, 'whitespace_preset_out.html');
    const html = '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>Test</title></head><body><p>  Hello   world  </p></body></html>';
    const contents = new Map([[filePath, html]]);
    await minify([filePath], [outPath], { contents });
    const result = fs.readFileSync(outPath, 'utf8');
    assert.ok(!result.includes('  Hello'), 'Expected whitespace to be collapsed by the comprehensive preset');
    fs.unlinkSync(outPath);
  });

  test('Rejects an unknown preset', async () => {
    const outPath = path.join(tempDir, 'minify_unknown_preset_out.html');
    await assert.rejects(() => minify([fileClean], [outPath], { preset: 'nope' }), /Unknown HTML Minifier preset `nope`/);
    assert.ok(!fs.existsSync(outPath));
  });

  test('Preserves whitespace when overriding with `collapseWhitespace: false`', async () => {
    const filePath = path.join(tempDir, 'whitespace.html');
    const outPath = path.join(tempDir, 'whitespace_override_out.html');
    const html = '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>Test</title></head><body><p>  Hello   world  </p></body></html>';
    const contents = new Map([[filePath, html]]);
    await minify([filePath], [outPath], { contents, options: { collapseWhitespace: false } });
    const result = fs.readFileSync(outPath, 'utf8');
    assert.ok(result.includes('  Hello'), 'Expected whitespace to be preserved when collapseWhitespace is overridden to false');
    fs.unlinkSync(outPath);
  });
});

// Programmatic API: `minifyString`

describe('Minify string', () => {
  test('Returns a string', async () => {
    const result = await minifyString(HTML_CLEAN);
    assert.strictEqual(typeof result, 'string');
  });

  test('Does not make the output larger than the input', async () => {
    const result = await minifyString(HTML_CLEAN);
    assert.ok(Buffer.byteLength(result) <= Buffer.byteLength(HTML_CLEAN));
  });

  test('Keeps an escaped character reference in an attribute value', async () => {
    const result = await minifyString('<a href="/?a=1&amp;amp;b=2">x</a>');
    assert.ok(result.includes('href="/?a=1&amp;amp;b=2"'));
  });

  test('Rejects an unknown preset', async () => {
    await assert.rejects(() => minifyString(HTML_CLEAN, { preset: 'nope' }), /Unknown HTML Minifier preset `nope`/);
  });

  test('Accepts a known preset', async () => {
    const result = await minifyString(HTML_CLEAN, { preset: 'conservative' });
    assert.strictEqual(typeof result, 'string');
  });

  test('Accepts a preset name regardless of case', async () => {
    const result = await minifyString('<p>  Hello   world  </p>', { preset: 'COMPREHENSIVE' });
    assert.ok(!result.includes('  Hello'));
  });

  test('Collapses whitespace with default preset', async () => {
    const result = await minifyString('<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>T</title></head><body><p>  Hello   world  </p></body></html>');
    assert.ok(!result.includes('  Hello'));
  });

  test('Respects options override', async () => {
    const loose = '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>T</title></head><body><p>  Hello   world  </p></body></html>';
    const result = await minifyString(loose, { options: { collapseWhitespace: false } });
    assert.ok(result.includes('  Hello'));
  });
});

// Programmatic API: `read`

describe('Read files', () => {
  const fileClean = path.join(tempDir, 'clean.html');

  test('Returns a Map of path to content', async () => {
    const result = await read([fileClean]);
    assert.ok(result instanceof Map);
    assert.ok(result.has(fileClean));
    assert.ok(result.get(fileClean).includes('Yes'));
  });

  test('Skips unreadable files gracefully', async () => {
    const missing = path.join(tempDir, 'nonexistent.html');
    const result = await read([fileClean, missing]);
    assert.ok(result.has(fileClean));
    assert.ok(!result.has(missing));
    assert.strictEqual(result.size, 1);
  });
});

// Programmatic API: `collect`

describe('Collect files', () => {
  test('Collects .html and .htm files', async () => {
    const mixDir = path.join(tempDir, 'mix');
    fs.mkdirSync(mixDir, { recursive: true });
    fs.writeFileSync(path.join(mixDir, 'a.html'), '<p>A</p>');
    fs.writeFileSync(path.join(mixDir, 'b.htm'), '<p>B</p>');
    fs.writeFileSync(path.join(mixDir, 'c.txt'), 'not html');

    const files = await collect(mixDir);
    assert.strictEqual(files.length, 2);
    assert.ok(files.every(f => f.endsWith('.html') || f.endsWith('.htm')));

    fs.rmSync(mixDir, { recursive: true, force: true });
  });

  test('Skips node_modules and .git directories', async () => {
    const skipDir = path.join(tempDir, 'skip');
    fs.mkdirSync(path.join(skipDir, 'node_modules'), { recursive: true });
    fs.mkdirSync(path.join(skipDir, '.git'), { recursive: true });
    fs.writeFileSync(path.join(skipDir, 'page.html'), '<p>Root</p>');
    fs.writeFileSync(path.join(skipDir, 'node_modules', 'dep.html'), '<p>Dep</p>');
    fs.writeFileSync(path.join(skipDir, '.git', 'hook.html'), '<p>Hook</p>');

    const files = await collect(skipDir);
    assert.strictEqual(files.length, 1);
    assert.ok(files[0].endsWith('page.html'));

    fs.rmSync(skipDir, { recursive: true, force: true });
  });

  test('Collects a single file when given a file path directly', async () => {
    const fileClean = path.join(tempDir, 'clean.html');
    const files = await collect(fileClean);
    assert.strictEqual(files.length, 1);
    assert.strictEqual(files[0], fileClean);
  });

  test('Returns empty array for a non-HTML file path', async () => {
    const txtFile = path.join(tempDir, 'readme.txt');
    fs.writeFileSync(txtFile, 'hello');
    const files = await collect(txtFile);
    assert.strictEqual(files.length, 0);
    fs.unlinkSync(txtFile);
  });

  test('Returns empty array for a non-existent path', async () => {
    const files = await collect(path.join(tempDir, 'ghost.html'));
    assert.strictEqual(files.length, 0);
  });

  test('Respects custom extensions', async () => {
    const extDir = path.join(tempDir, 'extensions');
    fs.mkdirSync(extDir, { recursive: true });
    fs.writeFileSync(path.join(extDir, 'page.html'), '<p>A</p>');
    fs.writeFileSync(path.join(extDir, 'page.xhtml'), '<p>B</p>');

    const files = await collect(extDir, new Set(['xhtml']));
    assert.strictEqual(files.length, 1);
    assert.ok(files[0].endsWith('.xhtml'));

    fs.rmSync(extDir, { recursive: true, force: true });
  });

  test('Respects custom excluded directories', async () => {
    const exclDir = path.join(tempDir, 'excluded');
    fs.mkdirSync(path.join(exclDir, 'cache'), { recursive: true });
    fs.writeFileSync(path.join(exclDir, 'page.html'), '<p>Root</p>');
    fs.writeFileSync(path.join(exclDir, 'cache', 'dep.html'), '<p>Cached</p>');

    const files = await collect(exclDir, undefined, new Set(['cache']));
    assert.strictEqual(files.length, 1);
    assert.ok(files[0].endsWith('page.html'));

    fs.rmSync(exclDir, { recursive: true, force: true });
  });

  test('Follows symlinked HTML files whose target is within the scanned root', async () => {
    const symlinkDir = path.join(tempDir, 'symlink_in_root');
    fs.mkdirSync(symlinkDir, { recursive: true });
    fs.writeFileSync(path.join(symlinkDir, 'real.html'), '<p>Real</p>');
    try {
      fs.symlinkSync(path.join(symlinkDir, 'real.html'), path.join(symlinkDir, 'link.html'));
    } catch {
      fs.rmSync(symlinkDir, { recursive: true, force: true });
      return; // Symlinks not supported on this platform/environment
    }
    const files = await collect(symlinkDir);
    assert.ok(files.some(f => f.endsWith('real.html')));
    assert.ok(files.some(f => f.endsWith('link.html')));
    fs.rmSync(symlinkDir, { recursive: true, force: true });
  });

  test('Does not follow symlinked HTML files whose target is outside the scanned root', async () => {
    const outerDir = path.join(tempDir, 'symlink_outer');
    const innerDir = path.join(tempDir, 'symlink_inner');
    fs.mkdirSync(outerDir, { recursive: true });
    fs.mkdirSync(innerDir, { recursive: true });
    fs.writeFileSync(path.join(outerDir, 'outside.html'), '<p>Outside</p>');
    try {
      fs.symlinkSync(path.join(outerDir, 'outside.html'), path.join(innerDir, 'link.html'));
    } catch {
      fs.rmSync(outerDir, { recursive: true, force: true });
      fs.rmSync(innerDir, { recursive: true, force: true });
      return;
    }
    const files = await collect(innerDir);
    assert.strictEqual(files.length, 0);
    fs.rmSync(outerDir, { recursive: true, force: true });
    fs.rmSync(innerDir, { recursive: true, force: true });
  });
});

// Programmatic API: `loadConfig`

describe('Load config', () => {
  test('Returns empty object when no config exists', async () => {
    const configDir = path.join(tempDir, 'noconfig');
    fs.mkdirSync(configDir, { recursive: true });
    const config = await loadConfig(configDir);
    assert.deepStrictEqual(config, {});
    fs.rmdirSync(configDir);
  });

  test('Loads hihtml.config.json', async () => {
    const configDir = path.join(tempDir, 'withconfig');
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(
      path.join(configDir, 'hihtml.config.json'),
      JSON.stringify({ validation: { preset: 'standard' } })
    );
    const config = await loadConfig(configDir);
    assert.strictEqual(config.validation?.preset, 'standard');
    fs.rmSync(configDir, { recursive: true, force: true });
  });

  test('Loads .hihtml.json (former name, still supported)', async () => {
    const configDir = path.join(tempDir, 'withlegacyconfig');
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(
      path.join(configDir, '.hihtml.json'),
      JSON.stringify({ validation: { preset: 'standard' } })
    );
    const config = await loadConfig(configDir);
    assert.strictEqual(config.validation?.preset, 'standard');
    fs.rmSync(configDir, { recursive: true, force: true });
  });

  test('Gives hihtml.config.json precedence over .hihtml.json', async () => {
    const configDir = path.join(tempDir, 'bothfileconfig');
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(path.join(configDir, 'hihtml.config.json'), JSON.stringify({ validation: { preset: 'a11y' } }));
    fs.writeFileSync(path.join(configDir, '.hihtml.json'), JSON.stringify({ validation: { preset: 'standard' } }));
    const config = await loadConfig(configDir);
    assert.strictEqual(config.validation?.preset, 'a11y');
    fs.rmSync(configDir, { recursive: true, force: true });
  });

  test('Loads `hihtml` key from package.json', async () => {
    const configDir = path.join(tempDir, 'pkgconfig');
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(
      path.join(configDir, 'package.json'),
      JSON.stringify({ name: 'test', hihtml: { minification: { preset: 'conservative' } } })
    );
    const config = await loadConfig(configDir);
    assert.strictEqual(config.minification?.preset, 'conservative');
    fs.rmSync(configDir, { recursive: true, force: true });
  });

  test('Throws on malformed .hihtml.json', async () => {
    const configDir = path.join(tempDir, 'badconfig');
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(path.join(configDir, '.hihtml.json'), 'not valid json {');
    await assert.rejects(() => loadConfig(configDir), /Error reading .hihtml.json/);
    fs.rmSync(configDir, { recursive: true, force: true });
  });

  test('Gives .hihtml.json precedence over package.json', async () => {
    const configDir = path.join(tempDir, 'bothconfig');
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(path.join(configDir, '.hihtml.json'), JSON.stringify({ validation: { preset: 'a11y' } }));
    fs.writeFileSync(path.join(configDir, 'package.json'), JSON.stringify({ hihtml: { validation: { preset: 'standard' } } }));
    const config = await loadConfig(configDir);
    assert.strictEqual(config.validation?.preset, 'a11y');
    fs.rmSync(configDir, { recursive: true, force: true });
  });

  test('Loads a standalone settings file when `filePath` is given', async () => {
    const filePath = path.join(tempDir, 'custom-settings.json');
    fs.writeFileSync(filePath, JSON.stringify({ validation: { preset: 'a11y' } }));
    const config = await loadConfig(undefined, filePath);
    assert.strictEqual(config.validation?.preset, 'a11y');
    fs.unlinkSync(filePath);
  });

  test('Reads `hihtml` key from settings file when present', async () => {
    const filePath = path.join(tempDir, 'pkg-style-settings.json');
    fs.writeFileSync(filePath, JSON.stringify({ name: 'my-project', hihtml: { validation: { preset: 'a11y' } } }));
    const config = await loadConfig(undefined, filePath);
    assert.strictEqual(config.validation?.preset, 'a11y');
    fs.unlinkSync(filePath);
  });

  test('Settings file takes precedence over CWD config', async () => {
    const configDir = path.join(tempDir, 'settings-vs-cwd');
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(path.join(configDir, '.hihtml.json'), JSON.stringify({ validation: { preset: 'standard' } }));
    const filePath = path.join(tempDir, 'override-settings.json');
    fs.writeFileSync(filePath, JSON.stringify({ validation: { preset: 'a11y' } }));
    const config = await loadConfig(configDir, filePath);
    assert.strictEqual(config.validation?.preset, 'a11y');
    fs.rmSync(configDir, { recursive: true, force: true });
    fs.unlinkSync(filePath);
  });

  test('Throws when settings file does not exist', async () => {
    const missing = path.join(tempDir, 'nonexistent-settings.json');
    await assert.rejects(() => loadConfig(undefined, missing), /Error reading settings file/);
  });

  test('Throws on invalid `links.timeout` type', async () => {
    const configDir = path.join(tempDir, 'badtype-timeout');
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(path.join(configDir, '.hihtml.json'), JSON.stringify({ links: { timeout: 'ten seconds' } }));
    await assert.rejects(() => loadConfig(configDir), /links\.timeout.*must be a positive number/);
    fs.rmSync(configDir, { recursive: true, force: true });
  });

  test('Throws on non-integer `links.concurrency`', async () => {
    const configDir = path.join(tempDir, 'badtype-concurrency');
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(path.join(configDir, '.hihtml.json'), JSON.stringify({ links: { concurrency: 0 } }));
    await assert.rejects(() => loadConfig(configDir), /links\.concurrency.*must be a positive integer/);
    fs.rmSync(configDir, { recursive: true, force: true });
  });

  test('Throws on invalid `extensions` type', async () => {
    const configDir = path.join(tempDir, 'badtype-extensions');
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(path.join(configDir, '.hihtml.json'), JSON.stringify({ extensions: 'html' }));
    await assert.rejects(() => loadConfig(configDir), /extensions.*must be an array of strings/);
    fs.rmSync(configDir, { recursive: true, force: true });
  });

  test('Accepts an array for `validation.preset`', async () => {
    const configDir = path.join(tempDir, 'array-preset');
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(path.join(configDir, 'hihtml.config.json'), JSON.stringify({ validation: { preset: ['standard', 'a11y'] } }));
    const config = await loadConfig(configDir);
    assert.deepStrictEqual(config.validation?.preset, ['standard', 'a11y']);
    fs.rmSync(configDir, { recursive: true, force: true });
  });

  test('Throws on an empty `validation.preset` array', async () => {
    const configDir = path.join(tempDir, 'empty-preset');
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(path.join(configDir, '.hihtml.json'), JSON.stringify({ validation: { preset: [] } }));
    await assert.rejects(() => loadConfig(configDir), /validation\.preset.*must be a string or a non-empty array of strings/);
    fs.rmSync(configDir, { recursive: true, force: true });
  });

  test('Throws on a `validation.preset` array with non-strings', async () => {
    const configDir = path.join(tempDir, 'mixed-preset');
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(path.join(configDir, '.hihtml.json'), JSON.stringify({ validation: { preset: ['standard', 42] } }));
    await assert.rejects(() => loadConfig(configDir), /validation\.preset.*must be a string or a non-empty array of strings/);
    fs.rmSync(configDir, { recursive: true, force: true });
  });

  test('Throws on invalid `validation.preset` type', async () => {
    const configDir = path.join(tempDir, 'badtype-preset');
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(path.join(configDir, '.hihtml.json'), JSON.stringify({ validation: { preset: 42 } }));
    await assert.rejects(() => loadConfig(configDir), /validation\.preset.*must be a string or a non-empty array of strings/);
    fs.rmSync(configDir, { recursive: true, force: true });
  });
});

// Progress

describe('Progress', () => {
  /** Records what is written, posing as a terminal unless told otherwise */
  function fakeStream({ isTTY = true, columns = 80 } = {}) {
    /** @type {string[]} */
    const chunks = [];
    const stream = Object.assign(new Writable({
      write(chunk, _encoding, callback) { chunks.push(String(chunk)); callback(); },
    }), { isTTY, columns });
    return { stream, raw: () => chunks.join(''), text: () => stripVTControlCharacters(chunks.join('')) };
  }

  test('Shows a bar, the share done, and the count', () => {
    const { stream, text } = fakeStream();
    const progress = makeProgress('Validating', 4, { stream });
    try {
      assert.match(text(), /Validating {2}[━─]{24} {3}0% {2}0\/4$/);
    } finally {
      progress.complete();
    }
  });

  test('Marks completion by symbol, not only by color', () => {
    const clean = fakeStream();
    makeProgress('Validating', 2, { stream: clean.stream }).complete();
    assert.ok(clean.text().endsWith('✔ Validating  2/2\n'));

    const issues = fakeStream();
    makeProgress('Validating', 2, { stream: issues.stream }).complete(true);
    assert.ok(issues.text().endsWith('⚠ Validating  2/2\n'));
  });

  test('Leaves out the bar where the terminal is too narrow', () => {
    const { stream, text } = fakeStream({ columns: 40 });
    makeProgress('Checking links', 4, { stream }).complete();
    assert.doesNotMatch(text(), /[━─]/);
    assert.match(text(), /Checking links {2} {2}0% {2}0\/4/);
  });

  test('Does not wrap the line it redraws', () => {
    // The compact line takes 27 columns
    for (const [columns, expected] of /** @type {const} */ ([[27, '⠋ Checking links    0%  0/4'], [26, '⠋   0%']])) {
      const { stream, text } = fakeStream({ columns });
      const progress = makeProgress('Checking links', 4, { stream });
      try {
        assert.strictEqual(text().replace('\r', ''), expected);
      } finally {
        progress.complete();
      }
    }
  });

  // A handler can’t run during synchronous work, so Ctrl+C would be ignored
  test('Leaves interrupts to the system', () => {
    const before = process.listenerCount('SIGINT');
    const progress = makeProgress('Validating', 1, { stream: fakeStream().stream });
    try {
      assert.strictEqual(process.listenerCount('SIGINT'), before);
    } finally {
      progress.complete();
    }
  });

  test('Writes nothing outside of terminals or without items', () => {
    const piped = fakeStream({ isTTY: false });
    const empty = fakeStream();
    for (const progress of [makeProgress('Reading', 2, { stream: piped.stream }), makeProgress('Reading', 0, { stream: empty.stream })]) {
      progress.tick();
      progress.complete();
    }
    assert.strictEqual(piped.raw() + empty.raw(), '');
  });
});