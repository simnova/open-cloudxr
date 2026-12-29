package main

import (
	"reflect"
	"strings"
	"testing"
)

func TestParseADBDevicesAndDoctorCheck(t *testing.T) {
	const header = "List of devices attached\n"
	cases := []struct {
		name         string
		output       string
		wantUsable   int
		wantUnusable []string
		wantStatus   string
		wantDetail   []string
	}{
		{
			name:         "usable device",
			output:       header + "SERIAL1\tdevice usb:1-1 product:hollywood model:Quest_3 device:hollywood transport_id:1\n",
			wantUsable:   1,
			wantUnusable: nil,
			wantStatus:   doctorPass,
			wantDetail:   []string{"1 device(s) connected"},
		},
		{
			name:         "unauthorized",
			output:       header + "SERIAL2\tunauthorized usb:1-1 transport_id:1\n",
			wantUsable:   0,
			wantUnusable: []string{"unauthorized"},
			wantStatus:   doctorWarn,
			wantDetail:   []string{"unauthorized", "accept the USB debugging prompt in the headset"},
		},
		{
			name:         "offline",
			output:       header + "SERIAL3\toffline transport_id:1\n",
			wantUsable:   0,
			wantUnusable: []string{"offline"},
			wantStatus:   doctorWarn,
			wantDetail:   []string{"offline", "reconnect the cable"},
		},
		{
			// The "device:z" field must not make a recovery device count.
			name:         "recovery with device field",
			output:       header + "SERIAL4\trecovery usb:1-1 product:x model:y device:z transport_id:1\n",
			wantUsable:   0,
			wantUnusable: []string{"recovery"},
			wantStatus:   doctorWarn,
			wantDetail:   []string{"recovery"},
		},
		{
			name:         "bootloader with device field",
			output:       header + "SERIAL5\tbootloader usb:1-1 product:x model:y device:z transport_id:1\n",
			wantUsable:   0,
			wantUnusable: []string{"bootloader"},
			wantStatus:   doctorWarn,
			wantDetail:   []string{"bootloader"},
		},
		{
			// The "device.html" URL must not make this device count.
			name:         "no permissions with URL",
			output:       header + "SERIAL6\tno permissions (missing udev rules? user is not in plugdev group); see [http://developer.android.com/tools/device.html]\n",
			wantUsable:   0,
			wantUnusable: []string{"no permissions"},
			wantStatus:   doctorWarn,
			wantDetail:   []string{"no permissions", "fix the udev rules"},
		},
		{
			name:         "daemon start-up lines before usable device",
			output:       "* daemon not running; starting now at tcp:5037\n* daemon started successfully\n" + header + "SERIAL7\tdevice usb:1-1 transport_id:1\n",
			wantUsable:   1,
			wantUnusable: nil,
			wantStatus:   doctorPass,
			wantDetail:   []string{"1 device(s) connected"},
		},
		{
			name:         "daemon start-up lines only",
			output:       "* daemon not running; starting now at tcp:5037\n* daemon started successfully\n" + header,
			wantUsable:   0,
			wantUnusable: nil,
			wantStatus:   doctorWarn,
			wantDetail:   []string{"no headset attached"},
		},
		{
			name:         "empty list",
			output:       header,
			wantUsable:   0,
			wantUnusable: nil,
			wantStatus:   doctorWarn,
			wantDetail:   []string{"no headset attached"},
		},
		{
			name:         "empty output",
			output:       "",
			wantUsable:   0,
			wantUnusable: nil,
			wantStatus:   doctorWarn,
			wantDetail:   []string{"no headset attached"},
		},
		{
			name:         "mix of usable and unusable",
			output:       header + "SERIAL8\tdevice usb:1-1 transport_id:1\nSERIAL9\tunauthorized usb:1-2 transport_id:2\n",
			wantUsable:   1,
			wantUnusable: []string{"unauthorized"},
			wantStatus:   doctorPass,
			wantDetail:   []string{"1 device(s) connected", "unauthorized", "accept the USB debugging prompt in the headset"},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			usable, unusable := parseADBDevices(tc.output)
			if usable != tc.wantUsable {
				t.Fatalf("parseADBDevices usable = %d, want %d", usable, tc.wantUsable)
			}
			if !reflect.DeepEqual(unusable, tc.wantUnusable) {
				t.Fatalf("parseADBDevices unusable = %v, want %v", unusable, tc.wantUnusable)
			}

			c := adbDoctorCheck(tc.output)
			if c.ID != "adb" || c.Name != "ADB headset" {
				t.Fatalf("check = (%q, %q), want (adb, ADB headset)", c.ID, c.Name)
			}
			if c.Status == doctorFail {
				t.Fatalf("ADB row must be informational and never FAIL: %s", c.Detail)
			}
			if c.Status != tc.wantStatus {
				t.Fatalf("status = %s (%s), want %s", c.Status, c.Detail, tc.wantStatus)
			}
			for _, want := range tc.wantDetail {
				if !strings.Contains(c.Detail, want) {
					t.Fatalf("detail %q missing %q", c.Detail, want)
				}
			}
			for _, serial := range []string{"SERIAL1", "SERIAL2", "SERIAL3", "SERIAL4", "SERIAL5", "SERIAL6", "SERIAL7", "SERIAL8", "SERIAL9"} {
				if strings.Contains(c.Detail, serial) {
					t.Fatalf("detail %q must not print device serial %q", c.Detail, serial)
				}
			}
		})
	}
}
