import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { SpringCodeLensProvider } from './codeLensProvider';
import { ConfigEditorPanel, EditableConfig, PanelConfig } from './configEditorPanel';
import {
  loadWorkspaceConfigFile,
  mergeDiscoveredAndSavedSpringApps,
  saveWorkspaceConfigFile,
  syncSpringConfigToLaunchJson,
  updateLaunchConfigInLaunchJson,
} from './configStore';
import { discoverWorkspace } from './discovery';
import {
  applyPropertyFileUpdate,
  discoverModulePropertyFiles,
} from './propertiesStore';
import { ProcessManager } from './processManager';
import { StatusBarRunToolbar } from './statusBarToolbar';
import { BootRunnerTreeProvider, RunnerTreeItem } from './treeProvider';
import {
  AnyRunnerConfig,
  CommandRunnerConfig,
  ConfigPropertyFile,
  LaunchRunnerConfig,
  SpringRunnerConfig,
} from './types';

interface WorkspaceSnapshot {
  root: string;
  springApps: SpringRunnerConfig[];
  launchConfigs: LaunchRunnerConfig[];
  commands: CommandRunnerConfig[];
  availableProfiles: string[];
}

export function activate(context: vscode.ExtensionContext): void {
  const processManager = new ProcessManager();
  const treeProvider = new BootRunnerTreeProvider(processManager);
  const statusBarToolbar = new StatusBarRunToolbar();
  const codeLensProvider = new SpringCodeLensProvider(processManager);

  context.subscriptions.push(
    processManager,
    statusBarToolbar,
    vscode.languages.registerCodeLensProvider(
      [{ language: 'java' }, { language: 'kotlin' }],
      codeLensProvider
    )
  );

  const treeView = vscode.window.createTreeView('eclipseBootRunner.explorer', {
    treeDataProvider: treeProvider,
    showCollapseAll: true,
  });
  context.subscriptions.push(treeView);

  let snapshots: WorkspaceSnapshot[] = [];
  let activeId: string | undefined;

  function getAllConfigs(): AnyRunnerConfig[] {
    const all: AnyRunnerConfig[] = [];
    for (const s of snapshots) {
      all.push(...s.springApps, ...s.launchConfigs, ...s.commands);
    }
    return all;
  }

  function findConfigById(id: string | undefined): AnyRunnerConfig | undefined {
    if (!id) return undefined;
    return getAllConfigs().find((c) => c.id === id);
  }

  function getActiveConfig(): AnyRunnerConfig | undefined {
    const found = findConfigById(activeId);
    if (found) return found;
    // Default priority: first Spring app -> first launch config -> first command
    for (const s of snapshots) {
      if (s.springApps.length > 0) return s.springApps[0];
    }
    for (const s of snapshots) {
      if (s.launchConfigs.length > 0) return s.launchConfigs[0];
    }
    for (const s of snapshots) {
      if (s.commands.length > 0) return s.commands[0];
    }
    return undefined;
  }

  function findWorkspaceRootForConfig(config: AnyRunnerConfig): string {
    if (config.kind === 'spring') {
      const folder = vscode.workspace.getWorkspaceFolder(
        vscode.Uri.file(config.moduleDir)
      );
      if (folder) return folder.uri.fsPath;
    } else if (config.kind === 'launch') {
      return config.workspaceFolderPath;
    } else {
      const folder = vscode.workspace.getWorkspaceFolder(
        vscode.Uri.file(config.cwd)
      );
      if (folder) return folder.uri.fsPath;
    }
    return (
      vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? process.cwd()
    );
  }

  function getAllAvailableProfiles(): string[] {
    const set = new Set<string>();
    for (const s of snapshots) {
      for (const p of s.availableProfiles) {
        set.add(p);
      }
    }
    return Array.from(set).sort();
  }

  function updateContextAndStatusBar(): void {
    const settings = vscode.workspace.getConfiguration('eclipseBootRunner');
    const showEditorActions = settings.get<boolean>(
      'showEditorTitleActions',
      true
    );
    const showEditorRunMenu = settings.get<boolean>(
      'showEditorTitleRunMenu',
      false
    );
    const showStatusBar = settings.get<boolean>('showStatusBar', true);

    const active = getActiveConfig();
    if (active && active.id !== activeId) {
      activeId = active.id;
    }

    const activeRuntime = active ? processManager.getState(active.id) : undefined;
    const activeIsRunning = activeRuntime
      ? activeRuntime.status !== 'stopped'
      : false;
    const anyRunning = processManager.anyRunning();
    const hasRunnable = getAllConfigs().length > 0;
    const activeSupportsDebug = Boolean(
      active && (active.kind === 'spring' || active.kind === 'launch')
    );
    const activeIsEditable = Boolean(active);
    const activeIsSpring = Boolean(active && active.kind === 'spring');

    void vscode.commands.executeCommand(
      'setContext',
      'eclipseBootRunner.showEditorTitleActions',
      showEditorActions
    );
    void vscode.commands.executeCommand(
      'setContext',
      'eclipseBootRunner.showEditorTitleRunMenu',
      showEditorRunMenu
    );
    void vscode.commands.executeCommand(
      'setContext',
      'eclipseBootRunner.hasRunnable',
      hasRunnable
    );
    void vscode.commands.executeCommand(
      'setContext',
      'eclipseBootRunner.activeSupportsDebug',
      activeSupportsDebug
    );
    void vscode.commands.executeCommand(
      'setContext',
      'eclipseBootRunner.activeIsEditable',
      activeIsEditable
    );
    void vscode.commands.executeCommand(
      'setContext',
      'eclipseBootRunner.activeIsSpring',
      activeIsSpring
    );
    void vscode.commands.executeCommand(
      'setContext',
      'eclipseBootRunner.activeIsRunning',
      activeIsRunning
    );
    void vscode.commands.executeCommand(
      'setContext',
      'eclipseBootRunner.anyRunning',
      anyRunning
    );

    statusBarToolbar.update({
      visible: showStatusBar,
      active,
      activeRuntime,
      anyRunning,
    });
  }

  function reloadAll(): void {
    const folders = vscode.workspace.workspaceFolders ?? [];
    const settings = vscode.workspace.getConfiguration('eclipseBootRunner');
    const includeAutoTasks = settings.get<boolean>('autoDiscoverTasks', true);

    const nextSnapshots: WorkspaceSnapshot[] = [];
    let persistedActiveId: string | undefined;

    for (const folder of folders) {
      const root = folder.uri.fsPath;
      const saved = loadWorkspaceConfigFile(root);
      if (!persistedActiveId && saved.activeId) {
        persistedActiveId = saved.activeId;
      }

      const discovered = discoverWorkspace(root, includeAutoTasks);
      const mergedSpring = mergeDiscoveredAndSavedSpringApps(
        discovered.springApps,
        saved.springApps,
        saved.hiddenIds ?? []
      );

      // Merge user commands and discovered tasks
      const combinedCommands: CommandRunnerConfig[] = [
        ...saved.commands,
        ...discovered.discoveredTasks,
      ];

      nextSnapshots.push({
        root,
        springApps: mergedSpring,
        launchConfigs: discovered.launchConfigs,
        commands: combinedCommands,
        availableProfiles: discovered.availableProfiles,
      });
    }

    snapshots = nextSnapshots;
    if (!activeId && persistedActiveId) {
      activeId = persistedActiveId;
    }

    const flatSpring = snapshots.flatMap((s) => s.springApps);
    const flatLaunch = snapshots.flatMap((s) => s.launchConfigs);
    const flatCommands = snapshots.flatMap((s) => s.commands);

    const resolvedActive = getActiveConfig()?.id;
    activeId = resolvedActive;

    treeProvider.updateData({
      springApps: flatSpring,
      launchConfigs: flatLaunch,
      commands: flatCommands,
      activeId,
    });
    codeLensProvider.setSpringApps(flatSpring);

    updateContextAndStatusBar();
  }

  function persistWorkspaceSnapshot(
    workspaceRoot: string,
    mutator: (data: ReturnType<typeof loadWorkspaceConfigFile>) => void
  ): void {
    const current = loadWorkspaceConfigFile(workspaceRoot);
    mutator(current);
    saveWorkspaceConfigFile(workspaceRoot, current);
    reloadAll();
  }

  function setActiveConfigId(id: string): void {
    activeId = id;
    const cfg = findConfigById(id);
    if (cfg) {
      const root = findWorkspaceRootForConfig(cfg);
      const saved = loadWorkspaceConfigFile(root);
      saved.activeId = id;
      saveWorkspaceConfigFile(root, saved);
    }
    reloadAll();
  }

  function resolveTargetConfig(arg?: unknown): AnyRunnerConfig | undefined {
    if (arg instanceof RunnerTreeItem) {
      return arg.config;
    }
    if (typeof arg === 'string') {
      return findConfigById(arg);
    }
    return getActiveConfig();
  }

  async function saveEditableConfig(updated: EditableConfig): Promise<void> {
    const root = findWorkspaceRootForConfig(updated);
    persistWorkspaceSnapshot(root, (file) => {
      if (updated.kind === 'spring') {
        const idx = file.springApps.findIndex((a) => a.id === updated.id);
        if (idx >= 0) {
          file.springApps[idx] = updated;
        } else {
          file.springApps.push(updated);
        }
      } else {
        const cmd: CommandRunnerConfig = {
          ...updated,
          kind: 'command',
          source: 'user',
        };
        const idx = file.commands.findIndex((c) => c.id === cmd.id);
        if (idx >= 0) {
          file.commands[idx] = cmd;
        } else {
          file.commands.push(cmd);
        }
      }
      file.activeId = updated.id;
    });
    activeId = updated.id;
  }

  async function deleteEditableConfig(target: EditableConfig): Promise<void> {
    if (processManager.isRunning(target.id)) {
      await processManager.stop(target.id);
    }
    const root = findWorkspaceRootForConfig(target);
    persistWorkspaceSnapshot(root, (file) => {
      if (target.kind === 'spring') {
        file.springApps = file.springApps.filter((a) => a.id !== target.id);
        if (target.source === 'discovered') {
          file.hiddenIds = Array.from(
            new Set([...(file.hiddenIds ?? []), target.id])
          );
        }
      } else {
        file.commands = file.commands.filter((c) => c.id !== target.id);
      }
      if (file.activeId === target.id) {
        file.activeId = undefined;
      }
    });
  }

  function collectAllPropertyFiles(): ConfigPropertyFile[] {
    const byPath = new Map<string, ConfigPropertyFile>();
    for (const s of snapshots) {
      const moduleDirs = new Set<string>([
        ...s.springApps.map((a) => a.moduleDir),
        s.root,
      ]);
      for (const modDir of moduleDirs) {
        const found = discoverModulePropertyFiles(modDir, s.root);
        for (const f of found) {
          const key =
            process.platform === 'win32'
              ? path.resolve(f.filePath).toLowerCase()
              : path.resolve(f.filePath);
          if (!byPath.has(key)) {
            byPath.set(key, f);
          }
        }
      }
    }
    return Array.from(byPath.values());
  }

  function openEditorFor(config: PanelConfig): void {
    ConfigEditorPanel.open(config, {
      onSave: saveEditableConfig,
      onSaveLaunch: async (cfg) => {
        const root = cfg.workspaceFolderPath || findWorkspaceRootForConfig(cfg);
        updateLaunchConfigInLaunchJson(root, cfg);
        reloadAll();
        const nextId = `launch:${root}:${cfg.name}`;
        if (activeId === cfg.id) {
          setActiveConfigId(nextId);
        }
      },
      onSavePropertyFiles: async (updates) => {
        for (const update of updates) {
          try {
            applyPropertyFileUpdate(update);
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            void vscode.window.showErrorMessage(
              `Failed to save ${path.basename(update.filePath)}: ${msg}`
            );
          }
        }
        reloadAll();
      },
      onOpenFile: async (filePath) => {
        try {
          const uri = vscode.Uri.file(filePath);
          await vscode.window.showTextDocument(uri);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          void vscode.window.showErrorMessage(`Could not open ${filePath}: ${msg}`);
        }
      },
      onCreatePropertiesFile: async (moduleDir) => {
        try {
          const resDir = path.join(moduleDir, 'src', 'main', 'resources');
          const targetPath = path.join(resDir, 'application.properties');
          if (!fs.existsSync(targetPath)) {
            fs.mkdirSync(resDir, { recursive: true });
            fs.writeFileSync(
              targetPath,
              '# Spring Boot application configuration\nserver.port=8080\n',
              'utf8'
            );
          }
          reloadAll();
          return path.resolve(targetPath);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          void vscode.window.showErrorMessage(
            `Failed to create application.properties: ${msg}`
          );
          return undefined;
        }
      },
      onOpenExtensionSettings: async () => {
        await vscode.commands.executeCommand(
          'workbench.action.openSettings',
          'eclipseBootRunner'
        );
      },
      onRun: async (cfg) => {
        setActiveConfigId(cfg.id);
        await processManager.run(cfg);
      },
      onDebug: async (cfg) => {
        setActiveConfigId(cfg.id);
        await processManager.debug(cfg);
      },
      onDelete: deleteEditableConfig,
      onSyncLaunchJson: async (cfg) => {
        const root = findWorkspaceRootForConfig(cfg);
        const launchPath = syncSpringConfigToLaunchJson(root, cfg);
        reloadAll();
        vscode.window.showInformationMessage(
          `Synced "${cfg.name}" to ${path.basename(launchPath)}.`
        );
      },
      getConfigsSnapshot: () => ({
        configs: snapshots.flatMap((s) => [
          ...s.springApps,
          ...s.launchConfigs,
          ...s.commands,
        ]),
        availableProfiles: getAllAvailableProfiles(),
        activeId,
        defaultRoot:
          vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? process.cwd(),
        propertyFiles: collectAllPropertyFiles(),
      }),
    });
  }

  // Listen to runtime state changes
  context.subscriptions.push(
    processManager.onDidChangeState(() => {
      treeProvider.refresh();
      codeLensProvider.refresh();
      updateContextAndStatusBar();
    })
  );

  // Register commands
  context.subscriptions.push(
    vscode.commands.registerCommand('eclipseBootRunner.runActive', async () => {
      const target = getActiveConfig();
      if (!target) {
        vscode.window.showInformationMessage(
          'No Spring Boot app or command found. Add one in the Java Boot & Task Runner view.'
        );
        return;
      }
      await processManager.run(target);
    }),

    vscode.commands.registerCommand('eclipseBootRunner.debugActive', async () => {
      const target = getActiveConfig();
      if (!target) {
        vscode.window.showInformationMessage(
          'No Spring Boot or Launch configuration selected to debug.'
        );
        return;
      }
      await processManager.debug(target);
    }),

    vscode.commands.registerCommand(
      'eclipseBootRunner.restartActive',
      async () => {
        const active = getActiveConfig();
        const targetId =
          active && processManager.isRunning(active.id)
            ? active.id
            : processManager.getFirstRunningId();
        const target = findConfigById(targetId) ?? active;
        if (target) {
          await processManager.restart(target);
        }
      }
    ),

    vscode.commands.registerCommand('eclipseBootRunner.stopActive', async () => {
      const active = getActiveConfig();
      const targetId =
        active && processManager.isRunning(active.id)
          ? active.id
          : processManager.getFirstRunningId();
      if (targetId) {
        await processManager.stop(targetId);
      }
    }),

    vscode.commands.registerCommand('eclipseBootRunner.stopAll', async () => {
      await processManager.stopAll();
    }),

    vscode.commands.registerCommand('eclipseBootRunner.runItem', async (arg) => {
      const target = resolveTargetConfig(arg);
      if (!target) return;
      setActiveConfigId(target.id);
      await processManager.run(target);
    }),

    vscode.commands.registerCommand(
      'eclipseBootRunner.debugItem',
      async (arg) => {
        const target = resolveTargetConfig(arg);
        if (!target) return;
        setActiveConfigId(target.id);
        await processManager.debug(target);
      }
    ),

    vscode.commands.registerCommand(
      'eclipseBootRunner.restartItem',
      async (arg) => {
        const target = resolveTargetConfig(arg);
        if (!target) return;
        await processManager.restart(target);
      }
    ),

    vscode.commands.registerCommand('eclipseBootRunner.stopItem', async (arg) => {
      const target = resolveTargetConfig(arg);
      if (!target) return;
      await processManager.stop(target.id);
    }),

    vscode.commands.registerCommand(
      'eclipseBootRunner.showTerminal',
      (arg) => {
        const target = resolveTargetConfig(arg);
        if (target) {
          processManager.showTerminal(target.id);
        }
      }
    ),

    vscode.commands.registerCommand(
      'eclipseBootRunner.openBrowser',
      async (arg) => {
        const target = resolveTargetConfig(arg);
        if (!target || target.kind !== 'spring') return;
        const runtime = processManager.getState(target.id);
        const port = runtime.detectedPort ?? target.port ?? 8080;
        await vscode.env.openExternal(
          vscode.Uri.parse(`http://localhost:${port}`)
        );
      }
    ),

    vscode.commands.registerCommand(
      'eclipseBootRunner.setActiveItem',
      (arg) => {
        const target = resolveTargetConfig(arg);
        if (target) {
          setActiveConfigId(target.id);
        }
      }
    ),

    vscode.commands.registerCommand(
      'eclipseBootRunner.selectActive',
      async () => {
        const all = getAllConfigs();
        if (all.length === 0) {
          const action = await vscode.window.showInformationMessage(
            'No runner configurations yet.',
            'New Spring Boot Config',
            'New Custom Command'
          );
          if (action === 'New Spring Boot Config') {
            await vscode.commands.executeCommand(
              'eclipseBootRunner.addSpringConfig'
            );
          } else if (action === 'New Custom Command') {
            await vscode.commands.executeCommand(
              'eclipseBootRunner.addCommand'
            );
          }
          return;
        }

        const picked = await vscode.window.showQuickPick(
          all.map((cfg) => {
            const rt = processManager.getState(cfg.id);
            const stateLabel =
              rt.status !== 'stopped' ? ` [${rt.status.toUpperCase()}]` : '';
            const detail =
              cfg.kind === 'spring'
                ? `${cfg.mainClass}${cfg.profiles.length ? ` • profiles: ${cfg.profiles.join(',')}` : ''}`
                : cfg.kind === 'launch'
                  ? `launch.json (${cfg.launchType})`
                  : cfg.command;
            return {
              label: `${cfg.id === activeId ? '$(pinned) ' : ''}${cfg.name}${stateLabel}`,
              description: cfg.kind.toUpperCase(),
              detail,
              cfg,
            };
          }),
          {
            placeHolder: 'Select active Spring Boot or Command Runner configuration',
          }
        );

        if (picked) {
          setActiveConfigId(picked.cfg.id);
        }
      }
    ),

    vscode.commands.registerCommand(
      'eclipseBootRunner.runTaskPicker',
      async () => {
        const all = getAllConfigs();
        if (all.length === 0) {
          const action = await vscode.window.showInformationMessage(
            'No runner configurations yet.',
            'New Spring Boot Config',
            'New Custom Command'
          );
          if (action === 'New Spring Boot Config') {
            await vscode.commands.executeCommand(
              'eclipseBootRunner.addSpringConfig'
            );
          } else if (action === 'New Custom Command') {
            await vscode.commands.executeCommand(
              'eclipseBootRunner.addCommand'
            );
          }
          return;
        }

        const picked = await vscode.window.showQuickPick(
          all.map((cfg) => {
            const rt = processManager.getState(cfg.id);
            const stateLabel =
              rt.status !== 'stopped' ? ` [${rt.status.toUpperCase()}]` : '';
            const detail =
              cfg.kind === 'spring'
                ? `${cfg.mainClass}${cfg.profiles.length ? ` • profiles: ${cfg.profiles.join(',')}` : ''}`
                : cfg.kind === 'launch'
                  ? `launch.json (${cfg.launchType})`
                  : cfg.command;
            return {
              label: `$(play) ${cfg.name}${cfg.id === activeId ? ' (active)' : ''}${stateLabel}`,
              description: cfg.kind.toUpperCase(),
              detail,
              cfg,
            };
          }),
          {
            placeHolder: 'Select a Spring Boot app, launch config, or task to RUN',
          }
        );

        if (picked) {
          setActiveConfigId(picked.cfg.id);
          await processManager.run(picked.cfg);
        }
      }
    ),

    vscode.commands.registerCommand(
      'eclipseBootRunner.debugTaskPicker',
      async () => {
        const debuggable = getAllConfigs().filter(
          (c) => c.kind === 'spring' || c.kind === 'launch'
        );
        if (debuggable.length === 0) {
          vscode.window.showInformationMessage(
            'No debuggable Spring Boot or launch.json configurations found.'
          );
          return;
        }

        const picked = await vscode.window.showQuickPick(
          debuggable.map((cfg) => {
            const rt = processManager.getState(cfg.id);
            const stateLabel =
              rt.status !== 'stopped' ? ` [${rt.status.toUpperCase()}]` : '';
            const detail =
              cfg.kind === 'spring'
                ? `${cfg.mainClass}${cfg.profiles.length ? ` • profiles: ${cfg.profiles.join(',')}` : ''}`
                : `launch.json (${cfg.launchType})`;
            return {
              label: `$(debug-alt) ${cfg.name}${cfg.id === activeId ? ' (active)' : ''}${stateLabel}`,
              description: cfg.kind.toUpperCase(),
              detail,
              cfg,
            };
          }),
          {
            placeHolder: 'Select a Spring Boot app or launch config to DEBUG',
          }
        );

        if (picked) {
          setActiveConfigId(picked.cfg.id);
          await processManager.debug(picked.cfg);
        }
      }
    ),

    vscode.commands.registerCommand(
      'eclipseBootRunner.openActionsMenu',
      async () => {
        const active = getActiveConfig();
        const activeRt = active ? processManager.getState(active.id) : undefined;
        const activeRunning = activeRt ? activeRt.status !== 'stopped' : false;
        const activeSupportsDebug = Boolean(
          active && (active.kind === 'spring' || active.kind === 'launch')
        );
        const anyRunning = processManager.anyRunning();

        interface MenuAction extends vscode.QuickPickItem {
          run?: () => Thenable<unknown> | Promise<void> | void;
        }

        const items: MenuAction[] = [];

        if (active) {
          items.push({
            label: active.name,
            kind: vscode.QuickPickItemKind.Separator,
          });
          if (!activeRunning) {
            items.push({
              label: `$(play) Run "${active.name}"`,
              description: 'Ctrl+Alt+R',
              run: () => vscode.commands.executeCommand('eclipseBootRunner.runActive'),
            });
            if (activeSupportsDebug) {
              items.push({
                label: `$(debug-alt) Debug "${active.name}"`,
                description: 'Ctrl+Alt+D',
                run: () =>
                  vscode.commands.executeCommand('eclipseBootRunner.debugActive'),
              });
            }
          } else {
            items.push({
              label: `$(debug-restart) Restart "${active.name}"`,
              run: () =>
                vscode.commands.executeCommand('eclipseBootRunner.restartActive'),
            });
            items.push({
              label: `$(debug-stop) Stop "${active.name}"`,
              description: 'Ctrl+Alt+S',
              run: () =>
                vscode.commands.executeCommand('eclipseBootRunner.stopActive'),
            });
          }
          items.push({
            label: `$(edit) Edit Configuration "${active.name}"`,
            run: () => vscode.commands.executeCommand('eclipseBootRunner.editActive'),
          });
          if (active.kind === 'spring') {
            items.push({
              label: '$(layers) Switch Spring Profile...',
              description:
                active.profiles.length > 0
                  ? active.profiles.join(', ')
                  : 'default',
              run: () =>
                vscode.commands.executeCommand('eclipseBootRunner.switchProfile'),
            });
          }
        }

        items.push({
          label: 'Tasks & Configurations',
          kind: vscode.QuickPickItemKind.Separator,
        });
        items.push({
          label: '$(play) Run Different Task / Configuration...',
          run: () =>
            vscode.commands.executeCommand('eclipseBootRunner.runTaskPicker'),
        });
        items.push({
          label: '$(debug-alt) Debug Different Task / Configuration...',
          run: () =>
            vscode.commands.executeCommand('eclipseBootRunner.debugTaskPicker'),
        });
        items.push({
          label: '$(list-selection) Switch Active Configuration...',
          run: () =>
            vscode.commands.executeCommand('eclipseBootRunner.selectActive'),
        });

        items.push({
          label: 'Create New',
          kind: vscode.QuickPickItemKind.Separator,
        });
        items.push({
          label: '$(add) New Spring Boot Configuration...',
          run: () =>
            vscode.commands.executeCommand('eclipseBootRunner.addSpringConfig'),
        });
        items.push({
          label: '$(terminal-bash) New Custom Command / Task...',
          run: () => vscode.commands.executeCommand('eclipseBootRunner.addCommand'),
        });

        if (anyRunning) {
          items.push({
            label: 'Processes',
            kind: vscode.QuickPickItemKind.Separator,
          });
          items.push({
            label: '$(stop-circle) Stop All Running Processes',
            run: () => vscode.commands.executeCommand('eclipseBootRunner.stopAll'),
          });
        }

        const picked = await vscode.window.showQuickPick(items, {
          placeHolder: active
            ? `Boot Runner — Active: ${active.name}`
            : 'Boot Runner Actions',
        });

        if (picked?.run) {
          await picked.run();
        }
      }
    ),

    vscode.commands.registerCommand(
      'eclipseBootRunner.switchProfile',
      async (arg) => {
        const target = resolveTargetConfig(arg);
        if (!target || target.kind !== 'spring') {
          vscode.window.showInformationMessage(
            'Select a Spring Boot configuration to switch profiles.'
          );
          return;
        }

        const available = getAllAvailableProfiles();
        let nextProfiles: string[] | undefined;

        if (available.length > 0) {
          const picked = await vscode.window.showQuickPick(
            [
              ...available.map((p) => ({
                label: p,
                picked: target.profiles.includes(p),
              })),
              {
                label: '$(edit) Enter custom profiles...',
                description: 'Type comma-separated profile names',
                picked: false,
              },
            ],
            {
              canPickMany: true,
              placeHolder: `Select Spring profiles for ${target.name}`,
            }
          );
          if (!picked) return;
          const wantsCustom = picked.some(
            (i) => i.label === '$(edit) Enter custom profiles...'
          );
          if (!wantsCustom) {
            nextProfiles = picked.map((i) => i.label);
          }
        }

        if (nextProfiles === undefined) {
          const customInput = await vscode.window.showInputBox({
            prompt:
              'Enter comma-separated Spring profiles (leave empty for default)',
            value: target.profiles.join(', '),
            placeHolder:
              available.length > 0
                ? `Available: ${available.join(', ')}`
                : 'e.g. dev,local',
          });
          if (customInput === undefined) return;
          nextProfiles = customInput
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean);
        }

        const updated: SpringRunnerConfig = {
          ...target,
          profiles: nextProfiles,
        };
        await saveEditableConfig(updated);
      }
    ),

    vscode.commands.registerCommand(
      'eclipseBootRunner.addSpringConfig',
      () => {
        const root =
          vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? process.cwd();
        const newConfig: SpringRunnerConfig = {
          id: `spring:custom:${crypto.randomUUID()}`,
          kind: 'spring',
          name: 'Spring Boot App',
          mainClass: 'com.example.Application',
          moduleDir: root,
          buildTool: 'auto',
          profiles: [],
          vmArgs: [],
          programArgs: [],
          env: {},
          autoOpenBrowser: false,
          clearBeforeRun: true,
          source: 'user',
        };
        openEditorFor(newConfig);
      }
    ),

    vscode.commands.registerCommand('eclipseBootRunner.addCommand', () => {
      const root =
        vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? process.cwd();
      const newCmd: CommandRunnerConfig = {
        id: `cmd:${crypto.randomUUID()}`,
        kind: 'command',
        name: 'Custom Command',
        command: '',
        cwd: root,
        env: {},
        clearBeforeRun: true,
        source: 'user',
      };
      openEditorFor(newCmd);
    }),

    vscode.commands.registerCommand('eclipseBootRunner.editItem', (arg) => {
      const target = resolveTargetConfig(arg);
      if (!target) return;
      openEditorFor(target);
    }),

    vscode.commands.registerCommand(
      'eclipseBootRunner.duplicateItem',
      async (arg) => {
        const target = resolveTargetConfig(arg);
        if (!target || target.kind === 'launch') return;

        const copy: EditableConfig = {
          ...target,
          id: `${target.kind}:custom:${crypto.randomUUID()}`,
          name: `${target.name} (Copy)`,
          source: 'user',
        };
        await saveEditableConfig(copy);
        openEditorFor(copy);
      }
    ),

    vscode.commands.registerCommand(
      'eclipseBootRunner.deleteItem',
      async (arg) => {
        const target = resolveTargetConfig(arg);
        if (!target || target.kind === 'launch' || target.kind === 'task') {
          return;
        }
        const confirm = await vscode.window.showWarningMessage(
          `Delete runner configuration "${target.name}"?`,
          { modal: true },
          'Delete'
        );
        if (confirm === 'Delete') {
          await deleteEditableConfig(target);
        }
      }
    ),

    vscode.commands.registerCommand(
      'eclipseBootRunner.syncToLaunchJson',
      async (arg) => {
        const target = resolveTargetConfig(arg);
        if (!target || target.kind !== 'spring') return;
        const root = findWorkspaceRootForConfig(target);
        const launchPath = syncSpringConfigToLaunchJson(root, target);
        reloadAll();
        const openBtn = 'Open launch.json';
        const res = await vscode.window.showInformationMessage(
          `Synced "${target.name}" to .vscode/launch.json`,
          openBtn
        );
        if (res === openBtn) {
          void vscode.window.showTextDocument(vscode.Uri.file(launchPath));
        }
      }
    ),

    vscode.commands.registerCommand('eclipseBootRunner.refresh', () => {
      reloadAll();
    }),

    vscode.commands.registerCommand('eclipseBootRunner.editActive', () => {
      const target = getActiveConfig();
      if (!target) return;
      openEditorFor(target);
    }),

    vscode.commands.registerCommand(
      'eclipseBootRunner.dockDebugToolbar',
      async () => {
        const choice = await vscode.window.showQuickPick(
          [
            {
              label: '$(layout-panel) Top Title Bar (Command Center — IntelliJ style)',
              description: 'Recommended',
              detail:
                'Enables window.commandCenter and places VS Code debug controls in the top window title bar.',
              mode: 'commandCenter' as const,
            },
            {
              label: '$(layout-sidebar-left) Docked Inside Run & Debug View',
              detail:
                'Docks VS Code debug controls inside the Run & Debug sidebar header (no floating bar).',
              mode: 'docked' as const,
            },
          ],
          {
            placeHolder: 'Choose where VS Code docks its built-in debug controls',
          }
        );

        if (!choice) return;

        if (choice.mode === 'commandCenter') {
          await vscode.workspace
            .getConfiguration('window')
            .update(
              'commandCenter',
              true,
              vscode.ConfigurationTarget.Global
            );
          await vscode.workspace
            .getConfiguration('debug')
            .update(
              'toolBarLocation',
              'commandCenter',
              vscode.ConfigurationTarget.Global
            );
          vscode.window.showInformationMessage(
            'Top Title Bar Command Center debug controls enabled.'
          );
        } else {
          await vscode.workspace
            .getConfiguration('debug')
            .update(
              'toolBarLocation',
              'docked',
              vscode.ConfigurationTarget.Global
            );
          vscode.window.showInformationMessage(
            'VS Code debug toolbar is now docked inside the Debug view.'
          );
        }
      }
    )
  );

  // Debounced workspace watchers for auto-discovery
  let refreshTimer: NodeJS.Timeout | undefined;
  const scheduleReload = () => {
    if (refreshTimer) clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => reloadAll(), 450);
  };

  const watcherPatterns = [
    '**/pom.xml',
    '**/build.gradle',
    '**/build.gradle.kts',
    '**/application*.properties',
    '**/application*.yml',
    '**/application*.yaml',
    '**/bootstrap*.properties',
    '**/bootstrap*.yml',
    '**/bootstrap*.yaml',
    '**/.vscode/launch.json',
    '**/.vscode/eclipse-runner.json',
    '**/package.json',
    '**/*.java',
    '**/*.kt',
  ];

  for (const pattern of watcherPatterns) {
    const watcher = vscode.workspace.createFileSystemWatcher(pattern);
    watcher.onDidCreate(scheduleReload);
    watcher.onDidChange(scheduleReload);
    watcher.onDidDelete(scheduleReload);
    context.subscriptions.push(watcher);
  }

  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('eclipseBootRunner')) {
        reloadAll();
      }
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      reloadAll();
    })
  );

  reloadAll();
}

export function deactivate(): void {
  // ProcessManager is disposed via context.subscriptions
}
