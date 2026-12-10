import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  computeDockBottomPx,
  computeKeyboardMetrics,
  computeKeyboardState,
  computeSafeAreaInsets,
  computeSheetMaxHeight,
  computeStandaloneAppHeight,
} from './viewport';

describe('computeSafeAreaInsets', () => {
  it('provides 59px Dynamic Island top and 34px bottom fallback for a translucent iPhone 15/16 install when env() reports 0', () => {
    const res = computeSafeAreaInsets({
      ua: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15',
      maxTouchPoints: 5,
      screenWidth: 393,
      screenHeight: 852,
      standalone: true,
      portrait: true,
      envTop: 0,
      envBottom: 0,
      translucent: true,
    });
    assert.equal(res.isStandaloneFaceIdIPhone, true);
    assert.equal(res.safeTopFallback, 59);
    assert.equal(res.safeBottomFallback, 34);
    assert.equal(res.effectiveSafeTop, 59);
    assert.equal(res.effectiveSafeBottom, 34);
  });

  it('uses the native inset for standalone iPhone when Safari supplies it', () => {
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
    assert.equal(res.safeTopFallback, 0);
    assert.equal(res.safeBottomFallback, 0);
    assert.equal(res.effectiveSafeTop, 47);
    assert.equal(res.effectiveSafeBottom, 34);
  });

  it('provides 47px Notch top fallback for a translucent iPhone 13/14 install when env() reports 0', () => {
    const res = computeSafeAreaInsets({
      ua: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X)',
      maxTouchPoints: 5,
      screenWidth: 390,
      screenHeight: 844,
      standalone: true,
      portrait: true,
      envTop: 0,
      envBottom: 0,
      translucent: true,
    });
    assert.equal(res.safeTopFallback, 47);
    assert.equal(res.safeBottomFallback, 34);
  });

  it('adds no top inset for an opaque status bar install (page starts below the status bar)', () => {
    const res = computeSafeAreaInsets({
      ua: 'Mozilla/5.0 (iPhone; CPU iPhone OS 26_1 like Mac OS X)',
      maxTouchPoints: 5,
      screenWidth: 440,
      screenHeight: 956,
      standalone: true,
      portrait: true,
      envTop: 0,
      envBottom: 34,
    });
    assert.equal(res.safeTopFallback, 0);
    assert.equal(res.effectiveSafeTop, 0);
    assert.equal(res.effectiveSafeBottom, 34);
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
      layoutHeight: 852,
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
      layoutHeight: 852,
      isEditableFocused: false,
      wasOpen: true,
    });
    assert.equal(res.open, false);
    assert.equal(res.nextRestingHeight, 848);
  });

  it('retains keyboard layout after blur until the closing animation restores the viewport', () => {
    const res = computeKeyboardState({
      restingHeight: 852,
      visualHeight: 770,
      layoutHeight: 852,
      isEditableFocused: false,
      wasOpen: true,
    });
    assert.equal(res.open, true);
  });

  it('keeps the resting height through the first frames of a resize-content keyboard', () => {
    const first = computeKeyboardState({
      restingHeight: 852,
      visualHeight: 790,
      layoutHeight: 790,
      isEditableFocused: true,
      wasOpen: false,
    });
    const second = computeKeyboardState({
      restingHeight: first.nextRestingHeight,
      visualHeight: 720,
      layoutHeight: 720,
      isEditableFocused: true,
      wasOpen: first.open,
    });
    assert.equal(first.open, false);
    assert.equal(second.open, true);
  });

  it('can use a smaller idle viewport after Safari chrome becomes visible', () => {
    const res = computeKeyboardState({
      restingHeight: 852,
      visualHeight: 740,
      layoutHeight: 740,
      isEditableFocused: false,
      wasOpen: false,
    });
    assert.equal(res.open, false);
    assert.equal(res.nextRestingHeight, 740);
  });

  it('releases keyboard lock after blur when layout height matches visual viewport or blur settles', () => {
    const resizedChrome = computeKeyboardState({
      restingHeight: 852,
      visualHeight: 730,
      layoutHeight: 730,
      isEditableFocused: false,
      wasOpen: true,
    });
    assert.equal(resizedChrome.open, false);
    assert.equal(resizedChrome.nextRestingHeight, 730);

    const settled = computeKeyboardState({
      restingHeight: 852,
      visualHeight: 770,
      layoutHeight: 852,
      isEditableFocused: false,
      wasOpen: true,
      blurSettled: true,
    });
    assert.equal(settled.open, false);
  });
});

describe('computeDockBottomPx', () => {
  it('ends the dock 29pt above the glass on 34px Face ID iPhones, like native Notion', () => {
    assert.equal(computeDockBottomPx(34, false), 29);
  });

  it('uses a 12px floor on devices without bottom safe area and 6px when keyboard is open', () => {
    assert.equal(computeDockBottomPx(0, false), 12);
    assert.equal(computeDockBottomPx(34, true), 6);
  });
});

describe('computeStandaloneAppHeight', () => {
  const proMaxEnv = {
    ua: 'Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X) AppleWebKit/605.1.15',
    maxTouchPoints: 5,
    screenWidth: 440,
    screenHeight: 956,
    standalone: true,
    portrait: true,
    envTop: 62,
    envBottom: 34,
  };

  it('restores full physical height when iOS standalone WebClip truncates viewport by status-bar height', () => {
    assert.equal(computeStandaloneAppHeight(proMaxEnv, 894, false), 956);
    assert.equal(
      computeStandaloneAppHeight({ ...proMaxEnv, screenWidth: 393, screenHeight: 852 }, 793, false),
      852,
    );
  });

  it('returns null when height already fills screen, keyboard is open, landscape, or non-standalone', () => {
    assert.equal(computeStandaloneAppHeight(proMaxEnv, 956, false), null);
    assert.equal(computeStandaloneAppHeight(proMaxEnv, 560, true), null);
    assert.equal(computeStandaloneAppHeight({ ...proMaxEnv, portrait: false }, 400, false), null);
    assert.equal(computeStandaloneAppHeight({ ...proMaxEnv, standalone: false }, 894, false), null);
  });

  it('leaves opaque status bar installs alone: the status bar legitimately takes that height', () => {
    assert.equal(computeStandaloneAppHeight({ ...proMaxEnv, envTop: 0, translucent: false }, 894, false), null);
    assert.equal(computeStandaloneAppHeight({ ...proMaxEnv, envTop: 0, translucent: true }, 894, false), 956);
  });
});

describe('computeKeyboardMetrics & computeSheetMaxHeight', () => {
  it('computes accurate keyboard height and visual viewport bounds on iPhone portrait when creating a project', () => {
    const metrics = computeKeyboardMetrics({
      restingHeight: 852,
      visualHeight: 516,
      layoutHeight: 852,
      offsetTop: 0,
      isEditableFocused: true,
      wasOpen: false,
    });
    assert.equal(metrics.open, true);
    assert.equal(metrics.keyboardHeight, 336);
    assert.equal(metrics.viewportHeight, 516);
    assert.equal(metrics.viewportOffsetTop, 0);

    const sheetMax = computeSheetMaxHeight({
      viewportHeight: metrics.viewportHeight,
      safeTop: 59,
      keyboardOpen: metrics.open,
      isDesktop: false,
    });
    // Must stay strictly inside the 516px visual viewport with Dynamic Island clearance
    assert.ok(sheetMax <= 516 - 67, `expected sheetMax <= 449, got ${sheetMax}`);
    assert.ok(sheetMax >= 400, `expected generous usable height above keyboard, got ${sheetMax}`);
  });

  it('restores resting ratio when keyboard closes and clamps cleanly in landscape', () => {
    const closed = computeKeyboardMetrics({
      restingHeight: 852,
      visualHeight: 852,
      layoutHeight: 852,
      offsetTop: 0,
      isEditableFocused: false,
      wasOpen: true,
    });
    assert.equal(closed.open, false);
    assert.equal(closed.keyboardHeight, 0);

    const restingMax = computeSheetMaxHeight({
      viewportHeight: 852,
      safeTop: 59,
      keyboardOpen: false,
      isDesktop: false,
    });
    assert.equal(restingMax, Math.round(852 * 0.88));

    const landscapeMax = computeSheetMaxHeight({
      viewportHeight: 240,
      safeTop: 0,
      keyboardOpen: true,
      isDesktop: false,
    });
    assert.ok(landscapeMax >= 180 && landscapeMax <= 228);
  });
});
