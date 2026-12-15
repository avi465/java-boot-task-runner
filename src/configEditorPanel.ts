import * as crypto from 'crypto';
import * as vscode from 'vscode';
import { CommandRunnerConfig, SpringRunnerConfig } from './types';

export type EditableConfig = SpringRunnerConfig | CommandRunnerConfig;

export interface ConfigEditorCallbacks {
  onSave: (config: EditableConfig) => Promise<void>;
  onRun: (config: EditableConfig) => Promise<void>;
  onDebug: (config: EditableConfig) => Promise<void>;
  onDelete: (config: EditableConfig) => Promise<void>;
  onSyncLaunchJson: (config: SpringRunnerConfig) => Promise<void>;
  getConfigsSnapshot: () => {
    configs: EditableConfig[];
    availableProfiles: string[];
    activeId?: string;
    defaultRoot: string;
  };
}

function getNonce(): string {
  return crypto.randomBytes(16).toString('hex');
}

export class ConfigEditorPanel {
  private static currentPanel: vscode.WebviewPanel | undefined;
  private static latestCallbacks: ConfigEditorCallbacks | undefined;

  public static open(
    selectedConfig: EditableConfig,
    callbacks: ConfigEditorCallbacks
  ): void {
    ConfigEditorPanel.latestCallbacks = callbacks;
    const snapshot = callbacks.getConfigsSnapshot();

    // Ensure a newly created unsaved draft is included in the left-side list
    const hasSelected = snapshot.configs.some((c) => c.id === selectedConfig.id);
    const configs = hasSelected
      ? snapshot.configs
      : [...snapshot.configs, selectedConfig];

    const payload = {
      configs,
      selectedId: selectedConfig.id,
      activeId: snapshot.activeId,
      availableProfiles: snapshot.availableProfiles,
      defaultRoot: snapshot.defaultRoot,
    };

    if (ConfigEditorPanel.currentPanel) {
      ConfigEditorPanel.currentPanel.reveal(vscode.ViewColumn.Active);
      void ConfigEditorPanel.currentPanel.webview.postMessage({
        type: 'hydrate',
        payload,
      });
      return;
    }

    const panel = vscode.window.createWebviewPanel(
      'eclipseBootRunnerConfig',
      'Run/Debug Configurations',
      vscode.ViewColumn.Active,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
      }
    );

    ConfigEditorPanel.currentPanel = panel;
    panel.webview.html = ConfigEditorPanel.renderHtml(panel.webview, payload);

    panel.onDidDispose(() => {
      ConfigEditorPanel.currentPanel = undefined;
    });

    panel.webview.onDidReceiveMessage(
      async (msg: {
        type: string;
        payload?: EditableConfig;
        configs?: EditableConfig[];
        closeAfter?: boolean;
      }) => {
        const cb = ConfigEditorPanel.latestCallbacks;
        if (!cb) return;

        if (msg.type === 'cancel') {
          panel.dispose();
          return;
        }

        if (msg.type === 'saveMany' && Array.isArray(msg.configs)) {
          for (const cfg of msg.configs) {
            await cb.onSave(cfg);
          }
          if (msg.closeAfter) {
            panel.dispose();
          } else {
            const fresh = cb.getConfigsSnapshot();
            void panel.webview.postMessage({
              type: 'savedAck',
              payload: {
                configs: fresh.configs,
                activeId: fresh.activeId,
              },
            });
            vscode.window.setStatusBarMessage(
              'Run/Debug Configurations saved',
              2500
            );
          }
          return;
        }

        if (!msg.payload) return;
        const target = msg.payload;

        if (msg.type === 'run') {
          await cb.onSave(target);
          await cb.onRun(target);
        } else if (msg.type === 'debug') {
          await cb.onSave(target);
          await cb.onDebug(target);
        } else if (msg.type === 'syncLaunch' && target.kind === 'spring') {
          await cb.onSave(target);
          await cb.onSyncLaunchJson(target);
        } else if (msg.type === 'delete') {
          await cb.onDelete(target);
          const fresh = cb.getConfigsSnapshot();
          void panel.webview.postMessage({
            type: 'hydrate',
            payload: {
              configs: fresh.configs,
              selectedId: fresh.configs[0]?.id,
              activeId: fresh.activeId,
              availableProfiles: fresh.availableProfiles,
              defaultRoot: fresh.defaultRoot,
            },
          });
        }
      }
    );
  }

  private static renderHtml(
    webview: vscode.Webview,
    initialData: {
      configs: EditableConfig[];
      selectedId?: string;
      activeId?: string;
      availableProfiles: string[];
      defaultRoot: string;
    }
  ): string {
    const nonce = getNonce();
    const initialJson = JSON.stringify(initialData).replace(/</g, '\\u003c');

    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Run/Debug Configurations</title>
  <style>
    :root {
      color-scheme: light dark;
      --ij-border: var(--vscode-panel-border, rgba(128, 128, 128, 0.28));
      --ij-sidebar-bg: var(--vscode-sideBar-background, var(--vscode-editor-background));
      --ij-input-bg: var(--vscode-input-background);
      --ij-input-fg: var(--vscode-input-foreground);
      --ij-input-border: var(--vscode-input-border, rgba(128, 128, 128, 0.35));
      --ij-focus: var(--vscode-focusBorder, #3574f0);
      --ij-hover: var(--vscode-list-hoverBackground, rgba(128, 128, 128, 0.14));
      --ij-selected: var(--vscode-list-activeSelectionBackground, #2e436e);
      --ij-selected-fg: var(--vscode-list-activeSelectionForeground, #ffffff);
      --ij-muted: var(--vscode-descriptionForeground);
    }

    * {
      box-sizing: border-box;
    }

    html, body {
      height: 100%;
      margin: 0;
      padding: 0;
      font-family: var(--vscode-font-family);
      font-size: 13px;
      color: var(--vscode-foreground);
      background: var(--vscode-editor-background);
      overflow: hidden;
    }

    .shell {
      display: flex;
      flex-direction: column;
      height: 100vh;
    }

    .workspace {
      display: flex;
      flex: 1;
      min-height: 0;
    }

    /* Left IntelliJ Tree Sidebar */
    .left-pane {
      width: 270px;
      min-width: 220px;
      max-width: 360px;
      background: var(--ij-sidebar-bg);
      border-right: 1px solid var(--ij-border);
      display: flex;
      flex-direction: column;
    }

    .left-toolbar {
      display: flex;
      align-items: center;
      gap: 4px;
      padding: 8px 10px;
      border-bottom: 1px solid var(--ij-border);
    }

    .icon-btn {
      background: transparent;
      color: var(--vscode-foreground);
      border: 1px solid transparent;
      border-radius: 4px;
      height: 26px;
      padding: 0 8px;
      cursor: pointer;
      font-size: 12px;
      display: inline-flex;
      align-items: center;
      gap: 4px;
    }
    .icon-btn:hover:not(:disabled) {
      background: var(--ij-hover);
      border-color: var(--ij-border);
    }
    .icon-btn:disabled {
      opacity: 0.4;
      cursor: default;
    }

    .add-menu-wrap {
      position: relative;
    }
    .add-dropdown {
      position: absolute;
      top: 30px;
      left: 0;
      min-width: 185px;
      background: var(--vscode-menu-background, var(--ij-sidebar-bg));
      color: var(--vscode-menu-foreground, var(--vscode-foreground));
      border: 1px solid var(--ij-border);
      border-radius: 6px;
      box-shadow: 0 6px 18px rgba(0, 0, 0, 0.28);
      padding: 4px;
      z-index: 20;
      display: none;
    }
    .add-dropdown.open {
      display: block;
    }
    .add-dropdown button {
      width: 100%;
      text-align: left;
      background: transparent;
      color: inherit;
      border: none;
      border-radius: 4px;
      padding: 7px 10px;
      cursor: pointer;
      font-size: 12px;
    }
    .add-dropdown button:hover {
      background: var(--ij-selected);
      color: var(--ij-selected-fg);
    }

    .filter-box {
      padding: 8px 10px;
      border-bottom: 1px solid var(--ij-border);
    }
    .filter-box input {
      width: 100%;
      padding: 5px 8px;
      border-radius: 4px;
      border: 1px solid var(--ij-input-border);
      background: var(--ij-input-bg);
      color: var(--ij-input-fg);
      font-size: 12px;
    }

    .tree-list {
      flex: 1;
      overflow-y: auto;
      padding: 6px 0;
    }

    .tree-group-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 6px 12px 4px;
      font-size: 11px;
      font-weight: 600;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      color: var(--ij-muted);
      user-select: none;
    }

    .tree-item {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 6px 14px 6px 20px;
      cursor: pointer;
      font-size: 12.5px;
      user-select: none;
      border-left: 2px solid transparent;
    }
    .tree-item:hover {
      background: var(--ij-hover);
    }
    .tree-item.selected {
      background: var(--ij-selected);
      color: var(--ij-selected-fg);
      border-left-color: var(--ij-focus);
    }
    .tree-item-main {
      display: flex;
      align-items: center;
      gap: 7px;
      min-width: 0;
      flex: 1;
    }
    .tree-item-name {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .badge {
      font-size: 10px;
      padding: 1px 6px;
      border-radius: 10px;
      background: var(--vscode-badge-background);
      color: var(--vscode-badge-foreground);
      flex-shrink: 0;
    }
    .dirty-dot {
      color: var(--vscode-gitDecoration-modifiedResourceForeground, #e2c08d);
      font-weight: 700;
    }

    /* Right IntelliJ Form Pane */
    .right-pane {
      flex: 1;
      display: flex;
      flex-direction: column;
      min-width: 0;
      overflow-y: auto;
      padding: 16px 24px 28px;
    }

    .empty-state {
      margin: auto;
      text-align: center;
      color: var(--ij-muted);
      max-width: 340px;
    }

    .name-bar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 14px;
      padding-bottom: 14px;
      border-bottom: 1px solid var(--ij-border);
      margin-bottom: 16px;
      flex-wrap: wrap;
    }
    .name-field {
      display: flex;
      align-items: center;
      gap: 10px;
      flex: 1;
      min-width: 240px;
    }
    .name-field label {
      font-weight: 600;
      white-space: nowrap;
    }
    .name-field input {
      flex: 1;
      max-width: 340px;
    }

    .quick-actions {
      display: flex;
      align-items: center;
      gap: 6px;
      flex-wrap: wrap;
    }

    .btn {
      border: 1px solid var(--ij-border);
      background: var(--vscode-button-secondaryBackground);
      color: var(--vscode-button-secondaryForeground);
      border-radius: 4px;
      padding: 5px 12px;
      cursor: pointer;
      font-family: inherit;
      font-size: 12px;
      font-weight: 500;
    }
    .btn:hover:not(:disabled) {
      background: var(--vscode-button-secondaryHoverBackground);
    }
    .btn.primary {
      background: var(--vscode-button-background);
      color: var(--vscode-button-foreground);
      border-color: transparent;
    }
    .btn.primary:hover:not(:disabled) {
      background: var(--vscode-button-hoverBackground);
    }
    .btn.run {
      background: #2e7d32;
      color: #ffffff;
      border-color: transparent;
    }
    .btn.run:hover {
      background: #256628;
    }
    .btn:disabled {
      opacity: 0.45;
      cursor: default;
    }

    /* IntelliJ Section Cards */
    .section {
      border: 1px solid var(--ij-border);
      border-radius: 6px;
      margin-bottom: 14px;
      overflow: hidden;
    }
    .section-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 8px 14px;
      background: var(--ij-sidebar-bg);
      border-bottom: 1px solid var(--ij-border);
      font-weight: 600;
      font-size: 12px;
    }
    .section-body {
      padding: 14px 16px;
      display: flex;
      flex-direction: column;
      gap: 11px;
    }

    .form-row {
      display: grid;
      grid-template-columns: 165px 1fr;
      align-items: center;
      gap: 12px;
    }
    .form-row.top-align {
      align-items: start;
    }
    .form-label {
      font-size: 12.5px;
      color: var(--vscode-foreground);
    }
    .form-label small {
      display: block;
      font-size: 11px;
      color: var(--ij-muted);
      margin-top: 2px;
    }

    input[type="text"],
    input[type="number"],
    select,
    textarea {
      width: 100%;
      padding: 6px 9px;
      border-radius: 4px;
      border: 1px solid var(--ij-input-border);
      background: var(--ij-input-bg);
      color: var(--ij-input-fg);
      font-family: var(--vscode-editor-font-family, monospace);
      font-size: 12px;
    }
    input:focus, select:focus, textarea:focus {
      outline: none;
      border-color: var(--ij-focus);
      box-shadow: 0 0 0 1px var(--ij-focus);
    }

    .inline-group {
      display: flex;
      align-items: center;
      gap: 8px;
    }
    .inline-group > input {
      flex: 1;
    }

    .chips {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
      margin-bottom: 6px;
    }
    .chip {
      padding: 3px 10px;
      border-radius: 12px;
      font-size: 11px;
      border: 1px solid var(--ij-border);
      background: var(--ij-sidebar-bg);
      color: var(--vscode-foreground);
      cursor: pointer;
      user-select: none;
    }
    .chip.selected {
      background: var(--ij-focus);
      color: #ffffff;
      border-color: var(--ij-focus);
    }

    .env-box {
      border: 1px solid var(--ij-border);
      border-radius: 4px;
      padding: 8px;
      background: var(--ij-sidebar-bg);
      margin-top: 6px;
    }
    .env-table {
      width: 100%;
      border-collapse: collapse;
      margin-bottom: 8px;
    }
    .env-table th {
      text-align: left;
      font-size: 11px;
      color: var(--ij-muted);
      padding: 3px 4px;
      font-weight: 600;
    }
    .env-table td {
      padding: 3px 4px;
    }

    .checkbox-line {
      display: inline-flex;
      align-items: center;
      gap: 7px;
      cursor: pointer;
      font-size: 12.5px;
    }

    /* Bottom IntelliJ Dialog Footer */
    .footer {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 10px 18px;
      border-top: 1px solid var(--ij-border);
      background: var(--ij-sidebar-bg);
    }
    .footer-hint {
      font-size: 11.5px;
      color: var(--ij-muted);
    }
    .footer-buttons {
      display: flex;
      gap: 8px;
    }
  </style>
</head>
<body>
  <div class="shell">
    <div class="workspace">
      <aside class="left-pane">
        <div class="left-toolbar">
          <div class="add-menu-wrap">
            <button id="btnAddMenu" class="icon-btn" title="Add New Configuration">+ Add</button>
            <div id="addDropdown" class="add-dropdown">
              <button type="button" data-create="spring">Spring Boot</button>
              <button type="button" data-create="command">Shell / Command</button>
            </div>
          </div>
          <button id="btnDuplicate" class="icon-btn" title="Copy Configuration">Copy</button>
          <button id="btnDelete" class="icon-btn" title="Remove Configuration">Remove</button>
        </div>
        <div class="filter-box">
          <input id="filterInput" type="text" placeholder="Filter configurations..." />
        </div>
        <div id="treeList" class="tree-list"></div>
      </aside>

      <main id="rightPane" class="right-pane"></main>
    </div>

    <footer class="footer">
      <div id="footerStatus" class="footer-hint">Stored in .vscode/eclipse-runner.json</div>
      <div class="footer-buttons">
        <button id="btnOk" class="btn primary">OK</button>
        <button id="btnCancel" class="btn">Cancel</button>
        <button id="btnApply" class="btn" disabled>Apply</button>
      </div>
    </footer>
  </div>

  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    let appState = ${initialJson};
    let configs = (appState.configs || []).map((c) => structuredClone(c));
    let selectedId = appState.selectedId || configs[0]?.id;
    let activeId = appState.activeId;
    let availableProfiles = appState.availableProfiles || [];
    let defaultRoot = appState.defaultRoot || '';
    let filterText = '';
    let dirtyIds = new Set();
    let envExpanded = false;

    const treeListEl = document.getElementById('treeList');
    const rightPaneEl = document.getElementById('rightPane');
    const btnApply = document.getElementById('btnApply');
    const btnDuplicate = document.getElementById('btnDuplicate');
    const btnDelete = document.getElementById('btnDelete');
    const footerStatus = document.getElementById('footerStatus');
    const addDropdown = document.getElementById('addDropdown');

    function escapeHtml(str) {
      return String(str ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
    }

    function getSelected() {
      return configs.find((c) => c.id === selectedId);
    }

    function markDirty(id) {
      dirtyIds.add(id);
      updateFooterButtons();
      renderLeftTree();
    }

    function updateFooterButtons() {
      const hasDirty = dirtyIds.size > 0;
      btnApply.disabled = !hasDirty;
      footerStatus.textContent = hasDirty
        ? 'Unsaved changes (' + dirtyIds.size + ') — click Apply or OK'
        : 'Stored in .vscode/eclipse-runner.json';

      const sel = getSelected();
      btnDuplicate.disabled = !sel;
      btnDelete.disabled = !sel;
    }

    function renderLeftTree() {
      const q = filterText.trim().toLowerCase();
      const filtered = configs.filter((c) => {
        if (!q) return true;
        return (
          (c.name || '').toLowerCase().includes(q) ||
          (c.mainClass || '').toLowerCase().includes(q) ||
          (c.command || '').toLowerCase().includes(q)
        );
      });

      const springItems = filtered.filter((c) => c.kind === 'spring');
      const cmdItems = filtered.filter((c) => c.kind !== 'spring');

      let html = '';
      if (springItems.length > 0) {
        html += '<div class="tree-group-header"><span>Spring Boot</span><span>' + springItems.length + '</span></div>';
        for (const item of springItems) {
          html += renderTreeRow(item, '🍃');
        }
      }
      if (cmdItems.length > 0) {
        html += '<div class="tree-group-header"><span>Shell / Command</span><span>' + cmdItems.length + '</span></div>';
        for (const item of cmdItems) {
          html += renderTreeRow(item, '❯_');
        }
      }

      if (!html) {
        html = '<div style="padding:16px;color:var(--ij-muted);font-size:12px;">No matching configurations.</div>';
      }

      treeListEl.innerHTML = html;
      treeListEl.querySelectorAll('.tree-item').forEach((el) => {
        el.addEventListener('click', () => {
          selectedId = el.dataset.id;
          renderLeftTree();
          renderRightPane();
          updateFooterButtons();
        });
      });
    }

    function renderTreeRow(item, glyph) {
      const isSelected = item.id === selectedId;
      const isActive = item.id === activeId;
      const isDirty = dirtyIds.has(item.id);
      const prof = item.kind === 'spring' && item.profiles?.length ? item.profiles.join(',') : '';
      return \`
        <div class="tree-item \${isSelected ? 'selected' : ''}" data-id="\${escapeHtml(item.id)}">
          <div class="tree-item-main">
            <span>\${glyph}</span>
            <span class="tree-item-name">\${escapeHtml(item.name)}\${isDirty ? ' <span class="dirty-dot">*</span>' : ''}</span>
          </div>
          \${prof ? '<span class="badge">' + escapeHtml(prof) + '</span>' : (isActive ? '<span class="badge">active</span>' : '')}
        </div>
      \`;
    }

    function formatEnvInline(envObj) {
      return Object.entries(envObj || {})
        .map(([k, v]) => k + '=' + v)
        .join('; ');
    }

    function parseEnvInline(text) {
      const env = {};
      for (const part of String(text || '').split(';')) {
        const trimmed = part.trim();
        if (!trimmed) continue;
        const eq = trimmed.indexOf('=');
        if (eq > 0) {
          const k = trimmed.slice(0, eq).trim();
          const v = trimmed.slice(eq + 1).trim();
          if (k) env[k] = v;
        }
      }
      return env;
    }

    function renderRightPane() {
      const cfg = getSelected();
      if (!cfg) {
        rightPaneEl.innerHTML = \`
          <div class="empty-state">
            <h3>No Configuration Selected</h3>
            <p>Select a Spring Boot or Command configuration on the left, or click <strong>+ Add</strong> to create one.</p>
          </div>
        \`;
        return;
      }

      const isSpring = cfg.kind === 'spring';
      const envInline = formatEnvInline(cfg.env);

      if (isSpring) {
        const selectedSet = new Set(cfg.profiles || []);
        const chipsHtml = availableProfiles.length
          ? '<div class="chips">' + availableProfiles.map((p) =>
              '<span class="chip ' + (selectedSet.has(p) ? 'selected' : '') + '" data-prof="' + escapeHtml(p) + '">' + escapeHtml(p) + '</span>'
            ).join('') + '</div>'
          : '';

        rightPaneEl.innerHTML = \`
          <div class="name-bar">
            <div class="name-field">
              <label for="fName">Name:</label>
              <input id="fName" type="text" value="\${escapeHtml(cfg.name)}" />
            </div>
            <div class="quick-actions">
              <button id="btnRunNow" class="btn run">▶ Run</button>
              <button id="btnDebugNow" class="btn">🐞 Debug</button>
              <button id="btnSyncLaunch" class="btn">Sync launch.json</button>
            </div>
          </div>

          <div class="section">
            <div class="section-header"><span>Build and run</span></div>
            <div class="section-body">
              <div class="form-row">
                <div class="form-label">Launcher / Build tool</div>
                <select id="fBuildTool">
                  <option value="auto" \${cfg.buildTool === 'auto' ? 'selected' : ''}>auto (detect mvnw / gradlew)</option>
                  <option value="mvnw" \${cfg.buildTool === 'mvnw' ? 'selected' : ''}>mvnw (Maven Wrapper)</option>
                  <option value="mvn" \${cfg.buildTool === 'mvn' ? 'selected' : ''}>mvn (System Maven)</option>
                  <option value="gradlew" \${cfg.buildTool === 'gradlew' ? 'selected' : ''}>gradlew (Gradle Wrapper)</option>
                  <option value="gradle" \${cfg.buildTool === 'gradle' ? 'selected' : ''}>gradle (System Gradle)</option>
                  <option value="java" \${cfg.buildTool === 'java' ? 'selected' : ''}>java (Direct)</option>
                </select>
              </div>
              <div class="form-row">
                <div class="form-label">Main class</div>
                <input id="fMainClass" type="text" value="\${escapeHtml(cfg.mainClass)}" placeholder="com.example.Application" />
              </div>
              <div class="form-row">
                <div class="form-label">Working directory</div>
                <input id="fModuleDir" type="text" value="\${escapeHtml(cfg.moduleDir)}" />
              </div>
              <div class="form-row">
                <div class="form-label">VM options</div>
                <input id="fVmArgs" type="text" value="\${escapeHtml((cfg.vmArgs || []).join(' '))}" placeholder="-Xmx512m -Dspring.output.ansi.enabled=ALWAYS" />
              </div>
              <div class="form-row">
                <div class="form-label">Program arguments</div>
                <input id="fProgramArgs" type="text" value="\${escapeHtml((cfg.programArgs || []).join(' '))}" placeholder="--debug" />
              </div>
              <div class="form-row top-align">
                <div class="form-label">Environment variables<small>KEY=VALUE; KEY2=VALUE2</small></div>
                <div>
                  <div class="inline-group">
                    <input id="fEnvInline" type="text" value="\${escapeHtml(envInline)}" placeholder="SPRING_PROFILES_ACTIVE=dev; DB_PORT=5432" />
                    <button id="btnToggleEnv" type="button" class="btn">\${envExpanded ? 'Hide Table' : 'Edit Table'}</button>
                  </div>
                  <div id="envBox" class="env-box" style="display:\${envExpanded ? 'block' : 'none'}"></div>
                </div>
              </div>
            </div>
          </div>

          <div class="section">
            <div class="section-header"><span>Spring Boot</span></div>
            <div class="section-body">
              <div class="form-row top-align">
                <div class="form-label">Active profiles</div>
                <div>
                  \${chipsHtml}
                  <input id="fProfiles" type="text" value="\${escapeHtml((cfg.profiles || []).join(', '))}" placeholder="dev, local" />
                </div>
              </div>
              <div class="form-row">
                <div class="form-label">Server port override</div>
                <input id="fPort" type="number" value="\${cfg.port ?? ''}" placeholder="Default from application.yml / 8080" />
              </div>
              <div class="form-row">
                <div class="form-label">JDWP debug port</div>
                <input id="fJdwpPort" type="number" value="\${cfg.jdwpPort ?? ''}" placeholder="5005" />
              </div>
            </div>
          </div>

          <div class="section">
            <div class="section-header"><span>Logs &amp; Launch Options</span></div>
            <div class="section-body">
              <label class="checkbox-line">
                <input id="fClear" type="checkbox" \${cfg.clearBeforeRun !== false ? 'checked' : ''} />
                <span>Clear console before launch</span>
              </label>
              <label class="checkbox-line">
                <input id="fBrowser" type="checkbox" \${cfg.autoOpenBrowser ? 'checked' : ''} />
                <span>Open browser when Spring Boot HTTP port starts</span>
              </label>
            </div>
          </div>
        \`;
      } else {
        rightPaneEl.innerHTML = \`
          <div class="name-bar">
            <div class="name-field">
              <label for="fName">Name:</label>
              <input id="fName" type="text" value="\${escapeHtml(cfg.name)}" />
            </div>
            <div class="quick-actions">
              <button id="btnRunNow" class="btn run">▶ Run</button>
            </div>
          </div>

          <div class="section">
            <div class="section-header"><span>Execute</span></div>
            <div class="section-body">
              <div class="form-row">
                <div class="form-label">Script / Command</div>
                <input id="fCommand" type="text" value="\${escapeHtml(cfg.command)}" placeholder="./mvnw clean test -DskipITs" />
              </div>
              <div class="form-row">
                <div class="form-label">Working directory</div>
                <input id="fCwd" type="text" value="\${escapeHtml(cfg.cwd)}" />
              </div>
              <div class="form-row top-align">
                <div class="form-label">Environment variables<small>KEY=VALUE; KEY2=VALUE2</small></div>
                <div>
                  <div class="inline-group">
                    <input id="fEnvInline" type="text" value="\${escapeHtml(envInline)}" placeholder="NODE_ENV=production" />
                    <button id="btnToggleEnv" type="button" class="btn">\${envExpanded ? 'Hide Table' : 'Edit Table'}</button>
                  </div>
                  <div id="envBox" class="env-box" style="display:\${envExpanded ? 'block' : 'none'}"></div>
                </div>
              </div>
            </div>
          </div>

          <div class="section">
            <div class="section-header"><span>Options</span></div>
            <div class="section-body">
              <label class="checkbox-line">
                <input id="fClear" type="checkbox" \${cfg.clearBeforeRun !== false ? 'checked' : ''} />
                <span>Clear console before launch</span>
              </label>
            </div>
          </div>
        \`;
      }

      bindRightPaneEvents(cfg);
      if (envExpanded) {
        renderEnvTable(cfg);
      }
    }

    function renderEnvTable(cfg) {
      const box = document.getElementById('envBox');
      if (!box) return;
      const entries = Object.entries(cfg.env || {});
      box.innerHTML = \`
        <table class="env-table">
          <thead><tr><th>Name</th><th>Value</th><th style="width:65px"></th></tr></thead>
          <tbody id="envTbody"></tbody>
        </table>
        <button id="btnAddEnvRow" type="button" class="btn">+ Add Variable</button>
      \`;

      const tbody = document.getElementById('envTbody');
      const syncFromTable = () => {
        const nextEnv = {};
        tbody.querySelectorAll('tr').forEach((tr) => {
          const k = tr.querySelector('.ek').value.trim();
          const v = tr.querySelector('.ev').value;
          if (k) nextEnv[k] = v;
        });
        cfg.env = nextEnv;
        const inlineEl = document.getElementById('fEnvInline');
        if (inlineEl) inlineEl.value = formatEnvInline(nextEnv);
        markDirty(cfg.id);
      };

      const addRow = (k = '', v = '') => {
        const tr = document.createElement('tr');
        tr.innerHTML = \`
          <td><input type="text" class="ek" value="\${escapeHtml(k)}" placeholder="KEY" /></td>
          <td><input type="text" class="ev" value="\${escapeHtml(v)}" placeholder="VALUE" /></td>
          <td><button type="button" class="btn btn-rm">Remove</button></td>
        \`;
        tr.querySelector('.ek').addEventListener('input', syncFromTable);
        tr.querySelector('.ev').addEventListener('input', syncFromTable);
        tr.querySelector('.btn-rm').addEventListener('click', () => {
          tr.remove();
          syncFromTable();
        });
        tbody.appendChild(tr);
      };

      if (entries.length === 0) {
        addRow();
      } else {
        entries.forEach(([k, v]) => addRow(k, v));
      }

      document.getElementById('btnAddEnvRow').addEventListener('click', () => addRow());
    }

    function bindRightPaneEvents(cfg) {
      const bindInput = (id, handler) => {
        const el = document.getElementById(id);
        if (!el) return;
        el.addEventListener('input', () => {
          handler(el);
          markDirty(cfg.id);
        });
      };
      const bindChange = (id, handler) => {
        const el = document.getElementById(id);
        if (!el) return;
        el.addEventListener('change', () => {
          handler(el);
          markDirty(cfg.id);
        });
      };

      bindInput('fName', (el) => { cfg.name = el.value; });
      bindChange('fClear', (el) => { cfg.clearBeforeRun = el.checked; });
      bindInput('fEnvInline', (el) => {
        cfg.env = parseEnvInline(el.value);
        if (envExpanded) renderEnvTable(cfg);
      });

      const toggleEnvBtn = document.getElementById('btnToggleEnv');
      if (toggleEnvBtn) {
        toggleEnvBtn.addEventListener('click', () => {
          envExpanded = !envExpanded;
          const box = document.getElementById('envBox');
          box.style.display = envExpanded ? 'block' : 'none';
          toggleEnvBtn.textContent = envExpanded ? 'Hide Table' : 'Edit Table';
          if (envExpanded) renderEnvTable(cfg);
        });
      }

      document.getElementById('btnRunNow')?.addEventListener('click', () => {
        cfg.name = (cfg.name || '').trim() || 'Runner';
        dirtyIds.delete(cfg.id);
        updateFooterButtons();
        vscode.postMessage({ type: 'run', payload: cfg });
      });

      if (cfg.kind === 'spring') {
        bindChange('fBuildTool', (el) => { cfg.buildTool = el.value; });
        bindInput('fMainClass', (el) => { cfg.mainClass = el.value.trim(); });
        bindInput('fModuleDir', (el) => { cfg.moduleDir = el.value.trim(); });
        bindInput('fVmArgs', (el) => {
          cfg.vmArgs = el.value.split(/\\s+/).map((s) => s.trim()).filter(Boolean);
        });
        bindInput('fProgramArgs', (el) => {
          cfg.programArgs = el.value.split(/\\s+/).map((s) => s.trim()).filter(Boolean);
        });
        bindInput('fProfiles', (el) => {
          cfg.profiles = el.value.split(',').map((s) => s.trim()).filter(Boolean);
          const set = new Set(cfg.profiles);
          rightPaneEl.querySelectorAll('.chip').forEach((chip) => {
            chip.classList.toggle('selected', set.has(chip.dataset.prof));
          });
          renderLeftTree();
        });
        bindInput('fPort', (el) => {
          const v = Number.parseInt(el.value, 10);
          cfg.port = Number.isFinite(v) && v > 0 ? v : undefined;
        });
        bindInput('fJdwpPort', (el) => {
          const v = Number.parseInt(el.value, 10);
          cfg.jdwpPort = Number.isFinite(v) && v > 0 ? v : undefined;
        });
        bindChange('fBrowser', (el) => { cfg.autoOpenBrowser = el.checked; });

        rightPaneEl.querySelectorAll('.chip').forEach((chip) => {
          chip.addEventListener('click', () => {
            const prof = chip.dataset.prof;
            const list = [...(cfg.profiles || [])];
            const idx = list.indexOf(prof);
            if (idx >= 0) {
              list.splice(idx, 1);
              chip.classList.remove('selected');
            } else {
              list.push(prof);
              chip.classList.add('selected');
            }
            cfg.profiles = list;
            document.getElementById('fProfiles').value = list.join(', ');
            markDirty(cfg.id);
          });
        });

        document.getElementById('btnDebugNow')?.addEventListener('click', () => {
          cfg.name = (cfg.name || '').trim() || 'Spring Boot App';
          dirtyIds.delete(cfg.id);
          updateFooterButtons();
          vscode.postMessage({ type: 'debug', payload: cfg });
        });
        document.getElementById('btnSyncLaunch')?.addEventListener('click', () => {
          dirtyIds.delete(cfg.id);
          updateFooterButtons();
          vscode.postMessage({ type: 'syncLaunch', payload: cfg });
        });
      } else {
        bindInput('fCommand', (el) => { cfg.command = el.value; });
        bindInput('fCwd', (el) => { cfg.cwd = el.value.trim(); });
      }
    }

    // Left toolbar actions
    document.getElementById('btnAddMenu').addEventListener('click', (e) => {
      e.stopPropagation();
      addDropdown.classList.toggle('open');
    });
    document.addEventListener('click', () => addDropdown.classList.remove('open'));

    addDropdown.querySelectorAll('button').forEach((btn) => {
      btn.addEventListener('click', () => {
        const kind = btn.dataset.create;
        const id = (kind === 'spring' ? 'spring:custom:' : 'cmd:') + crypto.randomUUID();
        const created = kind === 'spring'
          ? {
              id,
              kind: 'spring',
              name: 'Unnamed Spring App',
              mainClass: 'com.example.Application',
              moduleDir: defaultRoot,
              buildTool: 'auto',
              profiles: [],
              vmArgs: [],
              programArgs: [],
              env: {},
              autoOpenBrowser: false,
              clearBeforeRun: true,
              source: 'user',
            }
          : {
              id,
              kind: 'command',
              name: 'Unnamed Command',
              command: '',
              cwd: defaultRoot,
              env: {},
              clearBeforeRun: true,
              source: 'user',
            };
        configs.push(created);
        selectedId = created.id;
        markDirty(created.id);
        renderRightPane();
      });
    });

    btnDuplicate.addEventListener('click', () => {
      const sel = getSelected();
      if (!sel) return;
      const copy = structuredClone(sel);
      copy.id = sel.kind + ':custom:' + crypto.randomUUID();
      copy.name = sel.name + ' (Copy)';
      copy.source = 'user';
      configs.push(copy);
      selectedId = copy.id;
      markDirty(copy.id);
      renderRightPane();
    });

    btnDelete.addEventListener('click', () => {
      const sel = getSelected();
      if (!sel) return;
      if (dirtyIds.has(sel.id) && !appState.configs.some((c) => c.id === sel.id)) {
        // Unsaved draft removed locally
        configs = configs.filter((c) => c.id !== sel.id);
        dirtyIds.delete(sel.id);
        selectedId = configs[0]?.id;
        renderLeftTree();
        renderRightPane();
        updateFooterButtons();
        return;
      }
      vscode.postMessage({ type: 'delete', payload: sel });
    });

    document.getElementById('filterInput').addEventListener('input', (e) => {
      filterText = e.target.value;
      renderLeftTree();
    });

    function saveDirty(closeAfter) {
      const toSave = configs
        .filter((c) => dirtyIds.has(c.id))
        .map((c) => ({ ...c, name: (c.name || '').trim() || 'Runner' }));
      if (toSave.length === 0) {
        if (closeAfter) vscode.postMessage({ type: 'cancel' });
        return;
      }
      vscode.postMessage({ type: 'saveMany', configs: toSave, closeAfter });
    }

    document.getElementById('btnApply').addEventListener('click', () => saveDirty(false));
    document.getElementById('btnOk').addEventListener('click', () => saveDirty(true));
    document.getElementById('btnCancel').addEventListener('click', () => {
      vscode.postMessage({ type: 'cancel' });
    });

    window.addEventListener('message', (event) => {
      const msg = event.data;
      if (msg.type === 'hydrate') {
        appState = msg.payload;
        configs = (appState.configs || []).map((c) => structuredClone(c));
        selectedId = appState.selectedId || configs[0]?.id;
        activeId = appState.activeId;
        availableProfiles = appState.availableProfiles || [];
        defaultRoot = appState.defaultRoot || '';
        dirtyIds.clear();
        renderLeftTree();
        renderRightPane();
        updateFooterButtons();
      } else if (msg.type === 'savedAck') {
        appState.configs = msg.payload.configs || appState.configs;
        activeId = msg.payload.activeId;
        dirtyIds.clear();
        renderLeftTree();
        updateFooterButtons();
      }
    });

    renderLeftTree();
    renderRightPane();
    updateFooterButtons();
  </script>
</body>
</html>`;
  }
}
