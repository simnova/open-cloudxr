import test from 'node:test';
import assert from 'node:assert/strict';
import {movieCamera} from './mac-camera.mjs';

const eye = x => Float32Array.from([1,0,0,0,0,1,0,0,0,0,1,0,x,1.6,0,1]);

test('Mac pan follows render time, retains stereo translations, and releases orientation', () => {
  const camera = movieCamera();
  const start = camera.begin([0,0,0,1],[0,-1,0,-1],1000);
  const left=eye(-.0315),right=eye(.0315),lp=eye(0),rp=eye(0);
  lp[8]=.125;rp[8]=-.125;
  camera(start,left,lp,right,rp);
  lp[8]=rp[8]=0;
  camera(start+500,left,lp,right,rp);
  assert.equal(lp[8],.125);
  assert.equal(rp[8],-.125);
  assert.ok(Math.abs(left[0]-Math.SQRT1_2)<1e-6);
  assert.ok(Math.abs(right[8]-Math.SQRT1_2)<1e-6);
  assert.equal(left[12],-right[12]);
  camera(start+1020,left,lp,right,rp);
  assert.ok(Math.abs(right[8]-1)<1e-6);
  assert.ok(Math.abs(right[12]-left[12])<1e-6);
  assert.ok(Math.abs(left[14]-right[14]-.063)<1e-6);
  const live=eye(0);
  // 1 ms past the release: start+1300 can round below start+1000+300.
  camera(start+1301,live,lp,right,rp);
  assert.deepEqual(live,eye(0));
});

test('invalid movie pans are rejected', () => {
  const camera=movieCamera(), q=[0,0,0,1];
  assert.throws(()=>camera.begin(q,q,0));
  assert.throws(()=>camera.begin(q,[0,0,0,0],1000));
  assert.throws(()=>camera.begin([1,2,3,NaN],q,1000));
});
