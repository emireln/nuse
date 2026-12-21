import assert from 'node:assert/strict';
import test from 'node:test';
import { menuPlacement } from '../web/dropdowns.js';

const viewport = { left:0, top:0, width:700, height:560 };
test('uses space above a trigger near the bottom and clamps against the right edge', () => {
  const result = menuPlacement({ left:610, top:506, bottom:542, width:80 }, { width:240, height:210 }, viewport);
  assert.deepEqual(result,{ left:450, top:290, width:240, maxHeight:210, above:true });
});

test('keeps the menu below when it fits and limits a longer list to available height', () => {
  const anchor = { left:30, top:210, bottom:245, width:120 };
  assert.deepEqual(menuPlacement(anchor,{ width:100, height:110 },viewport),
    { left:30, top:251, width:120, maxHeight:110, above:false });
  assert.equal(menuPlacement(anchor,{ width:1200,height:700 },viewport).maxHeight,299);
  assert.equal(menuPlacement(anchor,{ width:1200,height:700 },viewport).width,680);
});

test('respects the visible viewport offset', () => {
  const result = menuPlacement({ left:7,top:150,bottom:180,width:80 },{ width:100,height:80 },
    { left:24,top:110,width:310,height:230 });
  assert.equal(result.left,34);
  assert.equal(result.top,186);
});
