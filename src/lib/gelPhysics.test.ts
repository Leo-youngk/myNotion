import test from 'node:test';
import assert from 'node:assert/strict';
import {
  advanceSpring,
  computeGelDeformation,
  computeTapImpulseVelocity,
  deriveUnscaledRect,
  GEL_FEELS,
  type GelSpring,
} from './gelPhysics';

test('computeGelDeformation preserves volume (sx * sy === base^2) under directional drag', () => {
  const rest = computeGelDeformation({ width: 120, height: 48, dx: 0, dy: 0, feel: GEL_FEELS.glassTouch });
  assert.equal(rest[0], rest[1]);
  assert.ok(rest[0] > 1 && rest[0] <= 1.04, 'glass feedback should stay small enough to keep labels stable');

  const dragged = computeGelDeformation({ width: 120, height: 48, dx: 40, dy: 2, feel: GEL_FEELS.glassTouch });
  assert.ok(dragged[0] > dragged[1], 'horizontal drag stretches X and squashes Y');
  assert.ok(Math.abs(dragged[0] * dragged[1] - rest[0] * rest[1]) < 1e-6, 'volume must be preserved');
  assert.ok(dragged[2] > 0, 'glass pulls slightly toward drag direction');
});

test('quick taps stay within a small envelope and settle promptly at both 60Hz and 120Hz', () => {
  for (const feel of Object.values(GEL_FEELS)) {
    for (const hz of [60, 120]) {
      const impulse = computeTapImpulseVelocity(1.01, 45, feel);
      assert.ok(impulse > 0, 'quick taps retain tactile feedback');
      assert.equal(computeTapImpulseVelocity(1.02, 300, feel), 0);
      const spring: GelSpring = { value: 1.01, target: 1, velocity: impulse,
        stiffness: feel.release[0], damping: feel.release[1] };
      for (let i = 0; i < hz / 2; i++) {
        advanceSpring(spring, 1 / hz);
        assert.ok(spring.value > 0.99 && spring.value < 1.045, `unstable tap scale: ${spring.value}`);
      }
      assert.ok(Math.abs(spring.value - 1) < 0.001, 'release settles within half a second');
    }
  }
});

test('deriveUnscaledRect accurately recovers original layout bounds without forced reflow', () => {
  const orig = { left: 100, top: 200, width: 120, height: 48 };

  // Identity transform
  const id = deriveUnscaledRect(orig, 1, 1, 0, 0);
  assert.deepEqual(id, orig);

  // Combined center-origin scale + translation (matches CSS translate3d(tx, ty, 0) scale(sx, sy))
  const sx = 1.12;
  const sy = 0.96;
  const tx = 6.5;
  const ty = -3.2;
  const origCx = orig.left + orig.width / 2;
  const origCy = orig.top + orig.height / 2;
  const transformedWidth = orig.width * sx;
  const transformedHeight = orig.height * sy;
  const transformed = {
    left: origCx + tx - transformedWidth / 2,
    top: origCy + ty - transformedHeight / 2,
    width: transformedWidth,
    height: transformedHeight,
  };

  const recovered = deriveUnscaledRect(transformed, sx, sy, tx, ty);
  assert.ok(Math.abs(recovered.left - orig.left) < 1e-6);
  assert.ok(Math.abs(recovered.top - orig.top) < 1e-6);
  assert.ok(Math.abs(recovered.width - orig.width) < 1e-6);
  assert.ok(Math.abs(recovered.height - orig.height) < 1e-6);

  // Guards against zero / tiny scale division
  const safe = deriveUnscaledRect(orig, 0, 0.05, 0, 0);
  assert.equal(safe.width, orig.width);
  assert.equal(safe.height, orig.height / 0.25);
});

