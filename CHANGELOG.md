# Changelog

All notable changes to **Java Boot & Task Runner** are documented in this file.

## [0.2.0] - 2026-12-18

### Added
- **Application Properties Editor**: Discovers, parses, filters, edits, adds, removes, and saves Spring Boot `application*.properties`, `application*.yml`/`yaml`, and `bootstrap*` files across `src/main/resources`, `src/main/resources/config`, `config`, and module roots while preserving comments, separators, indentation, quotes, YAML lists, and line endings.
- **Full `.vscode/launch.json` Property Support**: Loads and saves existing `launch.json` configuration properties (`mainClass`, `projectName`, `vmArgs`, `args`, `cwd`, `hostName`, `port`, `env`) in place while preserving extra fields.
- **Read-Only Discovered Task Inspection**: View auto-discovered Maven/Gradle/npm tasks in the configuration editor and duplicate them into editable custom commands with one click.
- **Run/Debug Dropdown & Task Pickers**: Added `Run Different Task / Configuration...`, `Debug Different Task / Configuration...`, and `Boot Runner: Actions Menu...` (`eclipseBootRunner.moreActions` submenu) to the editor tab bar, Explorer view header, and bottom status bar selector.
- **Unsaved Changes Indicator & Prompts**: Marks the Run/Debug Configurations tab title with `●` whenever edits are pending, prompts before discarding on Cancel/Refresh, and offers Save / Reopen Editor / Don't Save if closed with unsaved changes.
- **Extension Settings Link & Reload Button**: Direct toolbar actions inside the configuration editor to reload from disk or open `eclipseBootRunner.*` settings in VS Code.

### Changed
- **VS Code Theme, Font & Icon Alignment**: Replaced hardcoded colors, font sizes, and emoji glyphs with native VS Code theme variables, live font scaling tokens, high-contrast borders, and monochrome Codicon-style SVG icons and buttons.
- **Tab Bar & Status Bar Controls**: Enabled direct Run / Debug / Restart / Stop + dropdown menu in `editor/title` (`eclipseBootRunner.showEditorTitleActions`, default `true`), added optional `eclipseBootRunner.showEditorTitleRunMenu` (default `false`), and kept `eclipseBootRunner.showStatusBar` (default `true`) independently toggleable.

### Fixed
- Fixed Flexbox vertical shrinking and `overflow: hidden` clipping inside the Run/Debug Configuration editor so all sections, forms, environment variable tables, and property editors remain scrollable and reachable on all viewport sizes (including narrow split panes).
- Fixed Windows drive-letter case matching when merging saved `.vscode/eclipse-runner.json` entries with discovered Spring Boot apps.
- Auto-expanded environment variable tables when existing variables are present.

## [0.1.0] - 2026-12-15

### Added
- Initial release with Explorer Boot Dashboard, IntelliJ-style status bar run toolbar, editor tab bar actions, `@SpringBootApplication` CodeLens, Run/Debug Configuration editor, `.vscode/eclipse-runner.json` persistence, and `.vscode/launch.json` sync.
