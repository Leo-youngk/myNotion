import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { computeComposerHeight, computeComposerMaxHeight, computeScrollMask } from './composerMetrics';

describe('computeComposerMaxHeight', () => {
  it('gives blank Muse stage generous auto-grow ceiling on tall phones and desktop', () => {
    const proMax = computeComposerMaxHeight({
      viewportHeight: 956,
      isBlank: true,
      isExpandedSheet: false,
      isKeyboardOpen: false,
      compact: false,
    });
    assert.equal(proMax, 280);

    const activeThread = computeComposerMaxHeight({
      viewportHeight: 956,
      isBlank: false,
      isExpandedSheet: false,
      isKeyboardOpen: false,
      compact: false,
    });
    assert.equal(activeThread, 220);
  });

  it('caps height safely when software keyboard shrinks visual viewport', () => {
    const kbOpen = computeComposerMaxHeight({
      viewportHeight: 520,
      isBlank: true,
      isExpandedSheet: false,
      isKeyboardOpen: true,
      compact: false,
    });
    assert.equal(kbOpen, 187);

    const kbExpanded = computeComposerMaxHeight({
      viewportHeight: 520,
      isBlank: false,
      isExpandedSheet: true,
      isKeyboardOpen: true,
      compact: false,
    });
    assert.equal(kbExpanded, 239);
  });
});

describe('computeComposerHeight', () => {
  it('keeps short single-line input compact without offering expand toggle', () => {
    const res = computeComposerHeight({
      scrollHeight: 28,
      viewportHeight: 900,
      isBlank: true,
      isExpandedSheet: false,
      isKeyboardOpen: false,
      compact: false,
    });
    assert.equal(res.height, 28);
    assert.equal(res.isOverflowing, false);
    assert.equal(res.canOfferExpand, false);
  });

  it('offers expand toggle once draft grows tall and detects overflow cleanly', () => {
    const tall = computeComposerHeight({
      scrollHeight: 160,
      viewportHeight: 900,
      isBlank: false,
      isExpandedSheet: false,
      isKeyboardOpen: false,
      compact: false,
    });
    assert.equal(tall.height, 160);
    assert.equal(tall.isOverflowing, false);
    assert.equal(tall.canOfferExpand, true);

    const overflowing = computeComposerHeight({
      scrollHeight: 360,
      viewportHeight: 900,
      isBlank: false,
      isExpandedSheet: false,
      isKeyboardOpen: false,
      compact: false,
    });
    assert.equal(overflowing.height, 220);
    assert.equal(overflowing.isOverflowing, true);
    assert.equal(overflowing.canOfferExpand, true);
  });

  it('expands spaciously when user toggles expanded writing mode', () => {
    const expanded = computeComposerHeight({
      scrollHeight: 360,
      viewportHeight: 900,
      isBlank: false,
      isExpandedSheet: true,
      isKeyboardOpen: false,
      compact: false,
    });
    assert.equal(expanded.maxHeight, 460);
    assert.equal(expanded.height, 360);
    assert.equal(expanded.isOverflowing, false);
  });
});

describe('computeScrollMask', () => {
  it('returns none when content fits', () => {
    assert.equal(computeScrollMask({ scrollTop: 0, scrollHeight: 120, clientHeight: 120 }), 'none');
  });

  it('returns bottom at top, both in middle, and top at bottom of scrollable draft', () => {
    assert.equal(computeScrollMask({ scrollTop: 0, scrollHeight: 320, clientHeight: 180 }), 'bottom');
    assert.equal(computeScrollMask({ scrollTop: 60, scrollHeight: 320, clientHeight: 180 }), 'both');
    assert.equal(computeScrollMask({ scrollTop: 140, scrollHeight: 320, clientHeight: 180 }), 'top');
  });
});
