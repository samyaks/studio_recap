import { test } from 'node:test';
import assert from 'node:assert/strict';

// A recording canvas: remembers every fillText with its size and baseline, so layout can be checked without a browser.
function fakeCanvas(calls) {
  const ctx = {
    font: '', fillStyle: '', globalAlpha: 1, textAlign: 'left', textBaseline: 'alphabetic',
    createLinearGradient: () => ({ addColorStop() {} }),
    fillRect() {}, save() {}, restore() {}, translate() {}, rotate() {},
    measureText(t) { const size = Number(/(\d+)px/.exec(this.font)[1]); return { width: String(t).length * size * 0.55 }; },
    fillText(text, x, y) { calls.push({ text: String(text), x, y, size: Number(/(\d+)px/.exec(this.font)[1]) }); },
  };
  return { width: 0, height: 0, getContext: () => ctx, toBlob: (cb) => cb({}) };
}

async function drawStudioImage(summary, studio) {
  const calls = [];
  globalThis.document = { createElement: () => fakeCanvas(calls) };
  const { makeStudioImage } = await import('../public/js/share.js');
  await makeStudioImage(summary, studio, { preview: false });
  return calls;
}

const summary = { year: 2026, totalClasses: 10179, totalHours: 8483, members: 177, topClasses: [['Sunrise Vinyasa', 51]] };

test('studio image: the handle never overlaps the most loved class', async () => {
  for (const name of ['Sunrise Vinyasa', 'A very long class name that has to shrink to fit on one line of the image']) {
    const calls = await drawStudioImage({ ...summary, topClasses: [[name, 51]] }, { name: 'Juniper Yoga + Pilates', color: '#1f4d3a', accent: '#f2c14e', handle: 'juniperyoga' });
    const cls = calls.find((c) => c.text.startsWith(name.slice(0, 10)));
    const handle = calls.find((c) => c.text === '@juniperyoga');
    assert.ok(cls && handle, 'both lines are drawn');
    const classBottom = cls.y + cls.size * 0.25; // descenders
    const handleTop = handle.y - handle.size * 0.8; // cap height
    assert.ok(handleTop - classBottom >= 24, `handle starts ${handleTop - classBottom}px below the class name`);
    assert.ok(handle.y <= 1350 - 40, 'handle stays inside the image with a bottom margin');
  }
});

test('studio image: stat blocks do not overlap each other', async () => {
  const calls = await drawStudioImage(summary, { name: 'Juniper', color: '#1f4d3a', accent: '#f2c14e', handle: '' });
  const nums = calls.filter((c) => c.size === 120);
  assert.equal(nums.length, 3);
  for (let i = 1; i < nums.length; i++) assert.ok(nums[i].y - nums[i - 1].y >= 190);
});
