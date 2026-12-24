import { styleText } from 'node:util';

const FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
const WIDTH_BAR = 24;
const INTERVAL = 80;

const LINE_CLEAR = '\r\u001b[2K';

/**
 * Returns progress controls that animate a bar on STDERR in TTY mode.
 * Call `tick()` per item processed; call `complete(hasIssues)` when done to replace the bar with the outcome.
 * @param {string} label
 * @param {number} total
 * @param {{ leadingNewline?: boolean, stream?: NodeJS.WritableStream & { isTTY?: boolean, columns?: number } }} [opts]
 * @returns {{ tick: () => void, complete: (hasIssues?: boolean) => void }}
 */
export function makeProgress(label, total, { leadingNewline = false, stream = process.stderr } = {}) {
  if (!stream.isTTY || total === 0) return { tick: () => {}, complete: () => {} };

  /** @param {Parameters<typeof styleText>[0]} format @param {string} text */
  const paint = (format, text) => styleText(format, text, { stream });
  // Without color, the rest of the bar needs a lighter line to show
  const rest = paint('dim', '━') === '━' ? '─' : '━';

  let done = 0;
  let frame = 0;
  let lastDraw = 0;

  const draw = () => {
    lastDraw = Date.now();
    const ratio = Math.min(1, done / total);
    const filled = Math.round(ratio * WIDTH_BAR);
    const percent = `${Math.floor(ratio * 100)}%`.padStart(4);
    const count = `${done}/${total}`;
    const spinner = paint('cyan', FRAMES[frame++ % FRAMES.length]);
    // A wrapped line couldn’t be redrawn in place, so the bar goes first, and then label and count
    const columns = stream.columns || 80;
    const widthCompact = `⠋ ${label}  ${percent}  ${count}`.length;
    if (widthCompact > columns) {
      stream.write(`${LINE_CLEAR}${spinner} ${percent}`);
      return;
    }
    const bar = widthCompact + WIDTH_BAR + 1 < columns
      ? `${paint('cyan', '━'.repeat(filled))}${paint('dim', rest.repeat(WIDTH_BAR - filled))} `
      : '';
    stream.write(`${LINE_CLEAR}${spinner} ${paint('bold', label)}  ${bar}${percent}  ${count}`);
  };

  // The cursor stays visible, as restoring it on Ctrl+C takes a `SIGINT` handler, which synchronous work would keep from running
  if (leadingNewline) stream.write('\n');
  draw();
  const timer = setInterval(draw, INTERVAL);

  const tick = () => {
    done++;
    // Drawn on ticks, too, as synchronous work leaves the timer no turn
    if (Date.now() - lastDraw >= INTERVAL) draw();
  };
  const complete = (hasIssues = false) => {
    clearInterval(timer);
    stream.write(`${LINE_CLEAR}${hasIssues ? paint('yellow', '⚠') : paint('green', '✔')} ${label}  ${paint('dim', `${total}/${total}`)}\n`);
  };
  return { tick, complete };
}