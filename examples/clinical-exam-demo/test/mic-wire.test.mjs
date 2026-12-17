import test from 'node:test';
import assert from 'node:assert/strict';
import {pcmBytesToInt16} from '../vad.mjs';

test('fetch Uint8Array PCM handles slices, signed extrema and split samples',()=>{
  const bytes=Uint8Array.of(13,0,128,255,127,0x34,0x12,13).subarray(1,7);
  for(let i=0;i<=bytes.length;i++){
    const a=pcmBytesToInt16(bytes.subarray(0,i));
    const b=pcmBytesToInt16(bytes.subarray(i),a.pending);
    assert.deepEqual([...a.samples,...b.samples],[-32768,32767,4660]);
    assert.equal(b.pending,null);
  }
});
