package transport

import "math"

// SetCaptureViews stamps the shim's actual scripted camera matrices for one
// already-prepared pair. The authenticated loopback 0x08 echo precedes both
// frames, so overwriting only pairMeta's c2w/proj here preserves the real
// capture metadata Quest 3 reprojection needs, without touching latestPose
// or captureLaw. It reports false (and mutates nothing) for a zero or unknown
// pairID, a stale sessGen, or non-finite/absurd/non-rigid/degenerate input.
func (s *Server) SetCaptureViews(pairID uint64, views [64]float32) bool {
	if pairID == 0 || !validCaptureViews(views) {
		return false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	snap := &s.pairMeta[pairID%256]
	if snap.pairID != pairID || snap.sessGen != s.sessGen {
		return false
	}
	copy(snap.c2w[0][:], views[0:16])
	copy(snap.proj[0][:], views[16:32])
	copy(snap.c2w[1][:], views[32:48])
	copy(snap.proj[1][:], views[48:64])
	return true
}

func validCaptureViews(views [64]float32) bool {
	for _, v := range views {
		f := float64(v)
		if math.IsNaN(f) || math.IsInf(f, 0) || math.Abs(f) > 1e4 {
			return false
		}
	}
	return validCaptureC2W(views[0:16]) && validCaptureProj(views[16:32]) &&
		validCaptureC2W(views[32:48]) && validCaptureProj(views[48:64])
}

// validCaptureC2W checks a column-major camera-to-world matrix is rigid:
// unit, mutually orthogonal, right-handed rotation columns, a sane
// bottom row, and a head position far inside any roomscale volume.
func validCaptureC2W(m []float32) bool {
	if math.Abs(float64(m[3])) > 0.01 || math.Abs(float64(m[7])) > 0.01 ||
		math.Abs(float64(m[11])) > 0.01 || math.Abs(float64(m[15])-1) > 0.01 {
		return false
	}
	for _, t := range m[12:15] {
		if math.Abs(float64(t)) > 20 {
			return false
		}
	}
	col := func(c int) [3]float64 {
		return [3]float64{float64(m[c]), float64(m[c+1]), float64(m[c+2])}
	}
	c0, c1, c2 := col(0), col(4), col(8)
	length := func(c [3]float64) float64 {
		return math.Sqrt(c[0]*c[0] + c[1]*c[1] + c[2]*c[2])
	}
	for _, c := range [3][3]float64{c0, c1, c2} {
		if math.Abs(length(c)-1) > 0.01 {
			return false
		}
	}
	dot := func(a, b [3]float64) float64 { return a[0]*b[0] + a[1]*b[1] + a[2]*b[2] }
	if math.Abs(dot(c0, c1)) > 0.01 || math.Abs(dot(c0, c2)) > 0.01 || math.Abs(dot(c1, c2)) > 0.01 {
		return false
	}
	det := dot(c0, [3]float64{
		c1[1]*c2[2] - c1[2]*c2[1],
		c1[2]*c2[0] - c1[0]*c2[2],
		c1[0]*c2[1] - c1[1]*c2[0],
	})
	return det > 0.9
}

// validCaptureProj rejects degenerate or absurd perspective matrices: zero
// or absurd focals / optical offsets, no depth/w terms, or a (near-)singular
// matrix. Layout follows the rest of the transport pair (P[0]/P[5] focal,
// P[8]/P[9] optical-center offsets).
func validCaptureProj(p []float32) bool {
	fx, fy := math.Abs(float64(p[0])), math.Abs(float64(p[5]))
	if fx < 1e-3 || fy < 1e-3 || fx > 100 || fy > 100 {
		return false
	}
	if math.Abs(float64(p[8])) > 10 || math.Abs(float64(p[9])) > 10 {
		return false
	}
	// A WebXR asymmetric perspective projection has only these six
	// variable entries and a -1 at [11]. Its determinant is fx*fy*p[14].
	for _, i := range [...]int{1, 2, 3, 4, 6, 7, 12, 13, 15} {
		if p[i] != 0 {
			return false
		}
	}
	return p[11] == -1 && math.Abs(float64(p[14])) > 1e-8
}
