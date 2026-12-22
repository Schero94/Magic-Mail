const test = require('node:test');
const assert = require('node:assert/strict');
const Mustache = require('mustache');

const { htmlToText } = require('../server/src/utils/html-to-text');
const golden = require('./fixtures/html-to-text.json');

for (const { name, html, text } of golden) {
  test(`same text as html-to-text 10.0.1: ${name}`, () => {
    assert.equal(htmlToText(html), text);
  });
}

test('headings keep Mustache tags as written, so personal data is not lost', () => {
  const text = htmlToText('<h1>Hello {{ user.name }}, order {{{number}}}</h1><h2>open {{ tag</h2>');
  assert.equal(text, 'HELLO {{ user.name }}, ORDER {{{number}}}\n\n\nOPEN {{ TAG');
  const heading = htmlToText('<h1>Hello {{ user.name }}</h1>');
  assert.equal(Mustache.render(heading, { user: { name: 'Ana' } }), 'HELLO Ana');
});

test('a linked image and a link in preformatted text keep the address readable', () => {
  assert.equal(
    htmlToText('<a href="https://shop.test"><img src="https://shop.test/logo.png" alt="Shop"></a>'),
    'Shop [https://shop.test/logo.png] [https://shop.test]'
  );
  assert.equal(
    htmlToText('<pre>see <a href="https://shop.test">here</a></pre>'),
    'see here [https://shop.test]'
  );
});

test('anything but a non-empty string gives an empty text', () => {
  for (const value of [undefined, null, '', 42, {}]) assert.equal(htmlToText(value), '');
});

test('deeply nested HTML neither overflows the stack nor blows up the text', () => {
  // Up to 20 levels are indented, so the text grows linearly with the depth.
  const depth = 20000;
  const limit = depth * 130;
  for (const tag of ['b', 'div', 'blockquote', 'h1', 'a href="https://x.test"']) {
    const text = htmlToText(`${`<${tag}>x `.repeat(depth)}end`);
    assert.match(text, /end/i, tag);
    assert.ok(text.length < limit, `${tag}: ${text.length} characters`);
  }
  const list = htmlToText(`${'<ul><li>x '.repeat(depth)}end`);
  assert.match(list, /end/);
  assert.ok(list.length < limit, `list: ${list.length} characters`);
});
