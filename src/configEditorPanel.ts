import * as crypto from 'crypto';
import * as vscode from 'vscode';
import {
  AnyRunnerConfig,
  CommandRunnerConfig,
  ConfigPropertyFile,
  LaunchRunnerConfig,
  PropertyFileUpdate,
  SpringRunnerConfig,
} from './types';

export type EditableConfig = SpringRunnerConfig | CommandRunnerConfig;
export type PanelConfig = AnyRunnerConfig;

export interface PanelSnapshot {
  configs: PanelConfig[];
  availableProfiles: string[];
  activeId?: string;
  defaultRoot: string;
  propertyFiles: ConfigPropertyFile[];
}

export interface ConfigEditorCallbacks {
  onSave: (config: EditableConfig) => Promise<void>;
  onSaveLaunch: (config: LaunchRunnerConfig) => Promise<void>;
  onSavePropertyFiles: (updates: PropertyFileUpdate[]) => Promise<void>;
  onOpenFile: (filePath: string) => Promise<void>;
  onCreatePropertiesFile: (moduleDir: string) => Promise<string | undefined>;
  onOpenExtensionSettings: () => Promise<void>;
  onRun: (config: PanelConfig) => Promise<void>;
  onDebug: (config: PanelConfig) => Promise<void>;
  onDelete: (config: EditableConfig) => Promise<void>;
  onSyncLaunchJson: (config: SpringRunnerConfig) => Promise<void>;
  getConfigsSnapshot: () => PanelSnapshot;
}

function getNonce(): string {
  return crypto.randomBytes(16).toString('hex');
}

const BASE_PANEL_TITLE = 'Run/Debug Configurations';
const DIRTY_PANEL_TITLE = '● Run/Debug Configurations';

interface PendingDirtySnapshot {
  configs: PanelConfig[];
  propertyFileUpdates: PropertyFileUpdate[];
  summary: string;
  selectedId?: string;
}

export class ConfigEditorPanel {
  private static currentPanel: vscode.WebviewPanel | undefined;
  private static latestCallbacks: ConfigEditorCallbacks | undefined;

  private static async persistChanges(
    cb: ConfigEditorCallbacks,
    cfgs: PanelConfig[],
    propUpdates: PropertyFileUpdate[]
  ): Promise<{ savedCount: number; renamedIdMap: Record<string, string> }> {
    let savedCount = 0;
    const renamedIdMap: Record<string, string> = {};

    for (const cfg of cfgs) {
      if (cfg.kind === 'spring' || cfg.kind === 'command') {
        await cb.onSave(cfg);
        savedCount++;
      } else if (cfg.kind === 'launch') {
        const oldId = cfg.id;
        await cb.onSaveLaunch(cfg);
        const nextId = `launch:${cfg.workspaceFolderPath}:${cfg.name}`;
        renamedIdMap[oldId] = nextId;
        savedCount++;
      }
    }

    if (propUpdates.length > 0) {
      await cb.onSavePropertyFiles(propUpdates);
      savedCount += propUpdates.length;
    }

    return { savedCount, renamedIdMap };
  }

  public static open(
    selectedConfig: PanelConfig,
    callbacks: ConfigEditorCallbacks,
    restoreDirty?: PendingDirtySnapshot
  ): void {
    ConfigEditorPanel.latestCallbacks = callbacks;
    const snapshot = callbacks.getConfigsSnapshot();

    const hasSelected = snapshot.configs.some((c) => c.id === selectedConfig.id);
    const configs = hasSelected
      ? snapshot.configs
      : [...snapshot.configs, selectedConfig];

    const payload = {
      configs,
      selectedId: restoreDirty?.selectedId ?? selectedConfig.id,
      activeId: snapshot.activeId,
      availableProfiles: snapshot.availableProfiles,
      defaultRoot: snapshot.defaultRoot,
      propertyFiles: snapshot.propertyFiles,
      ...(restoreDirty ? { restoreDirty } : {}),
    };

    if (ConfigEditorPanel.currentPanel) {
      ConfigEditorPanel.currentPanel.reveal(vscode.ViewColumn.Active);
      void ConfigEditorPanel.currentPanel.webview.postMessage({
        type: 'hydrate',
        payload,
      });
      if (restoreDirty) {
        void ConfigEditorPanel.currentPanel.webview.postMessage({
          type: 'restoreDirty',
          payload: restoreDirty,
        });
      }
      return;
    }

    const panel = vscode.window.createWebviewPanel(
      'eclipseBootRunnerConfig',
      restoreDirty ? DIRTY_PANEL_TITLE : BASE_PANEL_TITLE,
      vscode.ViewColumn.Active,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
      }
    );

    ConfigEditorPanel.currentPanel = panel;
    let pendingDirty: PendingDirtySnapshot | undefined = restoreDirty;
    let allowCloseWithoutPrompt = false;

    const setDirtyState = (next: PendingDirtySnapshot | undefined) => {
      pendingDirty = next;
      panel.title = next ? DIRTY_PANEL_TITLE : BASE_PANEL_TITLE;
    };

    panel.webview.html = ConfigEditorPanel.renderHtml(panel.webview, payload);

    panel.onDidDispose(() => {
      ConfigEditorPanel.currentPanel = undefined;
      if (allowCloseWithoutPrompt || !pendingDirty) {
        return;
      }

      const unsaved = pendingDirty;
      const cb = ConfigEditorPanel.latestCallbacks;
      if (!cb) return;

      void vscode.window
        .showWarningMessage(
          `You have unsaved changes in Run/Debug Configurations (${unsaved.summary}). Do you want to save them?`,
          { modal: true },
          'Save',
          'Reopen Editor',
          "Don't Save"
        )
        .then(async (choice) => {
          if (choice === 'Save') {
            await ConfigEditorPanel.persistChanges(
              cb,
              unsaved.configs,
              unsaved.propertyFileUpdates
            );
            vscode.window.setStatusBarMessage(
              'Unsaved configuration changes saved',
              2500
            );
          } else if (choice === 'Reopen Editor') {
            const fresh = cb.getConfigsSnapshot();
            const fallback =
              unsaved.configs[0] ??
              fresh.configs.find((c) => c.id === unsaved.selectedId) ??
              fresh.configs[0] ??
              selectedConfig;
            ConfigEditorPanel.open(fallback, cb, unsaved);
          }
        });
    });

    panel.webview.onDidReceiveMessage(
      async (msg: {
        type: string;
        payload?: PanelConfig;
        configs?: PanelConfig[];
        propertyFileUpdates?: PropertyFileUpdate[];
        dirty?: boolean;
        summary?: string;
        filePath?: string;
        moduleDir?: string;
        selectedId?: string;
        closeAfter?: boolean;
      }) => {
        const cb = ConfigEditorPanel.latestCallbacks;
        if (!cb) return;

        if (msg.type === 'dirtyStateChanged') {
          if (msg.dirty) {
            setDirtyState({
              configs: Array.isArray(msg.configs) ? msg.configs : [],
              propertyFileUpdates: Array.isArray(msg.propertyFileUpdates)
                ? msg.propertyFileUpdates
                : [],
              summary: msg.summary || 'unsaved edits',
              selectedId: msg.selectedId,
            });
          } else {
            setDirtyState(undefined);
          }
          return;
        }

        if (msg.type === 'cancel') {
          if (pendingDirty) {
            const choice = await vscode.window.showWarningMessage(
              `You have unsaved changes (${pendingDirty.summary}). Save before closing?`,
              { modal: true },
              'Save',
              "Don't Save"
            );
            if (!choice) {
              return;
            }
            if (choice === 'Save') {
              await ConfigEditorPanel.persistChanges(
                cb,
                pendingDirty.configs,
                pendingDirty.propertyFileUpdates
              );
              vscode.window.setStatusBarMessage(
                'Configurations and properties saved',
                2500
              );
            }
          }
          setDirtyState(undefined);
          allowCloseWithoutPrompt = true;
          panel.dispose();
          return;
        }

        if (msg.type === 'openExtensionSettings') {
          await cb.onOpenExtensionSettings();
          return;
        }

        if (msg.type === 'openFile' && msg.filePath) {
          await cb.onOpenFile(msg.filePath);
          return;
        }

        if (msg.type === 'refresh') {
          if (pendingDirty) {
            const choice = await vscode.window.showWarningMessage(
              `You have unsaved changes (${pendingDirty.summary}). Save before reloading from disk?`,
              { modal: true },
              'Save & Reload',
              'Discard & Reload'
            );
            if (!choice) {
              return;
            }
            if (choice === 'Save & Reload') {
              await ConfigEditorPanel.persistChanges(
                cb,
                pendingDirty.configs,
                pendingDirty.propertyFileUpdates
              );
            }
          }
          setDirtyState(undefined);
          const fresh = cb.getConfigsSnapshot();
          void panel.webview.postMessage({
            type: 'hydrate',
            payload: {
              ...fresh,
              selectedId: msg.selectedId ?? fresh.activeId ?? fresh.configs[0]?.id,
            },
          });
          return;
        }

        if (msg.type === 'createPropertiesFile' && msg.moduleDir) {
          const createdPath = await cb.onCreatePropertiesFile(msg.moduleDir);
          const fresh = cb.getConfigsSnapshot();
          void panel.webview.postMessage({
            type: 'propertyFilesReloaded',
            payload: {
              propertyFiles: fresh.propertyFiles,
              selectedFilePath: createdPath,
            },
          });
          return;
        }

        if (msg.type === 'saveMany') {
          const cfgs = Array.isArray(msg.configs) ? msg.configs : [];
          const propUpdates = Array.isArray(msg.propertyFileUpdates)
            ? msg.propertyFileUpdates
            : [];

          const { savedCount, renamedIdMap } =
            await ConfigEditorPanel.persistChanges(cb, cfgs, propUpdates);
          setDirtyState(undefined);

          if (msg.closeAfter) {
            allowCloseWithoutPrompt = true;
            panel.dispose();
          } else {
            const fresh = cb.getConfigsSnapshot();
            void panel.webview.postMessage({
              type: 'savedAck',
              payload: {
                configs: fresh.configs,
                activeId: fresh.activeId,
                availableProfiles: fresh.availableProfiles,
                propertyFiles: fresh.propertyFiles,
                renamedIdMap,
              },
            });
            vscode.window.setStatusBarMessage(
              savedCount > 0
                ? 'Configurations and properties saved'
                : 'No changes to save',
              2500
            );
          }
          return;
        }

        if (!msg.payload) return;
        const target = msg.payload;

        if (msg.type === 'run') {
          if (target.kind === 'spring' || target.kind === 'command') {
            await cb.onSave(target);
          } else if (target.kind === 'launch') {
            await cb.onSaveLaunch(target);
          }
          await cb.onRun(target);
        } else if (msg.type === 'debug') {
          if (target.kind === 'spring' || target.kind === 'command') {
            await cb.onSave(target);
          } else if (target.kind === 'launch') {
            await cb.onSaveLaunch(target);
          }
          await cb.onDebug(target);
        } else if (msg.type === 'syncLaunch' && target.kind === 'spring') {
          await cb.onSave(target);
          await cb.onSyncLaunchJson(target);
          const fresh = cb.getConfigsSnapshot();
          void panel.webview.postMessage({
            type: 'savedAck',
            payload: {
              configs: fresh.configs,
              activeId: fresh.activeId,
              availableProfiles: fresh.availableProfiles,
              propertyFiles: fresh.propertyFiles,
              renamedIdMap: {},
            },
          });
        } else if (
          msg.type === 'delete' &&
          (target.kind === 'spring' || target.kind === 'command')
        ) {
          await cb.onDelete(target);
          setDirtyState(undefined);
          const fresh = cb.getConfigsSnapshot();
          void panel.webview.postMessage({
            type: 'hydrate',
            payload: {
              configs: fresh.configs,
              selectedId: fresh.configs[0]?.id,
              activeId: fresh.activeId,
              availableProfiles: fresh.availableProfiles,
              defaultRoot: fresh.defaultRoot,
              propertyFiles: fresh.propertyFiles,
            },
          });
        }
      }
    );
  }

  private static renderHtml(
    webview: vscode.Webview,
    initialData: PanelSnapshot & {
      selectedId?: string;
      restoreDirty?: PendingDirtySnapshot;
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
    /* Match VS Code theme color scheme explicitly */
    body.vscode-light { color-scheme: light; }
    body.vscode-dark { color-scheme: dark; }
    body.vscode-high-contrast { color-scheme: dark; }
    body.vscode-high-contrast-light { color-scheme: light; }

    :root {
      --ui-bg: var(--vscode-editor-background);
      --ui-fg: var(--vscode-foreground);
      --ui-muted: var(--vscode-descriptionForeground, var(--vscode-foreground));
      --ui-sidebar-bg: var(--vscode-sideBar-background, var(--vscode-editor-background));
      --ui-sidebar-fg: var(--vscode-sideBar-foreground, var(--vscode-foreground));
      --ui-border: var(--vscode-editorGroup-border, var(--vscode-panel-border, transparent));
      --ui-header-fg: var(--vscode-settings-headerForeground, var(--vscode-foreground));
      --ui-header-border: var(--vscode-settings-headerBorder, var(--vscode-panel-border, transparent));
      --ui-input-bg: var(--vscode-settings-textInputBackground, var(--vscode-input-background));
      --ui-input-fg: var(--vscode-settings-textInputForeground, var(--vscode-input-foreground));
      --ui-input-border: var(--vscode-settings-textInputBorder, var(--vscode-input-border, var(--vscode-contrastBorder, var(--vscode-panel-border))));
      --ui-placeholder: var(--vscode-input-placeholderForeground, var(--vscode-descriptionForeground));
      --ui-dropdown-bg: var(--vscode-settings-dropdownBackground, var(--vscode-dropdown-background, var(--ui-input-bg)));
      --ui-dropdown-fg: var(--vscode-settings-dropdownForeground, var(--vscode-dropdown-foreground, var(--ui-input-fg)));
      --ui-dropdown-border: var(--vscode-settings-dropdownBorder, var(--vscode-dropdown-border, var(--vscode-contrastBorder, var(--vscode-panel-border))));
      --ui-dropdown-list-border: var(--vscode-settings-dropdownListBorder, var(--ui-dropdown-border));
      --ui-checkbox-bg: var(--vscode-settings-checkboxBackground, var(--vscode-checkbox-background, var(--ui-input-bg)));
      --ui-checkbox-fg: var(--vscode-settings-checkboxForeground, var(--vscode-checkbox-foreground, var(--ui-fg)));
      --ui-checkbox-border: var(--vscode-settings-checkboxBorder, var(--vscode-checkbox-border, var(--vscode-contrastBorder, var(--vscode-panel-border))));
      --ui-focus: var(--vscode-focusBorder);
      --ui-hover: var(--vscode-list-hoverBackground);
      --ui-toolbar-hover: var(--vscode-toolbar-hoverBackground, var(--vscode-list-hoverBackground));
      --ui-toolbar-active: var(--vscode-toolbar-activeBackground, var(--ui-toolbar-hover));
      --ui-selected-bg: var(--vscode-list-activeSelectionBackground);
      --ui-selected-fg: var(--vscode-list-activeSelectionForeground);
      --ui-inactive-selected-bg: var(--vscode-list-inactiveSelectionBackground, var(--vscode-list-hoverBackground));
      --ui-btn-bg: var(--vscode-button-background);
      --ui-btn-fg: var(--vscode-button-foreground);
      --ui-btn-hover: var(--vscode-button-hoverBackground);
      --ui-btn-sec-bg: var(--vscode-button-secondaryBackground);
      --ui-btn-sec-fg: var(--vscode-button-secondaryForeground);
      --ui-btn-sec-hover: var(--vscode-button-secondaryHoverBackground);
      --ui-badge-bg: var(--vscode-badge-background);
      --ui-badge-fg: var(--vscode-badge-foreground);
      --ui-modified: var(--vscode-settings-modifiedItemIndicator, var(--vscode-gitDecoration-modifiedResourceForeground));
      --ui-error: var(--vscode-errorForeground);
      --ui-link: var(--vscode-textLink-foreground);
      --ui-run-icon: var(--vscode-debugIcon-startForeground, currentColor);
      --ui-debug-icon: var(--vscode-debugIcon-pauseForeground, currentColor);
      --ui-widget-bg: var(--vscode-editorWidget-background, var(--ui-sidebar-bg));
      --ui-widget-border: var(--vscode-widget-border, var(--vscode-contrastBorder, var(--ui-border)));
      --ui-menu-bg: var(--vscode-menu-background, var(--ui-widget-bg));
      --ui-menu-fg: var(--vscode-menu-foreground, var(--ui-fg));
      --ui-menu-border: var(--vscode-menu-border, var(--ui-widget-border));
      --ui-menu-sel-bg: var(--vscode-menu-selectionBackground, var(--ui-selected-bg));
      --ui-menu-sel-fg: var(--vscode-menu-selectionForeground, var(--ui-selected-fg));
      --ui-shadow: var(--vscode-widget-shadow, none);
      --ui-row-hover: var(--vscode-settings-rowHoverBackground, var(--vscode-list-hoverBackground));
      --ui-row-focus-bg: var(--vscode-settings-focusedRowBackground, var(--ui-row-hover));
      --ui-row-focus-border: var(--vscode-settings-focusedRowBorder, transparent);
      --ui-scroll: var(--vscode-scrollbarSlider-background);
      --ui-scroll-hover: var(--vscode-scrollbarSlider-hoverBackground);
      --ui-scroll-active: var(--vscode-scrollbarSlider-activeBackground);
      --ui-code-font: var(--vscode-editor-font-family, monospace);
      --ui-code-size: var(--vscode-editor-font-size, var(--ui-font-size));
      --ui-code-weight: var(--vscode-editor-font-weight, 400);
      --ui-font: var(--vscode-font-family);
      --ui-font-size: var(--vscode-font-size, 13px);
      --ui-font-weight: var(--vscode-font-weight, 400);
      --ui-radius: 2px;
    }

    *, *::before, *::after {
      box-sizing: border-box;
    }

    html, body {
      height: 100%;
      width: 100%;
      margin: 0;
      padding: 0;
      font-family: var(--ui-font);
      font-size: var(--ui-font-size);
      font-weight: var(--ui-font-weight);
      line-height: 1.4;
      color: var(--ui-fg);
      background: var(--ui-bg);
      overflow: hidden;
      -webkit-font-smoothing: auto;
    }

    button, input, select, textarea {
      font-family: inherit;
      font-size: inherit;
      font-weight: inherit;
      color: inherit;
    }

    code {
      font-family: var(--ui-code-font);
      font-size: 0.92em;
      font-weight: var(--ui-code-weight);
      background: var(--vscode-textCodeBlock-background, transparent);
      color: var(--vscode-textPreformat-foreground, inherit);
      padding: 1px 4px;
      border-radius: var(--ui-radius);
    }

    /* High contrast explicit borders */
    body.vscode-high-contrast .btn,
    body.vscode-high-contrast-light .btn,
    body.vscode-high-contrast input,
    body.vscode-high-contrast-light input,
    body.vscode-high-contrast select,
    body.vscode-high-contrast-light select,
    body.vscode-high-contrast textarea,
    body.vscode-high-contrast-light textarea,
    body.vscode-high-contrast .table-box,
    body.vscode-high-contrast-light .table-box,
    body.vscode-high-contrast .chip,
    body.vscode-high-contrast-light .chip,
    body.vscode-high-contrast .notice-box,
    body.vscode-high-contrast-light .notice-box {
      border-color: var(--vscode-contrastBorder);
    }

    /* Native VS Code-style scrollbars */
    * {
      scrollbar-color: var(--ui-scroll) transparent;
      scrollbar-width: thin;
    }
    ::-webkit-scrollbar {
      width: 10px;
      height: 10px;
    }
    ::-webkit-scrollbar-track {
      background: transparent;
    }
    ::-webkit-scrollbar-thumb {
      background: var(--ui-scroll);
    }
    ::-webkit-scrollbar-thumb:hover {
      background: var(--ui-scroll-hover);
    }
    ::-webkit-scrollbar-thumb:active {
      background: var(--ui-scroll-active);
    }
    ::-webkit-scrollbar-corner {
      background: transparent;
    }

    svg.icon {
      width: 16px;
      height: 16px;
      flex-shrink: 0;
      display: inline-block;
      vertical-align: middle;
    }
    svg.icon.sm {
      width: 14px;
      height: 14px;
    }
    .btn.primary svg.icon {
      color: currentColor;
    }
    .btn:not(.primary) svg.icon.run-accent {
      color: var(--ui-run-icon);
    }

    /* Outer shell: fixed height, only inner panes scroll */
    .shell {
      display: flex;
      flex-direction: column;
      height: 100vh;
      width: 100%;
      overflow: hidden;
    }

    .workspace {
      display: flex;
      flex: 1 1 auto;
      min-height: 0;
      min-width: 0;
      overflow: hidden;
    }

    /* Left Sidebar */
    .left-pane {
      flex: 0 0 250px;
      min-width: 190px;
      max-width: 320px;
      min-height: 0;
      background: var(--ui-sidebar-bg);
      color: var(--ui-sidebar-fg);
      border-right: 1px solid var(--ui-border);
      display: flex;
      flex-direction: column;
      overflow: hidden;
    }

    .left-toolbar {
      flex-shrink: 0;
      display: flex;
      align-items: center;
      gap: 2px;
      padding: 6px 8px;
      border-bottom: 1px solid var(--ui-border);
      flex-wrap: wrap;
    }

    .icon-btn {
      background: transparent;
      color: var(--vscode-icon-foreground, var(--ui-fg));
      border: 1px solid transparent;
      border-radius: 5px;
      height: 22px;
      min-width: 22px;
      padding: 0 4px;
      cursor: pointer;
      font-family: inherit;
      font-size: 0.92em;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 4px;
      white-space: nowrap;
    }
    .icon-btn.with-label {
      padding: 0 6px;
    }
    .icon-btn:hover:not(:disabled) {
      background: var(--ui-toolbar-hover);
    }
    .icon-btn:active:not(:disabled) {
      background: var(--ui-toolbar-active);
    }
    .icon-btn:focus-visible {
      outline: 1px solid var(--ui-focus);
      outline-offset: -1px;
    }
    .icon-btn:disabled {
      opacity: 0.4;
      cursor: default;
    }
    .icon-btn.danger:hover:not(:disabled) {
      color: var(--ui-error);
    }
    .spacer {
      flex: 1 1 auto;
    }

    .add-menu-wrap {
      position: relative;
    }
    .add-dropdown {
      position: absolute;
      top: calc(100% + 2px);
      left: 0;
      min-width: 190px;
      background: var(--ui-menu-bg);
      color: var(--ui-menu-fg);
      border: 1px solid var(--ui-menu-border);
      border-radius: var(--ui-radius);
      box-shadow: 0 2px 8px var(--ui-shadow);
      padding: 4px;
      z-index: 50;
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
      border-radius: var(--ui-radius);
      padding: 5px 8px;
      cursor: pointer;
      font-family: inherit;
      font-size: 0.92em;
      display: flex;
      align-items: center;
      gap: 6px;
    }
    .add-dropdown button:hover,
    .add-dropdown button:focus-visible {
      background: var(--ui-menu-sel-bg);
      color: var(--ui-menu-sel-fg);
      outline: none;
    }

    .filter-box {
      flex-shrink: 0;
      padding: 8px;
      border-bottom: 1px solid var(--ui-border);
    }

    .tree-list {
      flex: 1 1 auto;
      min-height: 0;
      overflow-y: auto;
      overflow-x: hidden;
      padding: 4px 0 12px;
    }

    .tree-group-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 8px 12px 3px;
      font-size: 0.85em;
      font-weight: 600;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      color: var(--ui-muted);
      user-select: none;
    }

    .tree-item {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
      padding: 4px 10px 4px 16px;
      cursor: pointer;
      font-size: 0.96em;
      line-height: 1.5;
      user-select: none;
      border-left: 2px solid transparent;
    }
    .tree-item:hover {
      background: var(--ui-hover);
    }
    .tree-item.selected {
      background: var(--ui-selected-bg);
      color: var(--ui-selected-fg);
      border-left-color: var(--ui-focus);
    }
    .tree-item-main {
      display: flex;
      align-items: center;
      gap: 6px;
      min-width: 0;
      flex: 1;
    }
    .tree-item-name {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .tree-item.dirty {
      border-left-color: var(--ui-modified);
    }
    .badge {
      font-size: 0.78em;
      line-height: 1.3;
      padding: 1px 5px;
      border-radius: 9px;
      background: var(--ui-badge-bg);
      color: var(--ui-badge-fg);
      flex-shrink: 0;
      max-width: 82px;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .dirty-dot {
      color: var(--ui-modified);
      font-weight: 700;
      margin-left: 2px;
    }
    .tree-item.selected .dirty-dot {
      color: currentColor;
    }

    .left-bottom {
      flex-shrink: 0;
      border-top: 1px solid var(--ui-border);
      padding: 6px 8px;
      display: flex;
      align-items: center;
      justify-content: space-between;
    }

    /* Right Editor Pane: block layout guarantees natural height + reliable scrolling! */
    .right-pane {
      flex: 1 1 auto;
      min-height: 0;
      min-width: 0;
      overflow-y: auto;
      overflow-x: auto;
      display: block;
      padding: 18px 24px 36px;
    }

    .right-inner {
      max-width: 960px;
      width: 100%;
      min-width: 0;
    }

    .empty-state {
      padding: 48px 20px;
      text-align: center;
      color: var(--ui-muted);
      max-width: 420px;
      margin: 0 auto;
    }
    .empty-state h3 {
      color: var(--ui-fg);
      font-weight: 600;
      margin: 0 0 8px;
    }

    /* Header Bar */
    .config-header {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 12px;
      padding-bottom: 14px;
      margin-bottom: 18px;
      border-bottom: 1px solid var(--ui-header-border);
      flex-wrap: wrap;
    }
    .title-stack {
      flex: 1 1 260px;
      min-width: 0;
    }
    .config-meta {
      display: flex;
      align-items: center;
      gap: 6px;
      flex-wrap: wrap;
      font-size: 0.88em;
      color: var(--ui-muted);
      margin-bottom: 6px;
    }
    .meta-tag {
      padding: 1px 6px;
      border: 1px solid var(--ui-border);
      border-radius: var(--ui-radius);
      background: var(--ui-widget-bg);
      color: var(--ui-fg);
      font-size: 0.92em;
    }
    .name-row {
      display: flex;
      align-items: center;
      gap: 8px;
      min-width: 0;
    }
    .name-row label {
      font-weight: 600;
      color: var(--ui-header-fg);
      white-space: nowrap;
    }
    .name-row input {
      flex: 1 1 auto;
      max-width: 380px;
      min-width: 0;
      font-weight: 500;
    }

    .quick-actions {
      display: flex;
      align-items: center;
      gap: 6px;
      flex-wrap: wrap;
      padding-top: 2px;
    }

    /* Buttons matching VS Code */
    .btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 5px;
      border: 1px solid var(--vscode-button-border, var(--vscode-contrastBorder, transparent));
      background: var(--ui-btn-sec-bg);
      color: var(--ui-btn-sec-fg);
      border-radius: var(--ui-radius);
      padding: 4px 12px;
      min-height: 26px;
      cursor: pointer;
      font-family: inherit;
      font-size: 0.92em;
      font-weight: 400;
      line-height: 1.4;
      white-space: nowrap;
    }
    .footer-buttons .btn {
      min-width: 72px;
    }
    .btn:hover:not(:disabled) {
      background: var(--ui-btn-sec-hover);
    }
    .btn:focus-visible {
      outline: 1px solid var(--ui-focus);
      outline-offset: 1px;
    }
    .btn.primary {
      background: var(--ui-btn-bg);
      color: var(--ui-btn-fg);
      border-color: var(--vscode-button-border, var(--vscode-contrastBorder, transparent));
    }
    .btn.primary:hover:not(:disabled) {
      background: var(--ui-btn-hover);
    }
    .btn.ghost {
      background: transparent;
      color: var(--ui-fg);
      border-color: var(--vscode-button-border, var(--vscode-panel-border, var(--ui-border)));
    }
    .btn.ghost:hover:not(:disabled) {
      background: var(--ui-toolbar-hover);
    }
    .btn.danger {
      color: var(--ui-error);
    }
    .btn.sm {
      padding: 2px 8px;
      min-height: 22px;
      font-size: 0.88em;
    }
    .btn:disabled {
      opacity: 0.45;
      cursor: default;
    }

    .link-btn {
      background: transparent;
      border: none;
      color: var(--ui-link);
      cursor: pointer;
      font-family: inherit;
      font-size: 0.92em;
      padding: 2px 4px;
      display: inline-flex;
      align-items: center;
      gap: 4px;
    }
    .link-btn:hover {
      text-decoration: underline;
    }
    .link-btn:focus-visible {
      outline: 1px solid var(--ui-focus);
    }

    /* VS Code Settings-style Sections (NO overflow:hidden so nothing can ever clip!) */
    .section {
      margin-bottom: 22px;
      min-width: 0;
    }
    .section-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      flex-wrap: wrap;
      padding: 4px 0 6px;
      margin-bottom: 8px;
      border-bottom: 1px solid var(--ui-header-border);
      color: var(--ui-header-fg);
      font-size: 1.15em;
      font-weight: 600;
    }
    .section-header-sub {
      font-size: 0.8em;
      font-weight: 400;
      color: var(--ui-muted);
    }
    .section-body {
      display: block;
      min-width: 0;
    }

    .form-row {
      display: grid;
      grid-template-columns: minmax(150px, 195px) minmax(0, 1fr);
      align-items: center;
      gap: 8px 14px;
      padding: 7px 8px;
      border-left: 2px solid transparent;
      min-width: 0;
    }
    .form-row:hover {
      background: var(--ui-row-hover);
    }
    .form-row:focus-within {
      background: var(--ui-row-focus-bg);
      outline: 1px solid var(--ui-row-focus-border);
      outline-offset: -1px;
    }
    .form-row.top-align {
      align-items: start;
    }
    .form-row.modified {
      border-left-color: var(--ui-modified);
    }
    .form-row > * {
      min-width: 0;
    }

    .form-label {
      font-size: 0.96em;
      font-weight: 600;
      color: var(--ui-header-fg);
      overflow-wrap: break-word;
    }
    .form-label small {
      display: block;
      font-size: 0.88em;
      font-weight: 400;
      color: var(--ui-muted);
      margin-top: 2px;
      line-height: 1.35;
    }

    /* Native-matching Inputs & Selects */
    input[type="text"],
    input[type="number"],
    select,
    textarea {
      width: 100%;
      min-width: 0;
      padding: 4px 7px;
      min-height: 26px;
      border-radius: var(--ui-radius);
      border: 1px solid var(--ui-input-border);
      background: var(--ui-input-bg);
      color: var(--ui-input-fg);
      font-family: inherit;
      font-size: 0.96em;
      line-height: 1.4;
    }
    input.mono,
    textarea.mono {
      font-family: var(--ui-code-font);
      font-size: 0.92em;
      font-weight: var(--ui-code-weight);
    }
    input::placeholder,
    textarea::placeholder {
      color: var(--ui-placeholder);
      opacity: 1;
    }
    select {
      background: var(--ui-dropdown-bg);
      color: var(--ui-dropdown-fg);
      border-color: var(--ui-dropdown-border);
      cursor: pointer;
    }
    select option {
      background: var(--ui-dropdown-bg);
      color: var(--ui-dropdown-fg);
    }
    input:focus,
    select:focus,
    textarea:focus {
      outline: 1px solid var(--ui-focus);
      outline-offset: -1px;
      border-color: var(--ui-focus);
    }
    input[readonly],
    input:disabled,
    select:disabled {
      opacity: 0.72;
      cursor: default;
    }

    .inline-group {
      display: flex;
      align-items: center;
      gap: 6px;
      min-width: 0;
      flex-wrap: wrap;
    }
    .inline-group > input,
    .inline-group > select {
      flex: 1 1 180px;
      min-width: 0;
    }

    /* Profile Chips using theme-safe VS Code colors */
    .chips {
      display: flex;
      flex-wrap: wrap;
      gap: 5px;
      margin-bottom: 6px;
    }
    .chip {
      padding: 2px 9px;
      border-radius: var(--ui-radius);
      font-size: 0.88em;
      border: 1px solid var(--ui-border);
      background: var(--ui-btn-sec-bg);
      color: var(--ui-btn-sec-fg);
      cursor: pointer;
      user-select: none;
      line-height: 1.45;
    }
    .chip:hover {
      background: var(--ui-btn-sec-hover);
    }
    .chip.selected {
      background: var(--ui-btn-bg);
      color: var(--ui-btn-fg);
      border-color: var(--ui-btn-bg);
    }
    .chip:focus-visible {
      outline: 1px solid var(--ui-focus);
      outline-offset: 1px;
    }

    /* VS Code-styled Checkboxes */
    .checkbox-line {
      display: flex;
      align-items: center;
      gap: 8px;
      cursor: pointer;
      font-size: 0.96em;
      padding: 4px 8px;
      user-select: none;
    }
    .checkbox-line:hover {
      background: var(--ui-row-hover);
    }
    .checkbox-line input[type="checkbox"] {
      appearance: none;
      -webkit-appearance: none;
      width: 16px;
      height: 16px;
      min-width: 16px;
      min-height: 16px;
      margin: 0;
      border-radius: 3px;
      border: 1px solid var(--ui-checkbox-border);
      background: var(--ui-checkbox-bg);
      position: relative;
      cursor: pointer;
    }
    .checkbox-line input[type="checkbox"]:checked::after {
      content: "";
      position: absolute;
      left: 4px;
      top: 1px;
      width: 5px;
      height: 9px;
      border: solid var(--ui-checkbox-fg);
      border-width: 0 2px 2px 0;
      transform: rotate(42deg);
    }
    .checkbox-line input[type="checkbox"]:focus-visible {
      outline: 1px solid var(--ui-focus);
      outline-offset: 1px;
    }

    /* Key-Value Tables (Env vars + Spring Application Properties) */
    .table-box {
      border: 1px solid var(--ui-border);
      border-radius: var(--ui-radius);
      background: var(--ui-widget-bg);
      margin-top: 8px;
      min-width: 0;
    }
    .table-toolbar {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
      padding: 8px;
      border-bottom: 1px solid var(--ui-border);
      background: var(--ui-sidebar-bg);
    }
    .table-toolbar > select {
      flex: 1 1 220px;
      min-width: 0;
    }
    .table-toolbar > input {
      flex: 1 1 180px;
      min-width: 0;
    }
    .table-scroll {
      overflow-x: auto;
      width: 100%;
    }
    .kv-table {
      width: 100%;
      border-collapse: collapse;
      min-width: 440px;
    }
    .kv-table th {
      text-align: left;
      font-size: 0.85em;
      font-weight: 600;
      text-transform: uppercase;
      letter-spacing: 0.03em;
      color: var(--ui-muted);
      padding: 6px 8px;
      border-bottom: 1px solid var(--ui-border);
      background: var(--ui-sidebar-bg);
    }
    .kv-table td {
      padding: 4px 6px;
      border-bottom: 1px solid var(--ui-border);
      vertical-align: top;
    }
    .kv-table tr:last-child td {
      border-bottom: none;
    }
    .kv-table tr.row-modified td:first-child {
      box-shadow: inset 2px 0 0 var(--ui-modified);
    }
    .kv-table tr.row-new td:first-child {
      box-shadow: inset 2px 0 0 var(--ui-focus);
    }
    .prop-comment {
      font-size: 0.85em;
      color: var(--ui-muted);
      margin-top: 2px;
      padding-left: 2px;
      overflow-wrap: anywhere;
    }
    .table-footer {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      flex-wrap: wrap;
      padding: 8px;
      border-top: 1px solid var(--ui-border);
      background: var(--ui-sidebar-bg);
    }
    .table-empty {
      padding: 16px;
      text-align: center;
      color: var(--ui-muted);
      font-size: 0.92em;
    }
    .notice-box {
      padding: 10px 12px;
      border: 1px solid var(--ui-border);
      border-left: 3px solid var(--ui-focus);
      border-radius: var(--ui-radius);
      background: var(--ui-widget-bg);
      color: var(--ui-fg);
      font-size: 0.92em;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      flex-wrap: wrap;
      margin-top: 6px;
    }
    .hint-text {
      font-size: 0.88em;
      color: var(--ui-muted);
    }

    /* Footer */
    .footer {
      flex-shrink: 0;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      flex-wrap: wrap;
      padding: 8px 16px;
      border-top: 1px solid var(--ui-border);
      background: var(--ui-sidebar-bg);
    }
    .footer-hint {
      font-size: 0.88em;
      color: var(--ui-muted);
      min-width: 0;
    }
    .footer-hint.dirty {
      color: var(--ui-fg);
    }
    .footer-buttons {
      display: flex;
      align-items: center;
      gap: 6px;
      flex-wrap: wrap;
    }

    /* Responsive layout so narrow splits never hide or clip controls */
    @media (max-width: 780px) {
      .workspace {
        flex-direction: column;
      }
      .left-pane {
        flex: 0 0 auto;
        width: 100%;
        min-width: 0;
        max-width: none;
        max-height: 220px;
        border-right: none;
        border-bottom: 1px solid var(--ui-border);
      }
      .right-pane {
        padding: 14px 16px 32px;
      }
    }

    @media (max-width: 580px) {
      .form-row {
        grid-template-columns: 1fr;
        gap: 4px;
      }
      .name-row {
        flex-direction: column;
        align-items: stretch;
      }
      .name-row input {
        max-width: none;
      }
    }
  </style>
</head>
<body>
  <div class="shell">
    <div class="workspace">
      <aside class="left-pane">
        <div class="left-toolbar">
          <div class="add-menu-wrap">
            <button id="btnAddMenu" type="button" class="icon-btn with-label" title="Add New Configuration">
              <svg class="icon sm" viewBox="0 0 16 16" fill="currentColor"><path d="M14 7v1H8v6H7V8H1V7h6V1h1v6h6z"/></svg>
              <span>Add</span>
            </button>
            <div id="addDropdown" class="add-dropdown" role="menu">
              <button type="button" data-create="spring">
                <svg class="icon sm" viewBox="0 0 16 16" fill="currentColor"><path fill-rule="evenodd" clip-rule="evenodd" d="M12.44 2.13c-.86-.1-2.06-.05-3.28.5-.76.34-1.52.86-2.2 1.54L5.64 5.5H3.31l-.35.15-1.5 1.5.21.84 2.08.69-.39.39v.71l2.86 2.86h.71l.39-.39.69 2.08.84.21 1.5-1.5.15-.35v-2.33l1.33-1.32c.68-.68 1.2-1.44 1.54-2.2.55-1.22.6-2.42.5-3.28a.89.89 0 00-.43-.66.89.89 0 00-.66-.43zM9.57 3.55c.95-.43 1.88-.49 2.57-.43.06.69 0 1.62-.43 2.57-.28.62-.71 1.27-1.29 1.85l-3.65 3.65-2.02-2.02L8.4 5.52c.58-.58 1.23-1.01 1.85-1.29l-.68-.68zM3.68 7.5l-1-.33.83-.83h1.33l-1.16 1.16zm5.16 5.99l-.33-1 1.16-1.16v1.33l-.83.83zM9.5 7.5a1 1 0 11-2 0 1 1 0 012 0zM2.5 11.5l-1 3 3-1 .5-1.5-1-1-1.5.5z"/></svg>
                <span>Spring Boot App</span>
              </button>
              <button type="button" data-create="command">
                <svg class="icon sm" viewBox="0 0 16 16" fill="currentColor"><path fill-rule="evenodd" clip-rule="evenodd" d="M1.5 2.5L2 2h12l.5.5v11l-.5.5H2l-.5-.5v-11zM2.5 3v10h11V3h-11zm2.85 2.15l-.7.7L6.79 8 4.65 10.15l.7.7 2.5-2.5v-.7l-2.5-2.5zM8 10h4v1H8v-1z"/></svg>
                <span>Custom Command</span>
              </button>
            </div>
          </div>
          <button id="btnDuplicate" type="button" class="icon-btn" title="Duplicate Configuration">
            <svg class="icon sm" viewBox="0 0 16 16" fill="currentColor"><path fill-rule="evenodd" clip-rule="evenodd" d="M4 4l1-1h5.414L14 6.586V14l-1 1H5l-1-1V4zm9 3l-3-3H5v10h8V7z"/><path fill-rule="evenodd" clip-rule="evenodd" d="M3 1L2 2v10l1 1V2h6.414l-1-1H3z"/></svg>
          </button>
          <button id="btnDelete" type="button" class="icon-btn danger" title="Delete Configuration">
            <svg class="icon sm" viewBox="0 0 16 16" fill="currentColor"><path fill-rule="evenodd" clip-rule="evenodd" d="M10 3h3v1h-1v9l-1 1H4l-1-1V4H2V3h3V2a1 1 0 011-1h3a1 1 0 011 1v1zM9 2H6v1h3V2zM4 13h7V4H4v9zm2-8H5v7h1V5zm1 0h1v7H7V5zm2 0h1v7H9V5z"/></svg>
          </button>
          <span class="spacer"></span>
          <button id="btnRefresh" type="button" class="icon-btn" title="Reload configurations and properties from disk">
            <svg class="icon sm" viewBox="0 0 16 16" fill="currentColor"><path d="M13.451 5.609l-.579-.939-1.068.812-.076.094c-.335.415-.927 1.341-1.124 2.876l-.021.165.033.163.071.345c0 1.654-1.346 3-3 3-.795 0-1.545-.311-2.107-.868-.563-.567-.873-1.317-.873-2.111 0-1.431 1.007-2.632 2.351-2.929v2.929l2.528-2.062 1.153-.941-1.153-.941L7.051 3v2.264c-1.918.316-3.386 1.981-3.386 3.987 0 1.068.417 2.073 1.174 2.828A3.972 3.972 0 007.685 13.25c2.206 0 4-1.794 4-4 0-.114-.007-.226-.019-.338-.011-.09-.025-.181-.043-.27.167-.886.475-1.549.766-1.976l.02-.029.02-.032c.065-.105.134-.202.207-.292l.815-.704z"/></svg>
          </button>
        </div>
        <div class="filter-box">
          <input id="filterInput" type="text" placeholder="Filter configurations..." />
        </div>
        <div id="treeList" class="tree-list"></div>
        <div class="left-bottom">
          <button id="btnExtSettings" type="button" class="link-btn" title="Open VS Code Settings for Java Boot &amp; Task Runner">
            <svg class="icon sm" viewBox="0 0 16 16" fill="currentColor"><path d="M9.1 4.4L8.6 2H7.4l-.5 2.4-.7.3-2-1.3-.9.8 1.3 2-.2.7-2.4.5v1.2l2.4.5.3.8-1.3 2 .8.8 2-1.3.8.3.4 2.3h1.2l.5-2.4.8-.3 2 1.3.8-.8-1.3-2 .3-.8 2.3-.4V7.4l-2.4-.5-.3-.8 1.3-2-.8-.8-2 1.3-.7-.2zM9.4 1l.5 2.4L12 2.1l2 2-1.4 2.1 2.4.4v2.8l-2.4.5L14 12l-2 2-2.1-1.4-.5 2.4H6.6l-.5-2.4L4 13.9l-2-2 1.4-2.1L1 9.4V6.6l2.4-.5L2.1 4l2-2 2.1 1.4.4-2.4h2.8zm.6 7c0 1.1-.9 2-2 2s-2-.9-2-2 .9-2 2-2 2 .9 2 2zM8 9c.6 0 1-.4 1-1s-.4-1-1-1-1 .4-1 1 .4 1 1 1z"/></svg>
            <span>Extension Settings</span>
          </button>
        </div>
      </aside>

      <main id="rightPane" class="right-pane">
        <div id="rightInner" class="right-inner"></div>
      </main>
    </div>

    <footer class="footer">
      <div id="footerStatus" class="footer-hint">Stored in .vscode/eclipse-runner.json</div>
      <div class="footer-buttons">
        <button id="btnApply" type="button" class="btn" disabled>Apply</button>
        <button id="btnOk" type="button" class="btn primary">OK</button>
        <button id="btnCancel" type="button" class="btn ghost">Cancel</button>
      </div>
    </footer>
  </div>

  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    let appState = ${initialJson};
    let configs = (appState.configs || []).map((c) => structuredClone(c));
    let originalPropertyFiles = (appState.propertyFiles || []).map((f) => structuredClone(f));
    let workingPropertyFiles = (appState.propertyFiles || []).map((f) => structuredClone(f));
    let selectedId = appState.selectedId || configs[0]?.id;
    let activeId = appState.activeId;
    let availableProfiles = appState.availableProfiles || [];
    let defaultRoot = appState.defaultRoot || '';
    let filterText = '';
    let propFilterText = '';
    let dirtyIds = new Set();
    let dirtyPropFilePaths = new Set();
    let selectedPropFileByConfig = new Map();
    let envExpandedByConfig = new Map();

    const treeListEl = document.getElementById('treeList');
    const rightInnerEl = document.getElementById('rightInner');
    const btnApply = document.getElementById('btnApply');
    const btnDuplicate = document.getElementById('btnDuplicate');
    const btnDelete = document.getElementById('btnDelete');
    const footerStatus = document.getElementById('footerStatus');
    const addDropdown = document.getElementById('addDropdown');

    const ICONS = {
      // Codicon-style monochrome vector paths matching VS Code sidebar, tab bar & status bar
      spring: '<svg class="icon sm" viewBox="0 0 16 16" fill="currentColor"><path fill-rule="evenodd" clip-rule="evenodd" d="M12.44 2.13c-.86-.1-2.06-.05-3.28.5-.76.34-1.52.86-2.2 1.54L5.64 5.5H3.31l-.35.15-1.5 1.5.21.84 2.08.69-.39.39v.71l2.86 2.86h.71l.39-.39.69 2.08.84.21 1.5-1.5.15-.35v-2.33l1.33-1.32c.68-.68 1.2-1.44 1.54-2.2.55-1.22.6-2.42.5-3.28a.89.89 0 00-.43-.66.89.89 0 00-.66-.43zM9.57 3.55c.95-.43 1.88-.49 2.57-.43.06.69 0 1.62-.43 2.57-.28.62-.71 1.27-1.29 1.85l-3.65 3.65-2.02-2.02L8.4 5.52c.58-.58 1.23-1.01 1.85-1.29l-.68-.68zM3.68 7.5l-1-.33.83-.83h1.33l-1.16 1.16zm5.16 5.99l-.33-1 1.16-1.16v1.33l-.83.83zM9.5 7.5a1 1 0 11-2 0 1 1 0 012 0zM2.5 11.5l-1 3 3-1 .5-1.5-1-1-1.5.5z"/></svg>',
      launch: '<svg class="icon sm" viewBox="0 0 16 16" fill="currentColor"><path fill-rule="evenodd" clip-rule="evenodd" d="M4.67 2L4 2.41v3.02c-.22.07-.43.17-.63.28l-.71-.71-.71.71.63.63c-.22.3-.38.64-.46 1H1v1h1.02c.03.35.11.69.25 1.01l-.96.96.71.71.87-.87c.39.42.88.74 1.43.92l-.19.93H5v-1.05c.16.03.33.05.5.05s.34-.02.5-.05V12h.87l-.19-.93c.55-.18 1.04-.5 1.43-.92l.87.87.71-.71-.96-.96c.14-.32.22-.66.25-1.01H10v-1H8.88a3.2 3.2 0 00-.46-1l.63-.63-.71-.71-.71.71c-.2-.11-.41-.21-.63-.28V2.41L6.33 2h-1.66zM5 3h1v2.26a3.01 3.01 0 00-1 0V3zm0 3.2a2.1 2.1 0 012 2.1v.2a2 2 0 11-4 0v-.2c0-.95.64-1.78 1.54-2.02L5 6.2zm6.03-1.45L10.35 5l3.65 3.65-3.65 3.65.68.7L15 9.03v-.76l-3.97-3.52z"/></svg>',
      command: '<svg class="icon sm" viewBox="0 0 16 16" fill="currentColor"><path fill-rule="evenodd" clip-rule="evenodd" d="M1.5 2.5L2 2h12l.5.5v11l-.5.5H2l-.5-.5v-11zM2.5 3v10h11V3h-11zm2.85 2.15l-.7.7L6.79 8 4.65 10.15l.7.7 2.5-2.5v-.7l-2.5-2.5zM8 10h4v1H8v-1z"/></svg>',
      task: '<svg class="icon sm" viewBox="0 0 16 16" fill="currentColor"><path fill-rule="evenodd" clip-rule="evenodd" d="M14.431 3.323l-8.47 10-.79-.036-3.35-4.77.818-.574 2.978 4.24 8.051-9.506.764.646z"/></svg>',
      play: '<svg class="icon sm run-accent" viewBox="0 0 16 16" fill="currentColor"><path d="M3.78 2L3 2.41v11.18l.78.41 9-5.59v-.82l-9-5.59zM4 12.69V3.31L11.55 8 4 12.69z"/></svg>',
      debug: '<svg class="icon sm" viewBox="0 0 16 16" fill="currentColor"><path fill-rule="evenodd" clip-rule="evenodd" d="M10.94 6.84l1.15.66v.96l-1.15.66-.51-.86.78-.45-.78-.45.51-.86zM4.74 1.38L4 1.79v9.42l.74.41 7.2-4.71v-.82l-7.2-4.71zM5 10.28V2.72L10.78 6.5 5 10.28z"/><path d="M11 10a2.5 2.5 0 012.45 2H15v1h-1.5a2.5 2.5 0 01-5 0H7v-1h1.55A2.5 2.5 0 0111 10zm0 1a1.5 1.5 0 100 3 1.5 1.5 0 000-3z"/></svg>',
      file: '<svg class="icon sm" viewBox="0 0 16 16" fill="currentColor"><path fill-rule="evenodd" clip-rule="evenodd" d="M13.71 4.29l-3-3L10 1H4L3 2v12l1 1h9l1-1V5l-.29-.71zM13 14H4V2h5v4h4v8zm-3-9V2l3 3h-3z"/></svg>',
      plus: '<svg class="icon sm" viewBox="0 0 16 16" fill="currentColor"><path d="M14 7v1H8v6H7V8H1V7h6V1h1v6h6z"/></svg>',
      trash: '<svg class="icon sm" viewBox="0 0 16 16" fill="currentColor"><path fill-rule="evenodd" clip-rule="evenodd" d="M10 3h3v1h-1v9l-1 1H4l-1-1V4H2V3h3V2a1 1 0 011-1h3a1 1 0 011 1v1zM9 2H6v1h3V2zM4 13h7V4H4v9zm2-8H5v7h1V5zm1 0h1v7H7V5zm2 0h1v7H9V5z"/></svg>',
      copy: '<svg class="icon sm" viewBox="0 0 16 16" fill="currentColor"><path fill-rule="evenodd" clip-rule="evenodd" d="M4 4l1-1h5.414L14 6.586V14l-1 1H5l-1-1V4zm9 3l-3-3H5v10h8V7z"/><path fill-rule="evenodd" clip-rule="evenodd" d="M3 1L2 2v10l1 1V2h6.414l-1-1H3z"/></svg>',
    };

    function escapeHtml(str) {
      return String(str ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
    }

    function normalizePathKey(p) {
      return String(p || '').replace(/\\\\/g, '/').replace(/\\/+/g, '/').replace(/\\/$/, '').toLowerCase();
    }

    function getSelected() {
      let found = configs.find((c) => c.id === selectedId);
      if (!found && configs.length > 0) {
        selectedId = configs[0].id;
        found = configs[0];
      }
      return found;
    }

    function getPropertyFilesForConfig(cfg) {
      if (!cfg || cfg.kind !== 'spring') return [];
      const modKey = normalizePathKey(cfg.moduleDir);
      const exact = workingPropertyFiles.filter((f) => normalizePathKey(f.moduleDir) === modKey);
      if (exact.length > 0) return exact;
      // Fallback: if moduleDir is parent/child of a discovered file, show matching subtree files
      return workingPropertyFiles.filter((f) => {
        const fk = normalizePathKey(f.moduleDir);
        return fk.startsWith(modKey + '/') || modKey.startsWith(fk + '/');
      });
    }

    function isEnvExpandedFor(cfg) {
      if (!cfg) return false;
      if (envExpandedByConfig.has(cfg.id)) {
        return envExpandedByConfig.get(cfg.id);
      }
      // Auto-expand when existing environment variables are present so they are immediately visible!
      return Object.keys(cfg.env || {}).length > 0;
    }

    function markDirty(id) {
      dirtyIds.add(id);
      updateFooterButtons();
      renderLeftTree();
    }

    function markPropFileDirty(filePath) {
      dirtyPropFilePaths.add(filePath);
      updateFooterButtons();
      renderLeftTree();
    }

    function buildDirtyPayload() {
      const toSave = configs
        .filter((c) => dirtyIds.has(c.id))
        .map((c) => ({ ...c, name: (c.name || '').trim() || 'Runner' }));

      const propUpdates = workingPropertyFiles
        .filter((f) => dirtyPropFilePaths.has(f.filePath))
        .map((f) => ({
          filePath: f.filePath,
          format: f.format,
          entries: f.entries
            .filter((e) => (e.key || '').trim().length > 0)
            .map((e) => ({
              key: e.key.trim(),
              value: String(e.value ?? ''),
              ...(e.docIndex !== undefined ? { docIndex: e.docIndex } : {}),
            })),
        }));

      const parts = [];
      if (dirtyIds.size > 0) parts.push(dirtyIds.size + ' config(s)');
      if (dirtyPropFilePaths.size > 0) parts.push(dirtyPropFilePaths.size + ' property file(s)');

      return {
        dirty: toSave.length > 0 || propUpdates.length > 0,
        configs: toSave,
        propertyFileUpdates: propUpdates,
        summary: parts.join(', '),
        selectedId,
      };
    }

    function updateFooterButtons() {
      const totalDirty = dirtyIds.size + dirtyPropFilePaths.size;
      const hasDirty = totalDirty > 0;
      btnApply.disabled = !hasDirty;
      const dirtyPayload = buildDirtyPayload();
      if (hasDirty) {
        footerStatus.textContent = 'Unsaved changes: ' + dirtyPayload.summary + ' — click Apply or OK';
        footerStatus.classList.add('dirty');
      } else {
        const sel = getSelected();
        footerStatus.textContent = sel?.kind === 'launch'
          ? 'Stored in .vscode/launch.json'
          : sel?.kind === 'task'
            ? 'Auto-discovered task (read-only)'
            : 'Stored in .vscode/eclipse-runner.json';
        footerStatus.classList.remove('dirty');
      }

      vscode.postMessage({
        type: 'dirtyStateChanged',
        ...dirtyPayload,
      });

      const sel = getSelected();
      btnDuplicate.disabled = !sel || sel.kind === 'launch';
      btnDelete.disabled = !sel || sel.kind === 'launch' || sel.kind === 'task';
    }

    function renderLeftTree() {
      const q = filterText.trim().toLowerCase();
      const filtered = configs.filter((c) => {
        if (!q) return true;
        return (
          (c.name || '').toLowerCase().includes(q) ||
          (c.mainClass || '').toLowerCase().includes(q) ||
          (c.command || '').toLowerCase().includes(q) ||
          (c.launchType || '').toLowerCase().includes(q)
        );
      });

      const springItems = filtered.filter((c) => c.kind === 'spring');
      const launchItems = filtered.filter((c) => c.kind === 'launch');
      const cmdItems = filtered.filter((c) => c.kind === 'command');
      const taskItems = filtered.filter((c) => c.kind === 'task');

      let html = '';
      if (springItems.length > 0) {
        html += '<div class="tree-group-header"><span>Spring Boot</span><span>' + springItems.length + '</span></div>';
        for (const item of springItems) {
          html += renderTreeRow(item, ICONS.spring);
        }
      }
      if (launchItems.length > 0) {
        html += '<div class="tree-group-header"><span>launch.json</span><span>' + launchItems.length + '</span></div>';
        for (const item of launchItems) {
          html += renderTreeRow(item, ICONS.launch);
        }
      }
      if (cmdItems.length > 0) {
        html += '<div class="tree-group-header"><span>Custom Commands</span><span>' + cmdItems.length + '</span></div>';
        for (const item of cmdItems) {
          html += renderTreeRow(item, ICONS.command);
        }
      }
      if (taskItems.length > 0) {
        html += '<div class="tree-group-header"><span>Discovered Tasks</span><span>' + taskItems.length + '</span></div>';
        for (const item of taskItems) {
          html += renderTreeRow(item, ICONS.task);
        }
      }

      if (!html) {
        html = '<div style="padding:16px;color:var(--ui-muted);font-size:12px;">No matching configurations.</div>';
      }

      treeListEl.innerHTML = html;
      treeListEl.querySelectorAll('.tree-item').forEach((el) => {
        el.addEventListener('click', () => {
          selectedId = el.dataset.id;
          propFilterText = '';
          renderLeftTree();
          renderRightPane();
          updateFooterButtons();
        });
      });
    }

    function renderTreeRow(item, iconSvg) {
      const isSelected = item.id === selectedId;
      const isActive = item.id === activeId;
      const hasDirtyProp = item.kind === 'spring' &&
        getPropertyFilesForConfig(item).some((f) => dirtyPropFilePaths.has(f.filePath));
      const isDirty = dirtyIds.has(item.id) || hasDirtyProp;
      const prof = item.kind === 'spring' && item.profiles?.length ? item.profiles.join(',') : '';
      const badgeText = prof || (isActive ? 'active' : '');
      return \`
        <div class="tree-item \${isSelected ? 'selected' : ''} \${isDirty ? 'dirty' : ''}" data-id="\${escapeHtml(item.id)}" title="\${escapeHtml(item.name)}">
          <div class="tree-item-main">
            \${iconSvg}
            <span class="tree-item-name">\${escapeHtml(item.name)}\${isDirty ? '<span class="dirty-dot">*</span>' : ''}</span>
          </div>
          \${badgeText ? '<span class="badge">' + escapeHtml(badgeText) + '</span>' : ''}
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

    function renderPropertiesSectionHtml(cfg) {
      const files = getPropertyFilesForConfig(cfg);
      if (files.length === 0) {
        return \`
          <div class="section">
            <div class="section-header">
              <span>Application Properties</span>
              <span class="section-header-sub">application.properties / application.yml</span>
            </div>
            <div class="section-body">
              <div class="notice-box">
                <span>No <code>application*.properties</code> or <code>application*.yml</code> files found for this module directory.</span>
                <button id="btnCreatePropsFile" type="button" class="btn sm">\${ICONS.plus} Create application.properties</button>
              </div>
            </div>
          </div>
        \`;
      }

      let activeFilePath = selectedPropFileByConfig.get(cfg.id);
      let activeFile = files.find((f) => f.filePath === activeFilePath);
      if (!activeFile) {
        activeFile = files[0];
        selectedPropFileByConfig.set(cfg.id, activeFile.filePath);
      }

      const fileOptions = files.map((f) => {
        const isDirty = dirtyPropFilePaths.has(f.filePath);
        const label = f.relativePath + ' (' + f.entries.length + ')' + (isDirty ? ' *' : '');
        return '<option value="' + escapeHtml(f.filePath) + '" ' + (f.filePath === activeFile.filePath ? 'selected' : '') + '>' + escapeHtml(label) + '</option>';
      }).join('');

      const isFileDirty = dirtyPropFilePaths.has(activeFile.filePath);
      return \`
        <div class="section">
          <div class="section-header">
            <span>Application Properties\${isFileDirty ? '<span class="dirty-dot">*</span>' : ''}</span>
            <span class="section-header-sub">\${escapeHtml(activeFile.format.toUpperCase())} • \${activeFile.entries.length} properties</span>
          </div>
          <div class="section-body">
            <div class="table-box">
              <div class="table-toolbar">
                <select id="propFileSelect" title="Select properties/YAML file">\${fileOptions}</select>
                <input id="propFilterInput" type="text" value="\${escapeHtml(propFilterText)}" placeholder="Filter keys or values..." />
                <button id="btnOpenPropFile" type="button" class="btn sm ghost" title="Open file in editor">\${ICONS.file} Open File</button>
                <button id="btnRevertPropFile" type="button" class="btn sm ghost" \${isFileDirty ? '' : 'disabled'} title="Discard unsaved changes to this file">Revert</button>
              </div>
              <div id="propTableContainer" class="table-scroll"></div>
              <div class="table-footer">
                <button id="btnAddPropRow" type="button" class="btn sm">\${ICONS.plus} Add Property</button>
                <span class="hint-text">Edits are saved to disk when you click <strong>Apply</strong> or <strong>OK</strong>. Comments and formatting are preserved.</span>
              </div>
            </div>
          </div>
        </div>
      \`;
    }

    function renderPropertiesTable(cfg) {
      const container = document.getElementById('propTableContainer');
      if (!container) return;
      const files = getPropertyFilesForConfig(cfg);
      const activeFilePath = selectedPropFileByConfig.get(cfg.id);
      const activeFile = files.find((f) => f.filePath === activeFilePath) || files[0];
      if (!activeFile) return;

      const origFile = originalPropertyFiles.find((f) => f.filePath === activeFile.filePath);
      const origByKey = new Map();
      if (origFile) {
        for (const e of origFile.entries) {
          origByKey.set((e.docIndex ?? 0) + '::' + e.key, e.value);
        }
      }

      const q = propFilterText.trim().toLowerCase();
      const visible = activeFile.entries
        .map((entry, idx) => ({ entry, idx }))
        .filter(({ entry }) => {
          if (!q) return true;
          return (
            (entry.key || '').toLowerCase().includes(q) ||
            (entry.value || '').toLowerCase().includes(q) ||
            (entry.comment || '').toLowerCase().includes(q)
          );
        });

      if (visible.length === 0) {
        container.innerHTML = '<div class="table-empty">' +
          (activeFile.entries.length === 0
            ? 'This file has no properties yet. Click <strong>Add Property</strong> below to add one.'
            : 'No properties match "' + escapeHtml(propFilterText) + '".') +
          '</div>';
        return;
      }

      container.innerHTML = \`
        <table class="kv-table">
          <thead>
            <tr>
              <th style="width:42%">Property Key</th>
              <th>Value</th>
              <th style="width:40px"></th>
            </tr>
          </thead>
          <tbody id="propTbody"></tbody>
        </table>
      \`;

      const tbody = document.getElementById('propTbody');
      for (const { entry, idx } of visible) {
        const lookupKey = (entry.docIndex ?? 0) + '::' + entry.key;
        const isNew = !origByKey.has(lookupKey);
        const isMod = !isNew && origByKey.get(lookupKey) !== entry.value;
        const tr = document.createElement('tr');
        if (isNew) tr.className = 'row-new';
        else if (isMod) tr.className = 'row-modified';

        const docTag = (entry.docIndex ?? 0) > 0 ? '<div class="prop-comment">YAML document #' + ((entry.docIndex ?? 0) + 1) + '</div>' : '';
        const commentHtml = entry.comment ? '<div class="prop-comment">' + escapeHtml(entry.comment) + '</div>' : '';

        tr.innerHTML = \`
          <td>
            <input type="text" class="mono pk" value="\${escapeHtml(entry.key)}" placeholder="server.port" />
            \${docTag}\${commentHtml}
          </td>
          <td>
            <input type="text" class="mono pv" value="\${escapeHtml(entry.value)}" placeholder="value" />
          </td>
          <td style="text-align:center;">
            <button type="button" class="icon-btn danger btn-rm-prop" title="Remove property">\${ICONS.trash}</button>
          </td>
        \`;

        tr.querySelector('.pk').addEventListener('input', (e) => {
          activeFile.entries[idx].key = e.target.value;
          markPropFileDirty(activeFile.filePath);
          tr.classList.add('row-modified');
        });
        tr.querySelector('.pv').addEventListener('input', (e) => {
          activeFile.entries[idx].value = e.target.value;
          markPropFileDirty(activeFile.filePath);
          const nextOrig = origByKey.get((activeFile.entries[idx].docIndex ?? 0) + '::' + activeFile.entries[idx].key);
          tr.classList.toggle('row-modified', nextOrig !== undefined && nextOrig !== e.target.value);
          tr.classList.toggle('row-new', nextOrig === undefined);
        });
        tr.querySelector('.btn-rm-prop').addEventListener('click', () => {
          activeFile.entries.splice(idx, 1);
          markPropFileDirty(activeFile.filePath);
          renderPropertiesTable(cfg);
          updatePropHeaderMeta(cfg);
        });
        tbody.appendChild(tr);
      }
    }

    function updatePropHeaderMeta(cfg) {
      const files = getPropertyFilesForConfig(cfg);
      const activeFilePath = selectedPropFileByConfig.get(cfg.id);
      const activeFile = files.find((f) => f.filePath === activeFilePath) || files[0];
      const select = document.getElementById('propFileSelect');
      if (select && activeFile) {
        const opt = Array.from(select.options).find((o) => o.value === activeFile.filePath);
        if (opt) {
          opt.textContent = activeFile.relativePath + ' (' + activeFile.entries.length + ')' +
            (dirtyPropFilePaths.has(activeFile.filePath) ? ' *' : '');
        }
      }
    }

    function renderEnvSectionHtml(cfg, readonly) {
      const envInline = formatEnvInline(cfg.env);
      const expanded = isEnvExpandedFor(cfg);
      const envCount = Object.keys(cfg.env || {}).length;
      return \`
        <div class="form-row top-align">
          <div class="form-label">Environment variables<small>KEY=VALUE; KEY2=VALUE2 (\${envCount})</small></div>
          <div>
            <div class="inline-group">
              <input id="fEnvInline" class="mono" type="text" value="\${escapeHtml(envInline)}" \${readonly ? 'readonly' : ''} placeholder="SPRING_PROFILES_ACTIVE=dev; DB_PORT=5432" />
              <button id="btnToggleEnv" type="button" class="btn sm ghost">\${expanded ? 'Hide Table' : 'Edit Table'}</button>
            </div>
            <div id="envBox" class="table-box" style="display:\${expanded ? 'block' : 'none'}"></div>
          </div>
        </div>
      \`;
    }

    function renderEnvTable(cfg, readonly) {
      const box = document.getElementById('envBox');
      if (!box) return;
      const entries = Object.entries(cfg.env || {});
      box.innerHTML = \`
        <div class="table-scroll">
          <table class="kv-table">
            <thead><tr><th style="width:40%">Name</th><th>Value</th>\${readonly ? '' : '<th style="width:40px"></th>'}</tr></thead>
            <tbody id="envTbody"></tbody>
          </table>
        </div>
        \${readonly ? '' : '<div class="table-footer"><button id="btnAddEnvRow" type="button" class="btn sm">' + ICONS.plus + ' Add Variable</button><span class="hint-text">Synced with inline field above</span></div>'}
      \`;

      const tbody = document.getElementById('envTbody');
      const syncFromTable = () => {
        const nextEnv = {};
        tbody.querySelectorAll('tr').forEach((tr) => {
          const kInput = tr.querySelector('.ek');
          const vInput = tr.querySelector('.ev');
          if (!kInput || !vInput) return;
          const k = kInput.value.trim();
          const v = vInput.value;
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
          <td><input type="text" class="mono ek" value="\${escapeHtml(k)}" \${readonly ? 'readonly' : ''} placeholder="KEY" /></td>
          <td><input type="text" class="mono ev" value="\${escapeHtml(v)}" \${readonly ? 'readonly' : ''} placeholder="VALUE" /></td>
          \${readonly ? '' : '<td style="text-align:center;"><button type="button" class="icon-btn danger btn-rm" title="Remove variable">' + ICONS.trash + '</button></td>'}
        \`;
        if (!readonly) {
          tr.querySelector('.ek').addEventListener('input', syncFromTable);
          tr.querySelector('.ev').addEventListener('input', syncFromTable);
          tr.querySelector('.btn-rm').addEventListener('click', () => {
            tr.remove();
            syncFromTable();
          });
        }
        tbody.appendChild(tr);
      };

      if (entries.length === 0) {
        if (readonly) {
          const tr = document.createElement('tr');
          tr.innerHTML = '<td colspan="2" class="table-empty">No environment variables configured.</td>';
          tbody.appendChild(tr);
        } else {
          addRow();
        }
      } else {
        entries.forEach(([k, v]) => addRow(k, v));
      }

      if (!readonly) {
        document.getElementById('btnAddEnvRow')?.addEventListener('click', () => addRow());
      }
    }

    function renderRightPane() {
      const cfg = getSelected();
      if (!cfg) {
        rightInnerEl.innerHTML = \`
          <div class="empty-state">
            <h3>No Configuration Selected</h3>
            <p>Select a configuration from the list on the left, or click <strong>Add</strong> to create a new Spring Boot or Custom Command configuration.</p>
          </div>
        \`;
        return;
      }

      if (cfg.kind === 'spring') {
        const selectedSet = new Set(cfg.profiles || []);
        const chipsHtml = availableProfiles.length
          ? '<div class="chips">' + availableProfiles.map((p) =>
              '<button type="button" class="chip ' + (selectedSet.has(p) ? 'selected' : '') + '" data-prof="' + escapeHtml(p) + '">' + escapeHtml(p) + '</button>'
            ).join('') + '</div>'
          : '';

        rightInnerEl.innerHTML = \`
          <div class="config-header">
            <div class="title-stack">
              <div class="config-meta">
                <span class="meta-tag">Spring Boot</span>
                \${cfg.projectName ? '<span class="meta-tag">' + escapeHtml(cfg.projectName) + '</span>' : ''}
                \${cfg.source ? '<span>' + escapeHtml(cfg.source) + '</span>' : ''}
              </div>
              <div class="name-row">
                <label for="fName">Name:</label>
                <input id="fName" type="text" value="\${escapeHtml(cfg.name)}" />
              </div>
            </div>
            <div class="quick-actions">
              <button id="btnRunNow" type="button" class="btn primary">\${ICONS.play} Run</button>
              <button id="btnDebugNow" type="button" class="btn">\${ICONS.debug} Debug</button>
              <button id="btnSyncLaunch" type="button" class="btn ghost">Sync launch.json</button>
            </div>
          </div>

          <div class="section">
            <div class="section-header">
              <span>Build and Run</span>
              <span class="section-header-sub">Execution parameters</span>
            </div>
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
                <input id="fMainClass" class="mono" type="text" value="\${escapeHtml(cfg.mainClass)}" placeholder="com.example.Application" />
              </div>
              <div class="form-row">
                <div class="form-label">Working directory<small>Module root containing pom.xml or build.gradle</small></div>
                <input id="fModuleDir" class="mono" type="text" value="\${escapeHtml(cfg.moduleDir)}" />
              </div>
              <div class="form-row">
                <div class="form-label">VM options</div>
                <input id="fVmArgs" class="mono" type="text" value="\${escapeHtml((cfg.vmArgs || []).join(' '))}" placeholder="-Xmx512m -Dspring.output.ansi.enabled=ALWAYS" />
              </div>
              <div class="form-row">
                <div class="form-label">Program arguments</div>
                <input id="fProgramArgs" class="mono" type="text" value="\${escapeHtml((cfg.programArgs || []).join(' '))}" placeholder="--debug" />
              </div>
              \${renderEnvSectionHtml(cfg, false)}
            </div>
          </div>

          <div class="section">
            <div class="section-header">
              <span>Spring Boot</span>
              <span class="section-header-sub">Runtime overrides</span>
            </div>
            <div class="section-body">
              <div class="form-row top-align">
                <div class="form-label">Active profiles<small>Overrides spring.profiles.active</small></div>
                <div>
                  \${chipsHtml}
                  <input id="fProfiles" class="mono" type="text" value="\${escapeHtml((cfg.profiles || []).join(', '))}" placeholder="dev, local" />
                </div>
              </div>
              <div class="form-row">
                <div class="form-label">Server port override<small>Leave blank to use application.properties/yml</small></div>
                <input id="fPort" class="mono" type="number" value="\${cfg.port ?? ''}" placeholder="Default from config / 8080" />
              </div>
              <div class="form-row">
                <div class="form-label">JDWP debug port</div>
                <input id="fJdwpPort" class="mono" type="number" value="\${cfg.jdwpPort ?? ''}" placeholder="5005" />
              </div>
            </div>
          </div>

          \${renderPropertiesSectionHtml(cfg)}

          <div class="section">
            <div class="section-header">
              <span>Logs &amp; Launch Options</span>
            </div>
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
      } else if (cfg.kind === 'launch') {
        const launchJsonPath = (cfg.workspaceFolderPath || defaultRoot) + '/.vscode/launch.json';
        rightInnerEl.innerHTML = \`
          <div class="config-header">
            <div class="title-stack">
              <div class="config-meta">
                <span class="meta-tag">launch.json</span>
                <span class="meta-tag">\${escapeHtml(cfg.launchType)}</span>
                <span class="meta-tag">\${escapeHtml(cfg.request)}</span>
              </div>
              <div class="name-row">
                <label for="fName">Name:</label>
                <input id="fName" type="text" value="\${escapeHtml(cfg.name)}" />
              </div>
            </div>
            <div class="quick-actions">
              <button id="btnRunNow" type="button" class="btn primary">\${ICONS.play} Run</button>
              <button id="btnDebugNow" type="button" class="btn">\${ICONS.debug} Debug</button>
              <button id="btnOpenLaunchJson" type="button" class="btn ghost">\${ICONS.file} Open launch.json</button>
            </div>
          </div>

          <div class="section">
            <div class="section-header">
              <span>Launch Configuration Properties</span>
              <span class="section-header-sub">Loaded from .vscode/launch.json</span>
            </div>
            <div class="section-body">
              <div class="form-row">
                <div class="form-label">Type</div>
                <input id="fLaunchType" class="mono" type="text" value="\${escapeHtml(cfg.launchType)}" />
              </div>
              <div class="form-row">
                <div class="form-label">Request</div>
                <select id="fLaunchRequest">
                  <option value="launch" \${cfg.request === 'launch' ? 'selected' : ''}>launch</option>
                  <option value="attach" \${cfg.request === 'attach' ? 'selected' : ''}>attach</option>
                </select>
              </div>
              <div class="form-row">
                <div class="form-label">Main class</div>
                <input id="fLaunchMainClass" class="mono" type="text" value="\${escapeHtml(cfg.mainClass || '')}" placeholder="com.example.Application" />
              </div>
              <div class="form-row">
                <div class="form-label">Project name</div>
                <input id="fLaunchProject" class="mono" type="text" value="\${escapeHtml(cfg.projectName || '')}" />
              </div>
              <div class="form-row">
                <div class="form-label">VM options</div>
                <input id="fLaunchVmArgs" class="mono" type="text" value="\${escapeHtml(cfg.vmArgs || '')}" placeholder="-Xmx512m" />
              </div>
              <div class="form-row">
                <div class="form-label">Program arguments</div>
                <input id="fLaunchArgs" class="mono" type="text" value="\${escapeHtml(cfg.args || '')}" />
              </div>
              <div class="form-row">
                <div class="form-label">Working directory (cwd)</div>
                <input id="fLaunchCwd" class="mono" type="text" value="\${escapeHtml(cfg.cwd || '')}" />
              </div>
              <div class="form-row">
                <div class="form-label">Host / Port (attach)</div>
                <div class="inline-group">
                  <input id="fLaunchHost" class="mono" type="text" value="\${escapeHtml(cfg.hostName || '')}" placeholder="localhost" />
                  <input id="fLaunchPort" class="mono" type="number" value="\${cfg.port ?? ''}" placeholder="5005" style="max-width:130px" />
                </div>
              </div>
              \${renderEnvSectionHtml(cfg, false)}
            </div>
          </div>
          <div class="hint-text">File: <code>\${escapeHtml(launchJsonPath)}</code></div>
        \`;
      } else {
        const isTask = cfg.kind === 'task';
        rightInnerEl.innerHTML = \`
          <div class="config-header">
            <div class="title-stack">
              <div class="config-meta">
                <span class="meta-tag">\${isTask ? 'Discovered Task' : 'Custom Command'}</span>
                \${cfg.category ? '<span class="meta-tag">' + escapeHtml(cfg.category) + '</span>' : ''}
              </div>
              <div class="name-row">
                <label for="fName">Name:</label>
                <input id="fName" type="text" value="\${escapeHtml(cfg.name)}" \${isTask ? 'readonly' : ''} />
              </div>
            </div>
            <div class="quick-actions">
              <button id="btnRunNow" type="button" class="btn primary">\${ICONS.play} Run</button>
              \${isTask ? '<button id="btnDuplicateAsCustom" type="button" class="btn">' + ICONS.copy + ' Duplicate to Edit</button>' : ''}
            </div>
          </div>

          \${isTask ? '<div class="notice-box" style="margin-bottom:16px;"><span>Auto-discovered tasks are read-only. Click <strong>Duplicate to Edit</strong> to create an editable copy.</span></div>' : ''}

          <div class="section">
            <div class="section-header">
              <span>Execute</span>
            </div>
            <div class="section-body">
              <div class="form-row">
                <div class="form-label">Script / Command</div>
                <input id="fCommand" class="mono" type="text" value="\${escapeHtml(cfg.command)}" \${isTask ? 'readonly' : ''} placeholder="./mvnw clean test -DskipITs" />
              </div>
              <div class="form-row">
                <div class="form-label">Working directory</div>
                <input id="fCwd" class="mono" type="text" value="\${escapeHtml(cfg.cwd)}" \${isTask ? 'readonly' : ''} />
              </div>
              \${renderEnvSectionHtml(cfg, isTask)}
            </div>
          </div>

          <div class="section">
            <div class="section-header"><span>Options</span></div>
            <div class="section-body">
              <label class="checkbox-line">
                <input id="fClear" type="checkbox" \${cfg.clearBeforeRun !== false ? 'checked' : ''} \${isTask ? 'disabled' : ''} />
                <span>Clear console before launch</span>
              </label>
            </div>
          </div>
        \`;
      }

      bindRightPaneEvents(cfg);
      if (isEnvExpandedFor(cfg)) {
        renderEnvTable(cfg, cfg.kind === 'task');
      }
      if (cfg.kind === 'spring' && getPropertyFilesForConfig(cfg).length > 0) {
        renderPropertiesTable(cfg);
      }
    }

    function bindRightPaneEvents(cfg) {
      const readonly = cfg.kind === 'task';

      const bindInput = (id, handler) => {
        const el = document.getElementById(id);
        if (!el || readonly) return;
        el.addEventListener('input', () => {
          handler(el);
          markDirty(cfg.id);
        });
      };
      const bindChange = (id, handler) => {
        const el = document.getElementById(id);
        if (!el || readonly) return;
        el.addEventListener('change', () => {
          handler(el);
          markDirty(cfg.id);
        });
      };

      bindInput('fName', (el) => { cfg.name = el.value; });
      bindChange('fClear', (el) => { cfg.clearBeforeRun = el.checked; });
      bindInput('fEnvInline', (el) => {
        cfg.env = parseEnvInline(el.value);
        if (isEnvExpandedFor(cfg)) renderEnvTable(cfg, readonly);
      });

      const toggleEnvBtn = document.getElementById('btnToggleEnv');
      if (toggleEnvBtn) {
        toggleEnvBtn.addEventListener('click', () => {
          const next = !isEnvExpandedFor(cfg);
          envExpandedByConfig.set(cfg.id, next);
          const box = document.getElementById('envBox');
          box.style.display = next ? 'block' : 'none';
          toggleEnvBtn.textContent = next ? 'Hide Table' : 'Edit Table';
          if (next) renderEnvTable(cfg, readonly);
        });
      }

      document.getElementById('btnRunNow')?.addEventListener('click', () => {
        if (cfg.kind !== 'task') {
          cfg.name = (cfg.name || '').trim() || 'Runner';
          dirtyIds.delete(cfg.id);
          updateFooterButtons();
        }
        vscode.postMessage({ type: 'run', payload: cfg });
      });

      document.getElementById('btnDuplicateAsCustom')?.addEventListener('click', () => {
        duplicateConfig(cfg);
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
          rightInnerEl.querySelectorAll('.chip').forEach((chip) => {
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

        rightInnerEl.querySelectorAll('.chip').forEach((chip) => {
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
            const input = document.getElementById('fProfiles');
            if (input) input.value = list.join(', ');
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

        // Application Properties bindings
        document.getElementById('btnCreatePropsFile')?.addEventListener('click', () => {
          vscode.postMessage({ type: 'createPropertiesFile', moduleDir: cfg.moduleDir });
        });
        document.getElementById('propFileSelect')?.addEventListener('change', (e) => {
          selectedPropFileByConfig.set(cfg.id, e.target.value);
          propFilterText = '';
          renderRightPane();
        });
        document.getElementById('propFilterInput')?.addEventListener('input', (e) => {
          propFilterText = e.target.value;
          renderPropertiesTable(cfg);
        });
        document.getElementById('btnOpenPropFile')?.addEventListener('click', () => {
          const files = getPropertyFilesForConfig(cfg);
          const f = files.find((x) => x.filePath === selectedPropFileByConfig.get(cfg.id)) || files[0];
          if (f) vscode.postMessage({ type: 'openFile', filePath: f.filePath });
        });
        document.getElementById('btnRevertPropFile')?.addEventListener('click', () => {
          const fp = selectedPropFileByConfig.get(cfg.id);
          const orig = originalPropertyFiles.find((x) => x.filePath === fp);
          const idx = workingPropertyFiles.findIndex((x) => x.filePath === fp);
          if (orig && idx >= 0) {
            workingPropertyFiles[idx] = structuredClone(orig);
            dirtyPropFilePaths.delete(fp);
            updateFooterButtons();
            renderLeftTree();
            renderRightPane();
          }
        });
        document.getElementById('btnAddPropRow')?.addEventListener('click', () => {
          const files = getPropertyFilesForConfig(cfg);
          const f = files.find((x) => x.filePath === selectedPropFileByConfig.get(cfg.id)) || files[0];
          if (!f) return;
          f.entries.push({ key: '', value: '', docIndex: 0 });
          propFilterText = '';
          const filterEl = document.getElementById('propFilterInput');
          if (filterEl) filterEl.value = '';
          markPropFileDirty(f.filePath);
          renderPropertiesTable(cfg);
          updatePropHeaderMeta(cfg);
          const inputs = document.querySelectorAll('#propTbody .pk');
          if (inputs.length > 0) inputs[inputs.length - 1].focus();
        });
      } else if (cfg.kind === 'launch') {
        bindInput('fLaunchType', (el) => { cfg.launchType = el.value.trim(); });
        bindChange('fLaunchRequest', (el) => { cfg.request = el.value; });
        bindInput('fLaunchMainClass', (el) => { cfg.mainClass = el.value.trim() || undefined; });
        bindInput('fLaunchProject', (el) => { cfg.projectName = el.value.trim() || undefined; });
        bindInput('fLaunchVmArgs', (el) => { cfg.vmArgs = el.value || undefined; });
        bindInput('fLaunchArgs', (el) => { cfg.args = el.value || undefined; });
        bindInput('fLaunchCwd', (el) => { cfg.cwd = el.value.trim() || undefined; });
        bindInput('fLaunchHost', (el) => { cfg.hostName = el.value.trim() || undefined; });
        bindInput('fLaunchPort', (el) => {
          const v = Number.parseInt(el.value, 10);
          cfg.port = Number.isFinite(v) && v > 0 ? v : undefined;
        });

        document.getElementById('btnDebugNow')?.addEventListener('click', () => {
          cfg.name = (cfg.name || '').trim() || 'Launch Configuration';
          dirtyIds.delete(cfg.id);
          updateFooterButtons();
          vscode.postMessage({ type: 'debug', payload: cfg });
        });
        document.getElementById('btnOpenLaunchJson')?.addEventListener('click', () => {
          vscode.postMessage({
            type: 'openFile',
            filePath: (cfg.workspaceFolderPath || defaultRoot) + '/.vscode/launch.json',
          });
        });
      } else if (cfg.kind === 'command') {
        bindInput('fCommand', (el) => { cfg.command = el.value; });
        bindInput('fCwd', (el) => { cfg.cwd = el.value.trim(); });
      }
    }

    function duplicateConfig(sel) {
      if (!sel || sel.kind === 'launch') return;
      const copy = structuredClone(sel);
      const nextKind = sel.kind === 'task' ? 'command' : sel.kind;
      copy.kind = nextKind;
      copy.id = nextKind + ':custom:' + crypto.randomUUID();
      copy.name = sel.name + ' (Copy)';
      copy.source = 'user';
      configs.push(copy);
      selectedId = copy.id;
      markDirty(copy.id);
      renderRightPane();
    }

    // Left toolbar actions
    document.getElementById('btnAddMenu').addEventListener('click', (e) => {
      e.stopPropagation();
      addDropdown.classList.toggle('open');
    });
    document.addEventListener('click', () => addDropdown.classList.remove('open'));
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        addDropdown.classList.remove('open');
      }
    });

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

    btnDuplicate.addEventListener('click', () => duplicateConfig(getSelected()));

    btnDelete.addEventListener('click', () => {
      const sel = getSelected();
      if (!sel || sel.kind === 'launch' || sel.kind === 'task') return;
      if (dirtyIds.has(sel.id) && !appState.configs.some((c) => c.id === sel.id)) {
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

    document.getElementById('btnRefresh').addEventListener('click', () => {
      vscode.postMessage({ type: 'refresh', selectedId });
    });

    document.getElementById('btnExtSettings').addEventListener('click', () => {
      vscode.postMessage({ type: 'openExtensionSettings' });
    });

    document.getElementById('filterInput').addEventListener('input', (e) => {
      filterText = e.target.value;
      renderLeftTree();
    });

    function saveDirty(closeAfter) {
      const dirtyPayload = buildDirtyPayload();
      if (!dirtyPayload.dirty) {
        if (closeAfter) vscode.postMessage({ type: 'cancel' });
        return;
      }
      vscode.postMessage({
        type: 'saveMany',
        configs: dirtyPayload.configs,
        propertyFileUpdates: dirtyPayload.propertyFileUpdates,
        closeAfter,
      });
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
        originalPropertyFiles = (appState.propertyFiles || []).map((f) => structuredClone(f));
        workingPropertyFiles = (appState.propertyFiles || []).map((f) => structuredClone(f));
        selectedId = appState.selectedId || configs[0]?.id;
        activeId = appState.activeId;
        availableProfiles = appState.availableProfiles || [];
        defaultRoot = appState.defaultRoot || '';
        dirtyIds.clear();
        dirtyPropFilePaths.clear();
        renderLeftTree();
        renderRightPane();
        updateFooterButtons();
      } else if (msg.type === 'propertyFilesReloaded') {
        originalPropertyFiles = (msg.payload.propertyFiles || []).map((f) => structuredClone(f));
        workingPropertyFiles = (msg.payload.propertyFiles || []).map((f) => structuredClone(f));
        const sel = getSelected();
        if (sel && msg.payload.selectedFilePath) {
          selectedPropFileByConfig.set(sel.id, msg.payload.selectedFilePath);
        }
        renderRightPane();
        updateFooterButtons();
      } else if (msg.type === 'savedAck') {
        const renamed = msg.payload.renamedIdMap || {};
        if (renamed[selectedId]) {
          selectedId = renamed[selectedId];
        }
        appState.configs = msg.payload.configs || appState.configs;
        configs = (appState.configs || []).map((c) => structuredClone(c));
        activeId = msg.payload.activeId;
        if (msg.payload.availableProfiles) {
          availableProfiles = msg.payload.availableProfiles;
        }
        if (msg.payload.propertyFiles) {
          originalPropertyFiles = msg.payload.propertyFiles.map((f) => structuredClone(f));
          workingPropertyFiles = msg.payload.propertyFiles.map((f) => structuredClone(f));
        }
        dirtyIds.clear();
        dirtyPropFilePaths.clear();
        renderLeftTree();
        renderRightPane();
        updateFooterButtons();
      } else if (msg.type === 'restoreDirty') {
        applyRestoreDirty(msg.payload || {});
        renderLeftTree();
        renderRightPane();
        updateFooterButtons();
      }
    });

    function applyRestoreDirty(rd) {
      if (!rd) return;
      for (const c of (rd.configs || [])) {
        const idx = configs.findIndex((x) => x.id === c.id);
        if (idx >= 0) configs[idx] = structuredClone(c);
        else configs.push(structuredClone(c));
        dirtyIds.add(c.id);
      }
      for (const pf of (rd.propertyFileUpdates || [])) {
        const target = workingPropertyFiles.find((x) => x.filePath === pf.filePath);
        if (target) {
          target.entries = (pf.entries || []).map((e) => ({ ...e }));
          dirtyPropFilePaths.add(pf.filePath);
        }
      }
      if (rd.selectedId) {
        selectedId = rd.selectedId;
      }
    }

    if (appState.restoreDirty) {
      applyRestoreDirty(appState.restoreDirty);
    }

    renderLeftTree();
    renderRightPane();
    updateFooterButtons();
  </script>
</body>
</html>`;
  }
}
