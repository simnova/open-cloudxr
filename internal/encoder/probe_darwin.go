//go:build darwin

package encoder

/*
#include <stdlib.h>
#include "dualvt.h"
*/
import "C"

import (
	"encoding/json"
	"errors"
	"unsafe"
)

// ProbeHardware runs the live Apple Silicon Metal + VideoToolbox + dual-engine
// topology probe and returns both the structured profile and deterministic JSON.
func ProbeHardware() (*CapabilityProfile, []byte, error) {
	raw := C.cloudxr_hw_probe_json()
	if raw == nil {
		return nil, nil, errors.New("encoder: hardware probe returned empty result")
	}
	defer C.free(unsafe.Pointer(raw))

	data := []byte(C.GoString(raw))
	var prof CapabilityProfile
	if err := json.Unmarshal(data, &prof); err != nil {
		return nil, data, err
	}
	return &prof, data, nil
}
