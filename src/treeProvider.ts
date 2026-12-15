import * as path from 'path';
import * as vscode from 'vscode';
import { ProcessManager } from './processManager';
import {
  AnyRunnerConfig,
  CommandRunnerConfig,
  LaunchRunnerConfig,
  RuntimeEntry,
  SpringRunnerConfig,
} from './types';

export type GroupKey = 'spring' | 'launch' | 'commands';

export class GroupTreeItem extends vscode.TreeItem {
  constructor(
    public readonly groupKey: GroupKey,
    label: string,
    count: number
  ) {
    super(label, vscode.TreeItemCollapsibleState.Expanded);
    this.description = `${count}`;
    this.contextValue = `group.${groupKey}`;
    this.iconPath =
      groupKey === 'spring'
        ? new vscode.ThemeIcon('rocket')
        : groupKey === 'launch'
          ? new vscode.ThemeIcon('debug-alt')
          : new vscode.ThemeIcon('terminal');
  }
}

export class RunnerTreeItem extends vscode.TreeItem {
  constructor(
    public readonly config: AnyRunnerConfig,
    public readonly runtime: RuntimeEntry,
    public readonly isActive: boolean
  ) {
    super(config.name, vscode.TreeItemCollapsibleState.None);

    const status = runtime.status;
    const isRunning = status !== 'stopped';
    const stateSuffix =
      status === 'debugging'
        ? 'debugging'
        : isRunning
          ? 'running'
          : 'stopped';

    this.contextValue = `${config.kind}.${stateSuffix}`;
    this.id = config.id;

    // Icon reflecting live status
    if (status === 'starting') {
      this.iconPath = new vscode.ThemeIcon(
        'loading~spin',
        new vscode.ThemeColor('charts.yellow')
      );
    } else if (status === 'debugging') {
      this.iconPath = new vscode.ThemeIcon(
        'bug',
        new vscode.ThemeColor('charts.green')
      );
    } else if (status === 'running') {
      this.iconPath = new vscode.ThemeIcon(
        'pass-filled',
        new vscode.ThemeColor('charts.green')
      );
    } else if (config.kind === 'spring') {
      this.iconPath = new vscode.ThemeIcon(
        isActive ? 'rocket' : 'circle-outline',
        isActive ? new vscode.ThemeColor('charts.blue') : undefined
      );
    } else if (config.kind === 'launch') {
      this.iconPath = new vscode.ThemeIcon('debug-alt');
    } else {
      this.iconPath = new vscode.ThemeIcon(
        config.kind === 'command' ? 'terminal-cmd' : 'wrench'
      );
    }

    this.description = this.buildDescription(config, runtime, isActive);
    this.tooltip = this.buildTooltip(config, runtime, isActive);
  }

  private buildDescription(
    config: AnyRunnerConfig,
    runtime: RuntimeEntry,
    isActive: boolean
  ): string {
    const parts: string[] = [];
    if (isActive) {
      parts.push('ACTIVE');
    }

    if (config.kind === 'spring') {
      if (config.profiles.length > 0) {
        parts.push(`[${config.profiles.join(',')}]`);
      }
      const port = runtime.detectedPort ?? config.port;
      if (port) {
        parts.push(`:${port}`);
      }
      if (runtime.status !== 'stopped') {
        parts.push(runtime.status);
      } else {
        parts.push(config.buildTool);
      }
    } else if (config.kind === 'launch') {
      parts.push(config.launchType);
      if (runtime.status !== 'stopped') {
        parts.push(runtime.status);
      }
    } else {
      if (runtime.status !== 'stopped') {
        parts.push(runtime.status);
      } else {
        parts.push(config.command);
      }
    }

    return parts.join(' • ');
  }

  private buildTooltip(
    config: AnyRunnerConfig,
    runtime: RuntimeEntry,
    isActive: boolean
  ): vscode.MarkdownString {
    const md = new vscode.MarkdownString();
    md.appendMarkdown(`**${config.name}**${isActive ? ' *(Active)*' : ''}\n\n`);
    md.appendMarkdown(`- Status: \`${runtime.status}\`\n`);

    if (config.kind === 'spring') {
      md.appendMarkdown(`- Main Class: \`${config.mainClass}\`\n`);
      md.appendMarkdown(`- Module: \`${path.basename(config.moduleDir)}\`\n`);
      md.appendMarkdown(`- Build Tool: \`${config.buildTool}\`\n`);
      if (config.profiles.length > 0) {
        md.appendMarkdown(`- Profiles: \`${config.profiles.join(', ')}\`\n`);
      }
      const port = runtime.detectedPort ?? config.port;
      if (port) {
        md.appendMarkdown(`- Port: \`${port}\`\n`);
      }
      if (runtime.pid) {
        md.appendMarkdown(`- PID: \`${runtime.pid}\`\n`);
      }
    } else if (config.kind === 'launch') {
      md.appendMarkdown(`- Type: \`${config.launchType}\` (\`${config.request}\`)\n`);
    } else {
      md.appendMarkdown(`- Command: \`${config.command}\`\n`);
      md.appendMarkdown(`- Directory: \`${config.cwd}\`\n`);
    }

    return md;
  }
}

export class HelperActionItem extends vscode.TreeItem {
  constructor(label: string, commandId: string, iconId: string) {
    super(label, vscode.TreeItemCollapsibleState.None);
    this.iconPath = new vscode.ThemeIcon(iconId);
    this.command = {
      command: commandId,
      title: label,
    };
  }
}

export type ExplorerNode = GroupTreeItem | RunnerTreeItem | HelperActionItem;

export class BootRunnerTreeProvider
  implements vscode.TreeDataProvider<ExplorerNode>
{
  private readonly onDidChangeTreeDataEmitter =
    new vscode.EventEmitter<ExplorerNode | undefined | void>();
  public readonly onDidChangeTreeData = this.onDidChangeTreeDataEmitter.event;

  private springApps: SpringRunnerConfig[] = [];
  private launchConfigs: LaunchRunnerConfig[] = [];
  private commands: CommandRunnerConfig[] = [];
  private activeId: string | undefined;

  constructor(private readonly processManager: ProcessManager) {}

  public updateData(params: {
    springApps: SpringRunnerConfig[];
    launchConfigs: LaunchRunnerConfig[];
    commands: CommandRunnerConfig[];
    activeId?: string;
  }): void {
    this.springApps = params.springApps;
    this.launchConfigs = params.launchConfigs;
    this.commands = params.commands;
    this.activeId = params.activeId;
    this.refresh();
  }

  public refresh(): void {
    this.onDidChangeTreeDataEmitter.fire();
  }

  public getTreeItem(element: ExplorerNode): vscode.TreeItem {
    return element;
  }

  public getChildren(element?: ExplorerNode): ExplorerNode[] {
    if (!element) {
      const groups: GroupTreeItem[] = [
        new GroupTreeItem('spring', 'Spring Boot Apps', this.springApps.length),
      ];
      if (this.launchConfigs.length > 0) {
        groups.push(
          new GroupTreeItem(
            'launch',
            'Launch Configurations',
            this.launchConfigs.length
          )
        );
      }
      groups.push(
        new GroupTreeItem('commands', 'Command Runner', this.commands.length)
      );
      return groups;
    }

    if (element instanceof GroupTreeItem) {
      if (element.groupKey === 'spring') {
        if (this.springApps.length === 0) {
          return [
            new HelperActionItem(
              'Add Spring Boot Configuration...',
              'eclipseBootRunner.addSpringConfig',
              'add'
            ),
          ];
        }
        return this.springApps.map(
          (app) =>
            new RunnerTreeItem(
              app,
              this.processManager.getState(app.id),
              app.id === this.activeId
            )
        );
      }

      if (element.groupKey === 'launch') {
        return this.launchConfigs.map(
          (cfg) =>
            new RunnerTreeItem(
              cfg,
              this.processManager.getState(cfg.id),
              cfg.id === this.activeId
            )
        );
      }

      if (element.groupKey === 'commands') {
        if (this.commands.length === 0) {
          return [
            new HelperActionItem(
              'Add Custom Command...',
              'eclipseBootRunner.addCommand',
              'add'
            ),
          ];
        }
        return this.commands.map(
          (cmd) =>
            new RunnerTreeItem(
              cmd,
              this.processManager.getState(cmd.id),
              cmd.id === this.activeId
            )
        );
      }
    }

    return [];
  }
}
