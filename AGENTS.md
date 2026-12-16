# Custom Repository & Agent Rules

## System Ecosystem & Repository Context
- **`smarter-home`**: The core backend/server and web application frontend repository.
- **`smarter-home-pi`**: The dedicated Raspberry Pi edge controller / hardware daemon repository.
- **`smarter-home-sub`**: The distributed sub-controller / GPIO & IP sensor daemon repository.

All agents working on `smarter-home-pi` must strictly adhere to the following rules:

### 1. Latest Commit Log Rule (`latest.commit.txt`)
- **Rule**: Whenever any changes, new files, or modifications are made to the repository, the agent **must** update [latest.commit.txt](file:///c:/Documents/Development/Repositories/smarter-home-pi/latest.commit.txt) in the repository root directory based on the uncommitted files and current diffs.
- **Format**: The file must be properly formatted for direct use with `git commit -F latest.commit.txt`:
  - A clear, conventional commit subject line (e.g. `feat(controller): ...`, `fix(sensors): ...`).
  - Followed by a blank line.
  - Followed by a detailed bulleted list of changes and components touched.

### 2. File Length & Splitting Rule
- **Rule**: All source code files must be kept concise. If any file exceeds 500 lines of code, it **must** be split into modular files, sub-drivers, or smaller components.

### 3. Hardware Abstraction & Emulation Rule
- **Rule**: All hardware integrations (GPIO, 1-wire, Camera V4L2) must provide graceful software fallback / simulation modes so development and testing can proceed seamlessly on non-Raspberry Pi environments.

### 4. Type Safety, Build & Verification Pipeline
- **Rule**: Every change must be validated with `npm run build` (`tsc`) to ensure 100% type safety and zero compilation errors before concluding any task.
- **Software vs. Hardware Test Separation**: Tests are divided into **Software Tests** (`src/**/*.test.ts`, excluding `*.hardware.test.ts` and `__tests__/hardware/**`) and **Hardware Tests** (`*.hardware.test.ts`, `__tests__/hardware/**`, and physical scripts like `scripts/test_carrier_ir_loopback.mjs`).
- **Software-First Default**: When running verification, always default to **software-only tests first** (`npm test` / `npm run test:software`), which enforce `SIMULATE_HARDWARE=true`, `FORCE_SIMULATION=true`, and `HARDWARE_TESTS=false` so real-world GPIO relays, switches, and IR transmitters are never accidentally actuated.
- **Opt-In Hardware Verification**: Only run `npm run test:hardware` (or `npm run test:all`) when explicitly requested or when intentionally testing connected physical hardware.
