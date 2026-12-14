const { readFileSync } = require('node:fs');
const { createHash } = require('node:crypto');
const { Terminal } = require('../../frontend/node_modules/@xterm/xterm');

function snapshot(term, title) {
  const buffer = term.buffer.active;
  const rows = [];
  const style = createHash('sha256');
  for (let index = buffer.viewportY; index < buffer.viewportY + term.rows; index++) {
    const line = buffer.getLine(index);
    rows.push(line.translateToString(false));
    for (let col = 0; col < term.cols; col++) {
      const cell = line.getCell(col);
      style.update(JSON.stringify([cell.getWidth(), cell.getFgColorMode(), cell.getFgColor(),
        cell.getBgColorMode(), cell.getBgColor(), cell.isBold(), cell.isItalic(), cell.isDim(),
        cell.isUnderline(), cell.isInverse(), cell.isInvisible(), cell.isStrikethrough()]));
    }
  }
  return { rows, title, style: style.digest('hex'), modes: term.modes,
    cursor: [buffer.cursorX, buffer.cursorY], viewport: buffer.viewportY };
}

async function render({ frames, cols, rows }) {
  const term = new Terminal({ cols, rows, allowProposedApi: true });
  let title = '';
  term.onTitleChange(value => { title = value; });
  const screens = [];
  for (const [direction, kind, data] of frames) {
    if (direction === 'recv') {
      if (kind !== 'text' || typeof data !== 'string') throw new Error('unknown PTY output');
      await new Promise(resolve => term.write(data, resolve));
    } else if (direction === 'send') {
      screens.push(snapshot(term, title));
      if (kind === 'resize' && data.json.cols > 0 && data.json.rows > 0) {
        term.resize(data.json.cols, data.json.rows);
      }
    } else throw new Error('unknown direction');
  }
  screens.push(snapshot(term, title));
  term.dispose();
  return screens;
}

Promise.all(JSON.parse(readFileSync(0, 'utf8')).map(render)).then(result => {
  process.stdout.write(JSON.stringify(result));
});
