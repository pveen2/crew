// node --test: what the export window lets in (design-export.cjs): the one page being drawn and
// the data: files inside it. No other file of this Mac, no sub-frames, no network.

const assert = require('node:assert/strict');
const { describe, it } = require('node:test');
const { exportRequestAllowed } = require('./design-export.cjs');

const PAGE = 'file:///var/folders/x/T/crew-design-export-abc/0b6c.html';

describe('Design export requests', () => {
  it('loads only the page being drawn, and only data: files in it', () => {
    assert.ok(exportRequestAllowed({ url: PAGE, resourceType: 'mainFrame' }, PAGE));
    assert.ok(exportRequestAllowed({ url: 'data:image/png;base64,AAAA', resourceType: 'image' }, PAGE));
    assert.ok(exportRequestAllowed({ url: 'data:font/woff2;base64,AAAA', resourceType: 'font' }, PAGE));
    // A meta refresh or link to a local file, or the page again once loaded.
    assert.ok(!exportRequestAllowed({ url: 'file:///etc/hosts', resourceType: 'mainFrame' }, PAGE));
    assert.ok(!exportRequestAllowed({ url: PAGE, resourceType: 'mainFrame' }, null));
    // Sub-frames of anything, even a data: page, and local files as images or styles.
    for (const resourceType of ['subFrame', 'object']) {
      assert.ok(!exportRequestAllowed({ url: 'file:///etc/hosts', resourceType }, PAGE));
      assert.ok(!exportRequestAllowed({ url: 'data:text/html,x', resourceType }, PAGE));
    }
    assert.ok(!exportRequestAllowed({ url: 'file:///Users/me/secret.png', resourceType: 'image' }, PAGE));
    assert.ok(!exportRequestAllowed({ url: PAGE, resourceType: 'image' }, PAGE));
    assert.ok(!exportRequestAllowed({ url: 'https://example.com/a.png', resourceType: 'image' }, PAGE));
  });
});
