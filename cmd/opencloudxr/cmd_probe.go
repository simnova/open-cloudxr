package main

import (
	"flag"
	"fmt"
	"os"

	"github.com/simnova/open-cloudxr/internal/encoder"
)

func runProbe(args []string) error {
	fs := flag.NewFlagSet("probe", flag.ContinueOnError)
	asJSON := fs.Bool("json", false, "Emit full deterministic JSON profile")
	outFile := fs.String("out", "", "Optional file path to write JSON output")
	if err := fs.Parse(args); err != nil {
		return err
	}

	prof, rawJSON, err := encoder.ProbeHardware()
	if err != nil {
		return err
	}

	if *outFile != "" {
		if err := os.WriteFile(*outFile, append(rawJSON, '\n'), 0o644); err != nil {
			return fmt.Errorf("write %s: %w", *outFile, err)
		}
	}

	if *asJSON {
		fmt.Println(string(rawJSON))
		return nil
	}

	fmt.Printf("Apple Silicon Hardware Profile\n")
	fmt.Printf("  Chip:              %s (%d CPUs, %d GB RAM)\n",
		prof.Device.BrandString, prof.Device.NCPU, prof.Device.MemSizeGB)
	if prof.GPU.Present {
		cores := "unknown"
		if prof.GPU.CoreCount != nil {
			cores = fmt.Sprintf("%d", *prof.GPU.CoreCount)
		}
		fmt.Printf("  GPU:               %s (%s cores, Apple%d family, unified=%v)\n",
			prof.GPU.Name, cores, prof.GPU.AppleFamily, prof.GPU.UnifiedMemory)
	} else {
		fmt.Printf("  GPU:               unavailable\n")
	}
	fmt.Printf("  HEVC 1792x1792:    available=%v (createStatus=%d)\n",
		prof.HEVC1792.Available, prof.HEVC1792.CreateStatus)
	fmt.Printf("  Features:          BaseFrameQP=%v  MaxAllowedFrameQP=%v  LTR=%v\n",
		prof.HEVC1792.SupportsBaseFrameQP.BoolValue(),
		prof.HEVC1792.Available && prof.HEVC1792.MaxAllowedFrameQPSt == 0,
		prof.HEVC1792.Available && prof.HEVC1792.EnableLTRStatus == 0)
	fmt.Printf("  Media Topology:    %s\n", prof.Topology.Verdict)
	for _, r := range prof.RejectedEncoders {
		fmt.Printf("    Rejected:        %s: %s\n", r.Encoder, r.Reason)
	}
	fmt.Printf("    Plain HEVC p50:  solo=%.2f ms  dual=(%.2f ms, %.2f ms)  [%s]\n",
		prof.Topology.Plain.SoloP50Ms, prof.Topology.Plain.DualS1P50Ms, prof.Topology.Plain.DualS2P50Ms, prof.Topology.Plain.Verdict)
	fmt.Printf("    LLRC rtvc  p50:  solo=%.2f ms  dual=(%.2f ms, %.2f ms)  [%s]\n",
		prof.Topology.LLRC.SoloP50Ms, prof.Topology.LLRC.DualS1P50Ms, prof.Topology.LLRC.DualS2P50Ms, prof.Topology.LLRC.Verdict)
	fmt.Printf("  Thermal State:     %s\n", prof.Thermal.StateName)
	return nil
}
