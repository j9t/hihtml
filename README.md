# hihtml, the HTML Processing Supertool

[![npm version](https://img.shields.io/npm/v/hihtml.svg)](https://www.npmjs.com/package/hihtml) [![Test status](https://github.com/j9t/hihtml/workflows/Tests/badge.svg)](https://github.com/j9t/hihtml/actions) [![Socket](https://badge.socket.dev/npm/package/hihtml)](https://socket.dev/npm/package/hihtml) <!-- [![GitHub Sponsors](https://badgen.net/static/Support/Open%20Source/cyan)](https://github.com/sponsors/j9t) --> [![Releases limited in December—consider supporting the maintainer](https://badgen.net/static/Releases%20limited%20in%20December/Maintainer%20is%20underfunded/red)](https://github.com/sponsors/j9t)

hihtml—“high-quality HTML”—bundles several key HTML tools into one, making HTML validation and semantics control, link checking, and minification as easy as it gets: [HTML-validate](https://html-validate.org/) for validation, [ObsoHTML](https://github.com/j9t/obsohtml) for deprecated markup detection, Node’s built-in `http`/`https` for link checking, and [HTML Minifier (HM)](https://github.com/j9t/html-minifier) for minification. hihtml provides a CLI and a programmatic API, and comes with strong defaults but is still highly configurable.

## Usage

### 1. CLI

#### Installation

Consider using hihtml via npx:

```shell
npx hihtml
```

#### Execution

Without options, hihtml validates HTML files and checks for deprecated markup in the current directory. A directory (or file) can be passed as an argument—`npx hihtml src`—to check somewhere else. Use flags to control behavior:

| Flag | Description |
|---|---|
| `--check-code`, `-c` | Check HTML code: validate and check for deprecated markup (default) |
| `--check-links`, `-l` | Check all external http/https URLs for broken references, and same-document fragment links (`#…`) for missing targets |
| `--minify`, `-m` | Minify HTML files in-place, or to `--output` |
| `--all`, `-a` | Check HTML code and links, then minify if there are no validation errors (built-in conformance gate—different from using all individual flags together) |
| `--input <dir>`, `-i <dir>` | Input directory (alternative to the positional argument; default: current directory) |
| `--output <dir>`, `-o <dir>` | Output directory for minification |
| `--settings <file>`, `-s <file>` | Load configuration from a specific JSON file (overrides CWD config lookup) |
| `--quiet`, `-q` | Suppress output when no issues are found |
| `--report [file]`, `-r [file]` | Save a JSON report (default: hihtml-report.json) |
| `--version`, `-v` | Show version number |
| `--help`, `-h` | Show help |

##### Example Commands

Check the current directory:

```shell
npx hihtml
```

Check a specific folder:

```shell
npx hihtml path/to/project
```

Check all external http/https URLs in the current directory:

```shell
npx hihtml -l
```

Check markup and links together:

```shell
npx hihtml -c -l
```

Minify HTML files in-place (prompts for confirmation):

```shell
npx hihtml -m
```

Minify into a separate output directory:

```shell
npx hihtml -m -i src -o dist
```

Check, then minify only if validation passes:

```shell
npx hihtml -a
```

Use a specific settings file:

```shell
npx hihtml -s ~/my-hihtml.json
npx hihtml -a -i /path/to/site -s ~/my-hihtml.json
```

Save a JSON report:

```shell
npx hihtml -r
npx hihtml -r results.json
npx hihtml src -r
```

(Because `--report` takes an optional value, it claims whatever token follows it—so the directory goes before `-r`, not after it.)

Run quietly (no output when clean, useful in CI):

```shell
npx hihtml -q
npx hihtml -q -l
npx hihtml -q -a -i src -o dist
```

### 2. Programmatic Use

Install hihtml in your project, e.g., via `npm i -D hihtml`, then import and use what you need:

```js
import { checkCode, checkCodeString, checkLinks, checkLinksString, minify, minifyString, collect } from 'hihtml';

const files = await collect('./src');

const checks = await checkCode(files);
// { validation: { files, countErrors, countWarnings, countIgnored }, deprecation: { files, countIssues } }

const links = await checkLinks(files);
// { files: [{ path, links: [{ url, lines, status, ok, skipped?, warning?, error? }], fragmentsMissing: [{ fragment, lines }], countBroken }], countBroken, countChecked, countSkipped, countFragmentsChecked, countFragmentsMissing, countFileErrors }

const minification = await minify(files, files); // in-place
// { files: [{ path, sizeOriginal, sizeMinified }], saved }

// String variants—same result types, no file I/O
const minified = await minifyString('<p>Hello  world</p>');
const codeGate = await checkCodeString('<p><div>Nope</div></p>');
const linksCleaned = await checkLinksString('<a href=https://example.com/>Example</a>');
```

#### `collect(dir, extensions?, excludedDirs?)`

Recursively collects HTML files from `dir`. Returns `Promise<string[]>`.

* `extensions`: `Set<string>` of file extensions without dots (default: `html`, `htm`, `shtml`, `shtm`)
* `excludedDirs`: `Set<string>` of directory names to skip (default: `node_modules`, `.git`)

Symlinked files whose target resolves within the scanned root are followed; symlinks pointing outside the root or to directories are skipped.

#### `checkCode(filePaths, options?)`

Validates HTML files and checks for deprecated markup. Returns `Promise<ResultCode>` with `validation` (HTML-validate result) and `deprecation` (ObsoHTML result) properties.

* `options.preset`: HTML-validate preset name, or an array of names to combine (default: `'standard'`)
* `options.ignore`: List of [HTML-validate rule IDs](https://html-validate.org/rules/index.html) to suppress (default: `[]`)

#### `checkCodeString(content, options?)`

Validates an HTML string and checks for deprecated markup. Returns `Promise<ResultCode>`—same shape as `checkCode`. Useful in content-pipeline contexts (Eleventy transforms, middleware, SSR) where HTML is available as a string rather than a file.

* `options.preset`: HTML-validate preset name, or an array of names to combine (default: `'standard'`)
* `options.ignore`: List of HTML-validate rule IDs to suppress (default: `[]`)

Note: `result.validation.files[0].path` and `result.deprecation.files[0].path` will be `'(string input)'`, not a real file path.

#### `checkLinks(filePaths, options?)`

Checks all external http/https URLs (`href`, `src`, `srcset`, `action` attributes) found in the given HTML files, as well as whether same-document fragment links (`href="#…"`) have a target. Each unique URL is checked once; results are mapped back to every file it appears in, with the lines it appears on. Returns `Promise<ResultLinks>`.

* `options.timeout`: Request timeout in milliseconds (default: `10000`)
* `options.concurrency`: Maximum concurrent requests (default: `8`)
* `options.warnOnPermanentRedirects`: Warn on 301/308 permanent redirects (default: `false`)
* `options.ignore`: List of hostnames, URL prefixes, or fragment prefixes (starting with `#`) to skip (default: `[]`)
* `options.onStart`: Called once with the total number of URLs to check
* `options.onProgress`: Called after each URL is checked

Links are checked via HEAD request, falling back to GET on 405. 4xx and 5xx responses are reported as broken. Skipped URLs (from the ignore list) appear in results with `skipped: true` and are never counted as broken.

Fragment links without an element of that `id` (or an `a` element of that `name`) are listed in `fragmentsMissing` and reported as warnings—they’re not counted as broken and don’t affect the exit code, as scripts may add targets at runtime. `#`, `#top`, and text fragments (`#:~:text=…`) are accepted, fragments are matched case-sensitively and percent-decoded, and documents with a `base` URL are skipped (their fragments point elsewhere). To skip fragments, e.g., for client-side routes, add fragment prefixes to the ignore list, like `"#/"`. `"#"` turns fragment checking off.

#### `checkLinksString(content, options?)`

Checks all external http/https URLs and same-document fragment links found in an HTML string. Returns `Promise<ResultLinks>`—same shape as `checkLinks`. Useful when HTML is available as a string rather than a file, e.g., to check links in a fetched document or API response.

* `options.timeout`: Request timeout in milliseconds (default: `10000`)
* `options.concurrency`: Maximum concurrent requests (default: `8`)
* `options.warnOnPermanentRedirects`: Warn on 301/308 permanent redirects (default: `false`)
* `options.ignore`: List of hostnames, URL prefixes, or fragment prefixes (starting with `#`) to skip (default: `[]`)
* `options.onStart`: Called once with the total number of URLs to check
* `options.onProgress`: Called after each URL is checked

Note: `result.files[0].path` will be `'(string input)'`, not a real file path. `result.countFileErrors` will always be `0`.

#### `minify(filePaths, outputPaths, options?)`

Minifies HTML files using HTML Minifier. Returns `Promise<ResultMinification>`.

* `outputPaths`: Parallel array of output paths; pass the same value as `filePaths` for in-place minification
* `options.preset`: HM preset name (default: `'comprehensive'`)
* `options.options`: Additional HM options to merge with the preset

#### `minifyString(content, options?)`

Minifies an HTML string using HTML Minifier. Returns `Promise<string>`. Useful in content-pipeline contexts (Eleventy transforms, middleware, SSR) where HTML is available as a string rather than a file.

* `options.preset`: HM preset name (default: `'comprehensive'`)
* `options.options`: Additional HM options to merge with the preset

#### `loadConfig(cwd?, filePath?)`

Loads hihtml configuration. When `filePath` is given, only that file is read (no CWD fallback); if it contains a `"hihtml"` key that value is used, otherwise the root object is used. Without `filePath`, reads hihtml.config.json or the `"hihtml"` key in package.json from `cwd`. Returns `Promise<HihtmlConfig>`.

## Configuration

Create a hihtml.config.json file in your project root, or add a `"hihtml"` key to package.json. Both use the same format (here showing hihtml’s defaults):

```json
{
  "extensions": ["html", "htm", "shtml", "shtm"],
  "ignore": ["node_modules", ".git"],
  "validation": {
    "preset": "standard",
    "ignore": []
  },
  "links": {
    "timeout": 10000,
    "concurrency": 8,
    "warnOnPermanentRedirects": false,
    "ignore": []
  },
  "minification": {
    "preset": "comprehensive"
  }
}
```

hihtml.config.json takes precedence over package.json when both are present.

`validation.preset` takes one [HTML-validate preset](https://html-validate.org/rules/presets.html) or an array of presets to combine, like `["standard", "a11y"]`.

## Exit Codes

| Code | Meaning |
|---|---|
| `0` | No issues found (ObsoHTML warnings on deprecated markup are informational) |
| `1` | Validation errors, broken links, or minification errors found—or an input hihtml can’t work with, like a path that isn’t there, a `--report` value that isn’t a `.json` filename, or an unusable setting |
| `2` | A run that failed on its own, like a checker that couldn’t be loaded |

## FAQ

### How Do I Only Run Select Checks?

Use the individual flags (`-c`, `-l`, `-m`) instead of `--all`/`-a`. Each flag only exits `1` for issues within its own scope, so you control exactly what affects the exit code. To suppress specific HTML-validate rule IDs without disabling validation entirely, use `validation.ignore` in your configuration. To suppress specific broken links or fragment warnings without skipping link checking altogether, use `links.ignore`.

### Can hihtml Check Accessibility?

Partly: HTML-validate comes with an `a11y` preset of accessibility rules, including several [WCAG techniques](https://www.w3.org/WAI/WCAG22/Techniques/#html). Combine it with standard validation via `"validation": { "preset": ["standard", "a11y"] }`, and suppress individual rules via `validation.ignore`. These checks only look at HTML—they’re neither a substitute for testing rendered pages with tools like [axe](https://github.com/dequelabs/axe-core) and [Pa11y](https://pa11y.org/), nor for manual testing.

### Can hihtml Format HTML?

No, but it can clean up HTML while keeping its formatting. Formatters like [Prettier](https://prettier.io/) don’t preserve omitted optional tags or unquoted attribute values, so for code that stays readable, run HTML Minifier without whitespace collapsing and without CSS, JavaScript, and SVG minification:

```json
{
  "minification": {
    "options": {
      "collapseWhitespace": false,
      "minifyCSS": false,
      "minifyJS": false,
      "minifySVG": false
    }
  }
}
```

This overrides some options set with HM’s `comprehensive` preset. The result keeps indentation and line breaks while still removing optional tags, attribute quotes, comments, and redundant attributes (see [HM’s options](https://github.com/j9t/html-minifier#options-quick-reference) to fine-tune). Keep a copy of the originals, or use `--output`, as `--minify` works in-place.

### Where Do I Report Issues?

If in doubt or in a hurry, [report issues here](https://github.com/j9t/hihtml/issues). Otherwise, if the issue is related to HTML-validate, [report it with HTML-validate](https://gitlab.com/html-validate/html-validate/-/work_items/new?type=Issue&initialCreationContext=list-route). If the issue is related to ObsoHTML, [report it with ObsoHTML](https://github.com/j9t/obsohtml/issues). For HTML Minifier issues, [report them with HM](https://github.com/j9t/html-minifier/issues). All projects are maintained and monitored and should respond promptly. Thank you!

### What Does ObsoHTML Do Here When HTML-validate Already Reports on Deprecated Markup?

At the moment, ObsoHTML catches some elements and attributes that HTML-validate doesn’t. Once HTML-validate covers everything ObsoHTML covers, ObsoHTML is going to be removed from hihtml. Note that ObsoHTML is purely informational—it doesn’t prevent minification when used with the `--all`/`-a` flag.

***

You might like some of my other work:

* Optimization tools: hihtml · [HTML Minifier](https://github.com/j9t/html-minifier) · [CSS Dedup](https://github.com/j9t/css-dedup) · [Image Guard](https://github.com/j9t/image-guard) · [more](https://github.com/j9t?tab=repositories)
* Defense tools: [AWAGAM TLD, Domain, and URL Blocker](https://iadefensa.com/solutions/awagam-chromium/) · [Middleman Alerter](https://iadefensa.com/solutions/middleman-alerter-chromium/) · [New Tab Traffic Randomizer](https://iadefensa.com/solutions/new-tab-traffic-randomizer-chromium/) · [Searcher](https://iadefensa.com/solutions/searcher-chromium/) · [more](https://iadefensa.com/solutions/)
* Resources for quality web development: [Articles](https://meiert.com/topics/development/) · [Books](https://meiert.com/topics/books/) · [News](https://dxsrc.org/) · [Terminology](https://webglossary.info/)