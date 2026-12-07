# Security Policy

## Supported Versions

| Version | Supported          |
| ------- | ------------------ |
| 0.x.x   | :white_check_mark: |

## Reporting a Vulnerability

Please report security vulnerabilities by emailing security@echo.system or opening a private security advisory on GitHub.

- **Response Time:** We aim to acknowledge reports within 48 hours.
- **Resolution:** Critical issues will be prioritized and patched in the next release cycle.
- **Disclosure:** We follow responsible disclosure; please allow us time to fix the issue before public disclosure.

## Known Issues & Audits (2026-12-02)

### echo-api (Node.js/Fastify)
- **CRITICAL:** `ws < 8.23.0` - High severity DoS vulnerability via unbounded automatic pong responses (GHSA-37g9-w4hg-h9qr).
  - **Action Required:** Update `ws` to >=8.23.0 immediately.
  - **Paths:** Direct dependency and transitive via `@fastify/websocket`.
- **Audit Command:** `pnpm audit --prod`

### echo-desktop (Tauri/Rust)
- **Audit Command:** `cargo audit` (requires `cargo install cargo-audit`)
- **Status:** Pending automated audit; manual review of Cargo.lock recommended.

### echo (Frontend/Vite)
- **Audit Command:** `pnpm audit --prod`
- **Status:** No known vulnerabilities found as of 2026-12-02.
