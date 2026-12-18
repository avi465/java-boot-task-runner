# Java Boot & Task Runner

A docked, non-floating VS Code extension combining **Run/Debug controls**, **Spring Boot Dashboard**, an **Application Properties & YAML editor**, and a **custom task/command runner**.

## Features

1. **Editor Tab Bar Controls & Dropdown (`editor/title`)**
   - Direct **Run**, **Debug**, **Restart**, **Stop**, and a **`Boot Runner Menu`** dropdown containing:
     - Run / Debug / Restart / Stop active configuration
     - **Run Different Task / Configuration…** & **Debug Different Task / Configuration…**
     - Switch Active Configuration & Switch Spring Profile
     - Edit Active Configuration
     - New Spring Boot Configuration & New Custom Command
   - Controlled by `eclipseBootRunner.showEditorTitleActions` (default `true`).
   - Optionally place actions inside VS Code's built-in Run dropdown via `eclipseBootRunner.showEditorTitleRunMenu` (default `false`).
   - Keyboard shortcuts: `Ctrl+Alt+R` (Run), `Ctrl+Alt+D` (Debug), `Ctrl+Alt+S` (Stop).

2. **Always-Visible Status Bar Toolbar**
   - Independently toggleable via `eclipseBootRunner.showStatusBar` (default `true`), visible even when no file is open:
     - `[Config + Actions Dropdown ▾]` • `[Profile]` • `[Run]` • `[Debug]` • `[Restart]` • `[Stop]` • `[Configure]`

3. **Explorer Sidebar Dashboard (`Java Boot & Task Runner`)**
   - Docked in the File Explorer sidebar with **Spring Boot Apps**, **Launch Configurations** (`.vscode/launch.json`), and **Command Runner**, plus inline Run/Debug/Edit actions and the **`Boot Runner Menu`** dropdown.

4. **Inline `@SpringBootApplication` CodeLens**
   - Shows `Run | Debug | Profile | Configure` (and `Open Port | Restart | Stop` while running) directly above `@SpringBootApplication` classes in `.java` and `.kt` files.

5. **VS Code-Themed Run/Debug Configuration & Properties Editor**
   - Matches VS Code's active color theme (Light, Dark, High Contrast), fonts, Codicon-style icons, and buttons.
   - Fully scrollable and responsive across wide and narrow split panes.
   - View and edit:
     - **Spring Boot configurations** (build tool, main class, working directory, VM/program args, profiles with chips, port overrides, JDWP port, environment variables)
     - **Existing Spring Boot `application*.properties`, `application*.yml`/`yaml`, and `bootstrap*` files** with search, add/edit/remove, revert, and comment-preserving saves
     - **Existing `.vscode/launch.json` configurations** (`mainClass`, `projectName`, `vmArgs`, `args`, `cwd`, `hostName`, `port`, `env`)
     - **Custom commands** and read-only **discovered Maven/Gradle/npm tasks** (one-click **Duplicate to Edit**)
   - Marks the tab title with `●` when changes are unsaved and prompts to save, discard, or reopen before losing edits.

6. **Top Title Bar Debug Controls (Command Center)**
   - Run **Boot Runner: Dock Debug Controls (Top Title Bar / Sidebar)** to enable `window.commandCenter` and set `debug.toolBarLocation` to `"commandCenter"` for VS Code's built-in debug toolbar during active debugging.

## Configuration File

User-created configurations, overrides, and custom commands are saved in `.vscode/eclipse-runner.json`.
