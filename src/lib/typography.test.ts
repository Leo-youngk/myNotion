import test from 'node:test';
import assert from 'node:assert/strict';
import {
  FONT_SIZE_PRESETS,
  getFontFamilyPreset,
  getFontSizePreset,
  NATIVE_IOS_FONTS,
  parseFontFamily,
  parseFontSize,
} from './typography';

test('parseFontFamily and parseFontSize sanitize unknown values safely', () => {
  assert.equal(parseFontFamily('serif'), 'serif');
  assert.equal(parseFontFamily('rounded'), 'rounded');
  assert.equal(parseFontFamily('kaiti'), 'kaiti');
  assert.equal(parseFontFamily('mono'), 'mono');
  assert.equal(parseFontFamily('comic-sans'), 'system');
  assert.equal(parseFontFamily(null), 'system');

  assert.equal(parseFontSize('sm'), 'sm');
  assert.equal(parseFontSize('md'), 'md');
  assert.equal(parseFontSize('lg'), 'lg');
  assert.equal(parseFontSize('xl'), 'xl');
  assert.equal(parseFontSize('huge'), 'md');
  assert.equal(parseFontSize(undefined), 'md');
});

test('all 5 presets target genuine native iPhone / iOS built-in fonts', () => {
  assert.equal(NATIVE_IOS_FONTS.length, 5);
  assert.match(getFontFamilyPreset('system').cssStack, /ui-sans-serif.*PingFang SC/);
  assert.match(getFontFamilyPreset('rounded').cssStack, /ui-rounded.*SF Pro Rounded/);
  assert.match(getFontFamilyPreset('serif').cssStack, /ui-serif.*New York.*Songti SC/);
  assert.match(getFontFamilyPreset('kaiti').cssStack, /Kaiti SC/);
  assert.match(getFontFamilyPreset('mono').cssStack, /ui-monospace.*SF Mono/);
});

test('font size scales increase strictly monotonically around 1.0 default', () => {
  assert.equal(FONT_SIZE_PRESETS.length, 4);
  assert.equal(getFontSizePreset('md').scale, 1);
  for (let i = 1; i < FONT_SIZE_PRESETS.length; i++) {
    assert.ok(
      FONT_SIZE_PRESETS[i].scale > FONT_SIZE_PRESETS[i - 1].scale,
      'font scale must strictly increase'
    );
  }
});
