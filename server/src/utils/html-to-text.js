/**
 * Plain text version of an email's HTML.
 *
 * Reads the HTML with htmlparser2 (also used by sanitize-html) and walks the
 * tree with an explicit stack, so deeply nested HTML cannot overflow the call
 * stack. The layout follows html-to-text, which this module replaced: capital
 * headings, `text [address]` links, list markers, `> ` quotes and word wrap.
 */

'use strict';

const { parseDocument } = require('htmlparser2');

/** Line length when the caller sets none. */
const DEFAULT_WORDWRAP = 130;

/** Lines in quotes and lists are never wrapped shorter than this. */
const MIN_LINE_LENGTH = 20;

/**
 * Quotes and lists nested deeper than this are no longer indented. Each level
 * would lengthen every line inside it, so the text could grow quadratically.
 */
const MAX_INDENT_DEPTH = 20;

const WHITESPACE = ' \\t\\r\\n\\f\\u200b';
const WORDS = new RegExp(`[^${WHITESPACE}]+`, 'g');
const STARTS_WITH_SPACE = new RegExp(`^[${WHITESPACE}]`);
const ENDS_WITH_SPACE = new RegExp(`[${WHITESPACE}]$`);

/** Block elements and the line breaks before and after them. */
const BLOCKS = {
  article: [1, 1],
  aside: [1, 1],
  blockquote: [2, 2],
  div: [1, 1],
  footer: [1, 1],
  form: [1, 1],
  h1: [3, 2],
  h2: [3, 2],
  h3: [3, 2],
  h4: [2, 2],
  h5: [2, 2],
  h6: [2, 2],
  header: [1, 1],
  main: [1, 1],
  nav: [1, 1],
  p: [2, 2],
  pre: [2, 2],
  section: [1, 1],
  table: [2, 2],
};

/**
 * Text of one open block: finished text plus the lines being filled.
 *
 * @param {number} width Line length.
 * @param {number} leading Line breaks before the block.
 * @param {boolean} pre Keep white space as written.
 * @returns {object} Block state.
 */
const createBlock = (width, leading, pre) => ({
  width,
  leading,
  pre,
  text: '',
  lines: [],
  words: [],
  available: width,
  pendingBreaks: 0,
  pendingSpace: false,
  mayBreak: false,
});

const startLine = (block, count = 1) => {
  block.lines.push(block.words.join(' '));
  for (let i = 1; i < count; i += 1) block.lines.push('');
  block.words = [];
  block.available = block.width;
};

const pushWord = (block, word) => {
  const cost = () => word.length + (block.words.length ? 1 : 0);
  if (block.available <= 0 || (block.words.length && cost() > block.available)) startLine(block);
  block.available -= cost();
  block.words.push(word);
};

/** Adds text to the last word, for example `<b>bo</b>ld`. */
const extendWord = (block, word) => {
  if (block.mayBreak && word.length > block.available) {
    block.mayBreak = false;
    pushWord(block, word);
    return;
  }
  const last = block.words.pop();
  if (last !== undefined) block.available += last.length + (block.words.length ? 1 : 0);
  pushWord(block, (last || '') + word);
};

const blockText = (block) =>
  block.lines.length || block.words.length
    ? `${block.text}${[...block.lines, block.words.join(' ')].join('\n')}`
    : block.text;

/** Adds a finished block to the block around it. */
const appendBlock = (parent, text, leading, trailing) => {
  const before = blockText(parent);
  const breaks = Math.max(parent.pendingBreaks, leading);
  parent.lines = [];
  parent.words = [];
  parent.available = parent.width;
  if (before) {
    parent.text = `${before}${'\n'.repeat(breaks)}${text}`;
  } else {
    parent.text = text;
    parent.leading = breaks;
  }
  parent.pendingBreaks = trailing;
};

/**
 * Capital letters for headings. Mustache tags stay as written: their names are
 * case-sensitive, so `{{ NAME }}` would render as an empty string.
 *
 * @param {string} text Text of a heading.
 * @returns {string}
 */
const toHeadingCase = (text) => {
  let result = '';
  let position = 0;
  while (position < text.length) {
    const open = text.indexOf('{{', position);
    const close = open < 0 ? -1 : text.indexOf('}}', open + 2);
    if (close < 0) break;
    result += text.slice(position, open).toUpperCase() + text.slice(open, close + 2);
    position = close + 2;
  }
  return result + text.slice(position).toUpperCase();
};

/** Bijective base 26: 1 is a, 27 is aa. */
const toLetters = (number) => {
  let rest = number;
  let result = '';
  while (rest > 0) {
    rest -= 1;
    result = String.fromCharCode(97 + (rest % 26)) + result;
    rest = Math.floor(rest / 26);
  }
  return result;
};

const ROMAN = [
  [1000, 'm'],
  [900, 'cm'],
  [500, 'd'],
  [400, 'cd'],
  [100, 'c'],
  [90, 'xc'],
  [50, 'l'],
  [40, 'xl'],
  [10, 'x'],
  [9, 'ix'],
  [5, 'v'],
  [4, 'iv'],
  [1, 'i'],
];

const toRoman = (number) => {
  let rest = number;
  let result = '';
  for (const [value, letters] of ROMAN) {
    while (rest >= value) {
      result += letters;
      rest -= value;
    }
  }
  return result;
};

/**
 * Number of an ordered list item in the style of the list's `type`. Numbers
 * the style cannot show (zero, negative, Roman from 4000) stay decimal.
 */
const listNumber = (number, type) => {
  if (number >= 1 && /^a$/i.test(type)) {
    return type === 'A' ? toLetters(number).toUpperCase() : toLetters(number);
  }
  if (number >= 1 && number < 4000 && /^i$/i.test(type)) {
    return type === 'I' ? toRoman(number).toUpperCase() : toRoman(number);
  }
  return String(number);
};

/** Marker of each list child; anything but `<li>` has none. */
const listItems = (list) => {
  const nested = list.parent?.name === 'li';
  const start = Number.parseInt(list.attribs.start, 10);
  let number = Number.isSafeInteger(start) ? start : 1;
  return list.children
    .filter((child) => child.type === 'tag' || (child.type === 'text' && child.data.trim()))
    .map((node) => {
      if (node.name !== 'li') return { node, marker: '' };
      const marker = list.name === 'ul' ? ' * ' : ` ${listNumber(number, list.attribs.type)}. `;
      number += 1;
      return { node, marker: nested ? marker.trimStart() : marker };
    });
};

/** Outermost `<body>` elements, or the whole document when there is none. */
const findBodies = (document) => {
  const bodies = [];
  const queue = [...document.children].reverse();
  while (queue.length) {
    const node = queue.pop();
    if (node.type !== 'tag') continue;
    if (node.name === 'body') bodies.push(node);
    else for (let i = node.children.length - 1; i >= 0; i -= 1) queue.push(node.children[i]);
  }
  return bodies.length ? bodies : document.children;
};

/**
 * Converts HTML to plain text.
 *
 * Scripts, styles and comments are left out. Mustache tags are kept as written,
 * so the result can be rendered with the same data as the HTML.
 *
 * @param {string} html HTML document or fragment; anything else gives ''.
 * @param {{wordwrap?: number}} [options] Line length (default 130).
 * @returns {string}
 */
const htmlToText = (html, { wordwrap = DEFAULT_WORDWRAP } = {}) => {
  if (!html || typeof html !== 'string') return '';

  let block = createBlock(wordwrap, 1, false);
  let headings = 0;
  let indents = 0;
  // Counts printed text, so a link knows whether it has any.
  let printed = 0;

  const addText = (value, { heading = headings > 0 } = {}) => {
    if (!value) return;
    if (block.pre) {
      block.text += value;
      if (value.trim()) printed += 1;
      return;
    }
    const words = (heading ? toHeadingCase(value) : value).match(WORDS);
    if (!words) {
      if (!block.pendingBreaks) block.pendingSpace = true;
      return;
    }
    if (block.pendingBreaks) startLine(block, block.pendingBreaks);
    block.pendingBreaks = 0;
    const separate = block.pendingSpace || STARTS_WITH_SPACE.test(value);
    words.forEach((word, index) => (index || separate ? pushWord : extendWord)(block, word));
    block.pendingSpace = ENDS_WITH_SPACE.test(value);
    printed += 1;
  };

  // Steps still to do, last one first: a node to print or a function to call.
  const steps = [];
  const visit = (nodes) => {
    for (let i = nodes.length - 1; i >= 0; i -= 1) steps.push(nodes[i]);
  };

  /** Opens a block, prints the nodes and adds the result to the outer block. */
  const visitBlock = (nodes, { leading, trailing, reserved = 0, pre = false, finish }) => {
    const parent = block;
    steps.push(() => {
      const inner = block;
      const text = blockText(inner);
      block = parent;
      appendBlock(
        parent,
        finish ? finish(text) : text,
        inner.leading,
        Math.max(inner.pendingBreaks, trailing)
      );
    });
    visit(nodes);
    const width = reserved ? Math.max(MIN_LINE_LENGTH, parent.width - reserved) : parent.width;
    block = createBlock(width, leading, parent.pre || pre);
  };

  const visitQuote = (node, leading, trailing) => {
    indents += 1;
    const indent = indents <= MAX_INDENT_DEPTH;
    visitBlock(node.children, {
      leading,
      trailing,
      reserved: indent ? 2 : 0,
      finish: (text) => {
        indents -= 1;
        if (!indent) return text;
        const lines = text.split('\n');
        const first = Math.max(lines.findIndex(Boolean), 0);
        const last = lines.findLastIndex(Boolean);
        return lines
          .slice(first, Math.max(last, first) + 1)
          .map((line) => `> ${line}`)
          .join('\n');
      },
    });
  };

  const visitList = (node) => {
    const items = listItems(node);
    if (!items.length) return;
    const breaks = node.parent?.name === 'li' ? 1 : 2;
    const markerLength = items.reduce((length, { marker }) => Math.max(length, marker.length), 0);
    indents += 1;
    const indent = indents <= MAX_INDENT_DEPTH ? ' '.repeat(markerLength) : '';

    const parent = block;
    const list = createBlock(parent.width, breaks, parent.pre);
    steps.push(() => {
      indents -= 1;
      block = parent;
      const text = blockText(list);
      if (text) appendBlock(parent, text, list.leading, breaks);
    });
    for (let i = items.length - 1; i >= 0; i -= 1) {
      const { node: item, marker } = items[i];
      steps.push(() => {
        block = list;
        visitBlock([item], {
          leading: 1,
          trailing: 1,
          reserved: markerLength,
          finish: (text) =>
            marker.padEnd(markerLength) + (indent ? text.replace(/\n/g, `\n${indent}`) : text),
        });
      });
    }
  };

  const visitLink = (node) => {
    const address = (node.attribs.href || '').replace(/^mailto:/i, '');
    if (address && !address.startsWith('#')) {
      const before = printed;
      steps.push(() => {
        addText(printed > before ? ` [${address}]` : address, { heading: false });
      });
    }
    visit(node.children);
  };

  const visitImage = ({ attribs: { alt = '', src = '' } }) => {
    const address = src && (alt ? ` [${src}]` : `[${src}]`);
    addText(`${alt}${address}`, { heading: false });
  };

  const visitElement = (node) => {
    switch (node.name) {
      case 'a':
        visitLink(node);
        return;
      case 'br':
        if (block.pre) block.text += '\n';
        else startLine(block);
        return;
      case 'hr':
        visitBlock([{ type: 'text', data: '-'.repeat(wordwrap) }], { leading: 2, trailing: 2 });
        return;
      case 'img':
        visitImage(node);
        return;
      case 'ol':
      case 'ul':
        visitList(node);
        return;
      case 'wbr':
        block.mayBreak = true;
        return;
      default:
    }
    if (!Object.hasOwn(BLOCKS, node.name)) {
      visit(node.children);
      return;
    }
    const [leading, trailing] = BLOCKS[node.name];
    if (node.name === 'blockquote') {
      visitQuote(node, leading, trailing);
      return;
    }
    const heading = /^h[1-6]$/.test(node.name);
    if (heading) headings += 1;
    visitBlock(node.children, {
      leading,
      trailing,
      pre: node.name === 'pre',
      finish: (text) => {
        if (heading) headings -= 1;
        return text;
      },
    });
  };

  visit(findBodies(parseDocument(html)));
  while (steps.length) {
    const step = steps.pop();
    if (typeof step === 'function') step();
    else if (step.type === 'text') addText(step.data);
    else if (step.type === 'tag') visitElement(step);
  }
  return blockText(block);
};

module.exports = { htmlToText };
