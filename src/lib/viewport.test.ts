import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { computeDockBottomPx, computeKeyboardState, computeSafeAreaInsets } from './viewport';

describe('computeSafeAreaInsets', () => {
  it('provides 59px Dynamic Island top and 34px bottom fallback for iPhone 15/16 standalone when env() reports 0', () => {
    const res = computeSafeAreaInsets({
      ua: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15',
      maxTouchPoints: 5,
      screenWidth: 393,
      screenHeight: 852,
      standalone: true,
      portrait: true,
      envTop: 0,
      envBottom: 0,
    });
    assert.equal(res.isStandaloneFaceIdIPhone, true);
    assert.equal(res.safeTopFallback, 59);
    assert.equal(res.safeBottomFallback, 34);
    assert.equal(res.effectiveSafeTop, 59);
    assert.equal(res.effectiveSafeBottom, 34);
  });

  it('provides 62px Dynamic Island top fallback for iPhone 16 Pro / Pro Max standalone when env() under-reports 47px', () => {
    const res = computeSafeAreaInsets({
      ua: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X)',
      maxTouchPoints: 5,
      screenWidth: 402,
      screenHeight: 874,
      standalone: true,
      portrait: true,
      envTop: 47,
      envBottom: 34,
    });
    assert.equal(res.safeTopFallback, 62);
    assert.equal(res.safeBottomFallback, 0);
    assert.equal(res.effectiveSafeTop, 62);
    assert.equal(res.effectiveSafeBottom, 34);
  });

  it('provides 47px Notch top fallback for iPhone 13/14 standalone when env() reports 0', () => {
    const res = computeSafeAreaInsets({
      ua: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X)',
      maxTouchPoints: 5,
      screenWidth: 390,
      screenHeight: 844,
      standalone: true,
      portrait: true,
      envTop: 0,
      envBottom: 0,
    });
    assert.equal(res.safeTopFallback, 47);
    assert.equal(res.safeBottomFallback, 34);
  });

  it('does not apply fallback in landscape or non-standalone Safari', () => {
    const landscape = computeSafeAreaInsets({
      ua: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)',
      maxTouchPoints: 5,
      screenWidth: 852,
      screenHeight: 393,
      standalone: true,
      portrait: false,
      envTop: 0,
      envBottom: 21,
    });
    assert.equal(landscape.safeTopFallback, 0);
    assert.equal(landscape.safeBottomFallback, 0);

    const browser = computeSafeAreaInsets({
      ua: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)',
      maxTouchPoints: 5,
      screenWidth: 393,
      screenHeight: 852,
      standalone: false,
      portrait: true,
      envTop: 0,
      envBottom: 0,
    });
    assert.equal(browser.isStandaloneFaceIdIPhone, false);
    assert.equal(browser.safeTopFallback, 0);
  });
});

describe('computeKeyboardState', () => {
  it('opens keyboard when editable element is focused and viewport shrinks by > 108px', () => {
    const res = computeKeyboardState({
      restingHeight: 852,
      visualHeight: 516,
      offsetTop: 0,
      isEditableFocused: true,
      wasOpen: false,
    });
    assert.equal(res.open, true);
    assert.equal(res.nextRestingHeight, 852);
  });

  it('closes keyboard cleanly when focus leaves input and viewport recovers', () => {
    const res = computeKeyboardState({
      restingHeight: 852,
      visualHeight: 848,
      offsetTop: 0,
      isEditableFocused: false,
      wasOpen: true,
    });
    assert.equal(res.open, false);
    assert.equal(res.nextRestingHeight, 848);
  });

  it('does not get stuck open if focus blurs while viewport is only slightly shrunk', () => {
    const res = computeKeyboardState({
      restingHeight: 852,
      visualHeight: 770,
      offsetTop: 0,
      isEditableFocused: false,
      wasOpen: true,
    });
    assert.equal(res.open, false);
  });
});

describe('computeDockBottomPx', () => {
  it('seats dock snugly above 34px iPhone home indicator (14px) without dead void', () => {
    assert.equal(computeDockBottomPx(34, false), 14);
  });

  it('uses 10px floor on devices without bottom safe area and 6px when keyboard is open', () => {
    assert.equal(computeDockBottomPx(0, false), 10);
    assert.equal(computeDockBottomPx(34, true), 6);
  });
});
