# OpenCloudXR delegation defaults

- Codex leads the work. Set the technical direction, divide the task, define acceptance criteria, and retain responsibility for independent verification, integration, and final judgment.
- Delegate as much substantive work as practical to Muse Spark 1.3 Contributor through OpenCode Go (`opencode-go/muse-spark-1.3-contributor`). Include investigation, implementation, experiments, tests, and evidence collection. Give workers the relevant context, explicit write boundaries, and freedom to choose the approach. Run workers in parallel only when responsibilities are disjoint.
- Ask Grok 4.7 through the Grok CLI (`grok --model grok-4.7`) to independently review substantive changes, challenge assumptions, and identify regressions or missing tests. Provide the actual changes and relevant evidence.
- Return actionable findings to the responsible worker for correction. Take over implementation when the evidence shows the worker cannot resolve the issue or the provider remains unavailable after troubleshooting.
- Preserve others' changes, keep credentials out of prompts and logs, and verify the actual diff and relevant checks before reporting completion. Follow explicit user overrides.
- Use isolated, temporary browser profiles for local testing. On macOS use Chromium with `--use-mock-keychain --password-store=basic`. Never request access to the user’s Keychain or normal browser profile for a test.
- The coordinator owns browser and service lifecycles. Disable workers’ shell access for file-only work. For cleanup, close the named test session or a specific process you launched and verified. Never stop processes by name, pattern, or port.
