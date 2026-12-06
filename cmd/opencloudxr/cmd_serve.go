package main

import (
	"context"
	"flag"
	"fmt"
	"log/slog"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/simnova/open-cloudxr/internal/encoder"
	"github.com/simnova/open-cloudxr/internal/transport"
)

func runServe(args []string) error {
	fs := flag.NewFlagSet("serve", flag.ContinueOnError)
	httpAddr := fs.String("http", ":8080", "TCP address for embedded WebXR viewer and /api/status")
	wtAddr := fs.String("wt", ":4433", "UDP address for HTTP/3 WebTransport /q72b endpoint")
	bitrate := fs.Int("bitrate", 15, "Target HEVC bitrate in Mbps per eye (8..60)")
	foveation := fs.String("foveation", "auto", "Foveation policy: auto, fixed, eye, off")
	testPattern := fs.Bool("test-pattern", false, "Encode and stream live synthetic stereo frames via VideoToolbox")
	if err := fs.Parse(args); err != nil {
		return err
	}

	logger := slog.New(slog.NewTextHandler(os.Stderr, &slog.HandlerOptions{Level: slog.LevelInfo}))

	var enc *encoder.Session
	srv, err := transport.NewServer(transport.ServerConfig{
		HTTPAddr:          *httpAddr,
		WTAddr:            *wtAddr,
		Width:             1792,
		Height:            1792,
		BitrateMbpsPerEye: *bitrate,
		FoveationMode:     *foveation,
		Logger:            logger,
		OnIDRRequest: func() {
			if enc != nil {
				enc.RequestKeyframe()
			}
		},
	})
	if err != nil {
		return err
	}

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	if err = srv.Start(ctx); err != nil {
		return err
	}

	if *testPattern {
		ecfg := encoder.DefaultConfig()
		ecfg.BitrateMbpsPerEye = *bitrate
		enc, err = encoder.Open(ecfg, srv.SendEyeFrame)
		if err != nil {
			_ = srv.Shutdown(context.Background())
			return fmt.Errorf("open VideoToolbox encoder: %w", err)
		}
		defer func() { _ = enc.Close() }()

		go runTestPatternLoop(ctx, srv, enc, logger)
	}

	fmt.Printf("opencloudxr %s listening\n", version)
	fmt.Printf("  Viewer HTTP:       http://%s\n", srv.HTTPAddr())
	fmt.Printf("  WebTransport UDP:  https://%s/q72b\n", srv.WTAddr())
	fmt.Printf("  Cert SHA-256 pin:  %s\n", srv.CertFingerprint())
	fmt.Printf("  Foveation mode:    %s\n", *foveation)
	if *testPattern {
		fmt.Printf("  VideoToolbox:      live 6-DoF 3D Metal stereo demo @ 90 Hz (%d Mbps/eye)\n", *bitrate)
	}
	fmt.Println("\nOpen on Meta Quest Browser (no ADB required):")
	for _, u := range srv.PairingURLs() {
		fmt.Printf("  %s\n", u)
	}
	fmt.Println("\nPress Ctrl-C to stop.")

	<-ctx.Done()
	fmt.Fprintln(os.Stderr, "\nshutting down...")
	shutCtx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	return srv.Shutdown(shutCtx)
}

func runTestPatternLoop(ctx context.Context, srv *transport.Server, enc *encoder.Session, log *slog.Logger) {
	ticker := time.NewTicker(time.Second / 90)
	defer ticker.Stop()

	start := time.Now()
	var pairID uint64
	for {
		select {
		case <-ctx.Done():
			return
		case now := <-ticker.C:
			pairID++
			elapsed := now.Sub(start)
			lC2W, lProj, rC2W, rProj := srv.PrepareStereoPair(pairID)
			scene := srv.DemoSceneParams(float32(elapsed.Seconds()))
			if err := enc.SubmitDemoPair(pairID, elapsed.Microseconds(), scene,
				lC2W, lProj, rC2W, rProj); err != nil && err != encoder.ErrBusy {
				log.Warn("demo render/submit failed", "pair", pairID, "err", err)
			}
		}
	}
}
