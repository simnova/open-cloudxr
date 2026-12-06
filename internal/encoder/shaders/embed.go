// Package shaders embeds Apple Silicon Metal compute shaders into the binary
// so the single opencloudxr executable needs no external asset directory.
package shaders

import _ "embed"

// BGRANV12 is the uniform BGRA-to-BT.709 video-range NV12 compute kernel.
//
//go:embed bgra_nv12.metal
var BGRANV12 []byte

// FoveatedBGRANV12 is the fused single-pass Möbius foveated warp + BT.709 NV12 kernel.
//
//go:embed foveated_bgra_nv12.metal
var FoveatedBGRANV12 []byte

// DemoStereoNV12 is the built-in 6-DoF head-tracked 3D stereo VR room shader.
//
//go:embed demo_stereo_nv12.metal
var DemoStereoNV12 []byte
