BINARY := bin/opencloudxr
VERSION ?= $(shell git describe --tags --always --dirty 2>/dev/null || echo 0.1.0-dev)
COMMIT ?= $(shell git rev-parse --short HEAD 2>/dev/null || echo local)
LDFLAGS := -s -w -X main.version=$(VERSION) -X main.commit=$(COMMIT)
NODE ?= node
STRICT_LINT ?= 0

.PHONY: all build test test-go test-js test-demo test-all hooks lint lint-go lint-metal lint-js bench-go docs probe encode-check serve bench clean clinic-gate clinic-smoke cross-build

all: build test

build:
	@mkdir -p bin
	go build -ldflags "$(LDFLAGS)" -o $(BINARY) ./cmd/opencloudxr
	@echo "Built $(BINARY)"

test: test-go test-js
	@echo "ALL opencloudxr TESTS PASSED"

test-demo:
	cd examples/clinical-exam-demo && pnpm test
	python3 -m unittest discover -s examples/clinical-exam-demo/test -p 'test_*.py'
	@echo "ALL clinical-exam-demo TESTS PASSED"

test-all: test test-demo
	@echo "ALL REPO TESTS PASSED"

# Offline, Quest-free clinical gate: full test suite + build + linux/windows
# cross-builds + init-clinic provisioning + live HTTPS
# auth/pairing/trace/metrics/mic-stream/kick smoke + RIFF/WAVE flush + doc hygiene.
# Zero GPU/encoder hardware and zero perf benchmarks are invoked.
clinic-gate: test build cross-build
	./scripts/clinic-gate.sh

# Only the live smoke check and doc hygiene from clinic-gate. ci.yml runs this
# after the same tests and builds, so the suite is not repeated on a second Mac.
clinic-smoke: build
	./scripts/clinic-gate.sh

# Cross-compile check for the !darwin (Linux/Windows) backends: pure-Go
# CGO-disabled builds must succeed for both target OSes (no binaries kept).
cross-build:
	CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build ./...
	CGO_ENABLED=0 GOOS=windows GOARCH=amd64 go build ./...
	@echo "PASS cross-build (linux/amd64, windows/amd64)"

test-go:
	go vet ./...
	go test -race -count=1 ./...

hooks:
	git config core.hooksPath .githooks
	@echo "Installed .githooks/pre-commit"

test-js:
	$(NODE) scripts/agent-run.mjs node-test -- $(NODE) --test internal/viewer/test/*.test.mjs
	$(NODE) --check internal/viewer/web/q72-viewer.mjs
	$(NODE) --check internal/viewer/web/dashboard-helpers.mjs
	$(NODE) --check internal/viewer/web/q72-reproject.mjs
	$(NODE) --check internal/viewer/web/q72-wire.mjs
	$(NODE) --check internal/viewer/web/iwsdk-input-locomotion.mjs
	$(NODE) --check examples/scenes-server.mjs
	$(NODE) --check examples/mic-stream-client.mjs
	@echo "PASS test-js"

lint: lint-go lint-metal lint-js
	@echo "ALL LINT CHECKS PASSED"

lint-go:
	@unfmt=$$(gofmt -l cmd internal); if [ -n "$$unfmt" ]; then echo "gofmt needed:"; echo "$$unfmt"; exit 1; fi
	go vet ./...
	@if command -v golangci-lint >/dev/null 2>&1; then \
		golangci-lint run; \
	elif [ "$(STRICT_LINT)" = "1" ]; then \
		echo "error: golangci-lint not installed"; exit 1; \
	else \
		echo "skip: golangci-lint not installed (brew install golangci-lint)"; \
	fi
	@if command -v deadcode >/dev/null 2>&1; then \
		deadcode -test ./cmd/opencloudxr; \
	elif [ "$(STRICT_LINT)" = "1" ]; then \
		echo "error: deadcode not installed"; exit 1; \
	else \
		echo "skip: deadcode not installed (go install golang.org/x/tools/cmd/deadcode@latest)"; \
	fi
	@if command -v govulncheck >/dev/null 2>&1; then \
		govulncheck ./...; \
	elif [ "$(STRICT_LINT)" = "1" ]; then \
		echo "error: govulncheck not installed"; exit 1; \
	else \
		echo "skip: govulncheck not installed (go install golang.org/x/vuln/cmd/govulncheck@latest)"; \
	fi

lint-metal:
	@if xcrun -sdk macosx metal --version >/dev/null 2>&1; then \
		mkdir -p build; \
		for f in internal/encoder/shaders/*.metal; do \
			echo "Checking Metal shader $$f"; \
			xcrun -sdk macosx metal -c "$$f" -o "build/$$(basename "$$f").air" || exit 1; \
		done; \
		echo "PASS lint-metal"; \
	else \
		echo "skip: Xcode MetalToolchain not installed (xcodebuild -downloadComponent MetalToolchain)"; \
	fi

lint-js:
	@if command -v biome >/dev/null 2>&1; then \
		biome lint; \
	elif [ "$(STRICT_LINT)" = "1" ]; then \
		echo "error: biome not installed"; exit 1; \
	else \
		echo "skip: biome not installed (brew install biome)"; \
	fi

bench-go:
	go test -run='^$$' -bench=. -benchmem ./internal/controller ./internal/transport

docs:
	@echo "Serving docs site at http://127.0.0.1:4000 (Ctrl-C to stop)"
	python3 -m http.server 4000 --bind 127.0.0.1 --directory docs/site

probe: build
	./$(BINARY) probe

encode-check: build
	./$(BINARY) encode-check

serve: build
	./$(BINARY) serve --test-pattern

bench:
	./bench/run-bench.sh

clean:
	rm -rf bin build bench/fov_rtvc_bench bench/FOV-RTVC-RESULT.json

# The live demo and scripted recordings share the Apple Silicon preset.
DEMO_DIR := examples/clinical-exam-demo
.PHONY: demo-setup demo-doctor demo-check demo demo-record
demo-setup:
	bash $(DEMO_DIR)/demo-setup.sh

demo-doctor:
	cd $(DEMO_DIR) && $(NODE) demo-doctor.mjs $(DEMO_ARGS)

# Verify the full pinned distribution without a headset or network.
demo-check:
	cd $(DEMO_DIR) && $(NODE) demo-assets.mjs --check
	cd $(DEMO_DIR) && .venv-mlx/bin/python demo-models.py --check
	cd $(DEMO_DIR) && .venv-mlx/bin/python test/test_demo_models.py
	cd $(DEMO_DIR) && $(NODE) test/quest-voice-e2e.mjs --scenario scenarios/bedside-rounds/scenario.json --check

demo:
	cd $(DEMO_DIR) && exec $(NODE) demo-launch.mjs

demo-record:
	cd $(DEMO_DIR) && exec $(NODE) demo-launch.mjs --record $(DEMO_ARGS)
