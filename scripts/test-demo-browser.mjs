import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { chromium } from 'playwright';

const svg = await readFile(new URL('../docs/demo.svg', import.meta.url), 'utf8');
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_EXECUTABLE_PATH || undefined, args: ['--no-sandbox']
});
try {
  const page = await browser.newPage({ reducedMotion: 'no-preference', offline: true });
  await page.setContent(svg);
  const snapshot = ms => page.evaluate(time => {
    const animations = document.getAnimations();
    for (const anim of animations) {
      anim.pause();
      anim.currentTime = time;
    }
    const visible = [...document.querySelectorAll('.frame')].map(el => getComputedStyle(el).opacity);
    const progress = [...document.querySelectorAll('.progress')].map(el => getComputedStyle(el).fill);
    return { moving: animations.length > 0, visible, progress };
  }, ms);
  const times = [0, 2200, 4300, 7000, 9800];
  for (const [index, ms] of times.entries()) {
    const frame = index % 4;
    assert.deepEqual(await snapshot(ms), {
      moving: true,
      visible: [0, 1, 2, 3].map(i => i === frame ? '1' : '0'),
      progress: [1, 2, 3].map(i => i <= frame ? 'rgb(29, 67, 119)' : 'rgb(212, 211, 202)')
    });
  }
  await page.emulateMedia({ reducedMotion: 'reduce' });
  assert.deepEqual(await snapshot(0), {
    moving: false, visible: ['0', '0', '0', '1'], progress: Array(3).fill('rgb(29, 67, 119)')
  });
  assert.match(await page.locator('.confirmed').textContent(), /Delivery receipt/);
  console.log('Demo animation and static receipt verified.');
} finally {
  await browser.close();
}
