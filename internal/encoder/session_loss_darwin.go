//go:build darwin

package encoder

/*
#include "dualvt.h"
*/
import "C"

// loseCompressionSession invalidates one eye's VideoToolbox session, which then
// fails like one whose encoder service died. It exists so tests can cause a real
// fault without cgo in _test.go.
func (s *Session) loseCompressionSession(eye int) {
	if h := s.beginCall(); h != nil {
		defer s.endCall()
		C.q72e_test_lose_session(h, C.int(eye))
	}
}
