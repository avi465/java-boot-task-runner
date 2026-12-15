# Java Boot & Task Runner

A docked, non-floating VS Code extension combining **IntelliJ-style Run/Debug controls** with **Eclipse Spring Boot Dashboard & Run/Debug Configurations** and a **custom task/command runner**.

## Docked UI Surfaces (No Floating Toolbars)

1. **Always-Visible IntelliJ-Style Status Bar Run Widget**
   - Always visible at the bottom-left even when no editor file is open:
     - `[Config Selector ▾]` • `[Profile]` • `[▶ Run]` • `[🐞 Debug]` • `[↻ Restart]` • `[■ Stop]` • `[⚙ Configure]`

2. **Top Title Bar Debug Controls (Command Center)**
   - Run **Boot Runner: Dock Debug Controls (Top Title Bar / Sidebar)** from the Command Palette or Explorer `...` menu and choose **Top Title Bar (Command Center — IntelliJ style)** to enable `window.commandCenter` and set `debug.toolBarLocation` to `"commandCenter"`, placing VS Code's debug controls directly in the top window title bar.

3. **Editor File Tab Bar (`editor/title`)**
   - Docked **Run**, **Debug**, **Restart**, **Stop**, **Switch Active Configuration**, and **Configure Active Runner** icons directly in the top-right editor tab bar.
   - Keyboard shortcuts: `Ctrl+Alt+R` (Run), `Ctrl+Alt+D` (Debug), `Ctrl+Alt+S` (Stop).

4. **Inline `@SpringBootApplication` CodeLens**
   - Shows `Run | Debug | Profile | Configure` (and `Open Port | Restart | Stop` while running) directly above `@SpringBootApplication` classes in `.java` and `.kt` files.

5. **Explorer Sidebar Panel (`Java Boot & Task Runner`)**
   - Lives directly inside the File Explorer sidebar alongside your workspace files with **Spring Boot Apps**, **Launch Configurations** (`.vscode/launch.json`), and **Command Runner**.

6. **Docked Run/Debug Configuration Editor**
   - Opens as a standard editor tab (not a floating modal) with **Main**, **Spring & Arguments**, and **Environment** tabs, profile chips, JVM/program args, env vars, and one-click **Sync to `.vscode/launch.json`**.

## Workspace Configuration File

User-created configurations, overrides, and custom commands are saved cleanly in `.vscode/eclipse-runner.json`.
