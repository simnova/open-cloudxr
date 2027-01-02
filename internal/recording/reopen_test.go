package recording_test

import (
	"bytes"
	"os"
	"path/filepath"
	"testing"

	"github.com/simnova/open-cloudxr/internal/audio"
	"github.com/simnova/open-cloudxr/internal/transport"
)

func TestRecordingReopen(t *testing.T) {
	for _, ext := range []string{".wav", ".pcm", ".jsonl", ".jsonl.gz"} {
		t.Run(ext, func(t *testing.T) {
			dir := t.TempDir()
			path := filepath.Join(dir, "capture"+ext)
			var previous [][]byte
			for i := 0; i < 3; i++ {
				if ext == ".wav" || ext == ".pcm" {
					sink, err := audio.OpenMicSink(path)
					if err != nil {
						t.Fatal(err)
					}
					if _, err := sink.WritePCM16([]int16{int16(i + 1), 23}); err != nil {
						t.Fatal(err)
					}
					if err := sink.Close(); err != nil {
						t.Fatal(err)
					}
				} else {
					tr, err := transport.NewTraceRecorder(10, transport.TraceMeta{}, path)
					if err != nil {
						t.Fatal(err)
					}
					tr.Close()
				}
				data, err := os.ReadFile(path)
				if err != nil {
					t.Fatal(err)
				}
				previous = append(previous, data)
				files, err := filepath.Glob(filepath.Join(dir, "*"))
				if err != nil {
					t.Fatal(err)
				}
				if len(files) != i+1 {
					t.Fatalf("files: %v", files)
				}
				for _, want := range previous {
					found := false
					for _, file := range files {
						got, _ := os.ReadFile(file)
						if bytes.Equal(got, want) {
							found = true
						}
					}
					if !found {
						t.Fatal("previous recording changed")
					}
				}
			}
		})
	}
}

func TestRecordingRejectsSymlinkLoop(t *testing.T) {
	path := filepath.Join(t.TempDir(), "loop.wav")
	if err := os.Symlink(path, path); err != nil {
		t.Skip(err)
	}
	if sink, err := audio.OpenMicSink(path); err == nil {
		sink.Close()
		t.Fatal("accepted symlink loop")
	}
	if tr, err := transport.NewTraceRecorder(10, transport.TraceMeta{}, path); err == nil {
		tr.Close()
		t.Fatal("accepted symlink loop")
	}
	target, err := os.Readlink(path)
	if err != nil || target != path {
		t.Fatal("changed original symlink")
	}
}
