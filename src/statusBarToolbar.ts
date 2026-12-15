import * as vscode from 'vscode';
import { AnyRunnerConfig, RuntimeEntry } from './types';

export class StatusBarRunToolbar implements vscode.Disposable {
  private readonly selectorItem: vscode.StatusBarItem;
  private readonly profileItem: vscode.StatusBarItem;
  private readonly runItem: vscode.StatusBarItem;
  private readonly debugItem: vscode.StatusBarItem;
  private readonly restartItem: vscode.StatusBarItem;
  private readonly stopItem: vscode.StatusBarItem;
  private readonly editItem: vscode.StatusBarItem;

  constructor() {
    this.selectorItem = vscode.window.createStatusBarItem(
      'eclipseBootRunner.selector',
      vscode.StatusBarAlignment.Left,
      100
    );
    this.selectorItem.name = 'Boot Runner: Active Configuration';
    this.selectorItem.command = 'eclipseBootRunner.selectActive';

    this.profileItem = vscode.window.createStatusBarItem(
      'eclipseBootRunner.profile',
      vscode.StatusBarAlignment.Left,
      99
    );
    this.profileItem.name = 'Boot Runner: Spring Profile';
    this.profileItem.command = 'eclipseBootRunner.switchProfile';

    this.runItem = vscode.window.createStatusBarItem(
      'eclipseBootRunner.run',
      vscode.StatusBarAlignment.Left,
      98
    );
    this.runItem.name = 'Boot Runner: Run';
    this.runItem.command = 'eclipseBootRunner.runActive';
    this.runItem.text = '$(play)';

    this.debugItem = vscode.window.createStatusBarItem(
      'eclipseBootRunner.debug',
      vscode.StatusBarAlignment.Left,
      97
    );
    this.debugItem.name = 'Boot Runner: Debug';
    this.debugItem.command = 'eclipseBootRunner.debugActive';
    this.debugItem.text = '$(debug-alt)';

    this.restartItem = vscode.window.createStatusBarItem(
      'eclipseBootRunner.restart',
      vscode.StatusBarAlignment.Left,
      96
    );
    this.restartItem.name = 'Boot Runner: Restart';
    this.restartItem.command = 'eclipseBootRunner.restartActive';
    this.restartItem.text = '$(debug-restart)';

    this.stopItem = vscode.window.createStatusBarItem(
      'eclipseBootRunner.stop',
      vscode.StatusBarAlignment.Left,
      95
    );
    this.stopItem.name = 'Boot Runner: Stop';
    this.stopItem.command = 'eclipseBootRunner.stopActive';
    this.stopItem.text = '$(debug-stop)';
    this.stopItem.backgroundColor = new vscode.ThemeColor(
      'statusBarItem.errorBackground'
    );

    this.editItem = vscode.window.createStatusBarItem(
      'eclipseBootRunner.edit',
      vscode.StatusBarAlignment.Left,
      94
    );
    this.editItem.name = 'Boot Runner: Configure';
    this.editItem.command = 'eclipseBootRunner.editActive';
    this.editItem.text = '$(gear)';
    this.editItem.tooltip = 'Edit Active Run/Debug Configuration';
  }

  public update(params: {
    visible: boolean;
    active?: AnyRunnerConfig;
    activeRuntime?: RuntimeEntry;
    anyRunning: boolean;
  }): void {
    if (!params.visible) {
      this.hideAll();
      return;
    }

    const { active, activeRuntime, anyRunning } = params;
    if (!active) {
      this.selectorItem.text = '$(rocket) Add Run Config $(chevron-down)';
      this.selectorItem.tooltip = 'Create or select a Boot / Command Runner configuration';
      this.selectorItem.show();
      this.profileItem.hide();
      this.runItem.hide();
      this.debugItem.hide();
      this.restartItem.hide();
      this.stopItem.hide();
      this.editItem.hide();
      return;
    }

    const status = activeRuntime?.status ?? 'stopped';
    const isActiveRunning = status !== 'stopped';
    const supportsDebug = active.kind === 'spring' || active.kind === 'launch';

    const statusIcon =
      status === 'debugging'
        ? '$(bug)'
        : status === 'running'
          ? '$(pass-filled)'
          : status === 'starting'
            ? '$(loading~spin)'
            : '$(rocket)';

    const port =
      active.kind === 'spring'
        ? (activeRuntime?.detectedPort ?? active.port)
        : undefined;
    const portSuffix = port ? ` :${port}` : '';

    this.selectorItem.text = `${statusIcon} ${active.name}${portSuffix} $(chevron-down)`;
    this.selectorItem.tooltip = `Active Configuration: ${active.name} (Click to switch)`;
    this.selectorItem.show();

    if (active.kind === 'spring') {
      const profileText =
        active.profiles.length > 0 ? active.profiles.join(',') : 'default';
      this.profileItem.text = `$(layers) ${profileText}`;
      this.profileItem.tooltip = `Spring Profile: ${profileText} (Click to switch)`;
      this.profileItem.show();
    } else {
      this.profileItem.hide();
    }

    if (!isActiveRunning) {
      this.runItem.tooltip = `Run ${active.name} (Ctrl+Alt+R)`;
      this.runItem.show();
      if (supportsDebug) {
        this.debugItem.tooltip = `Debug ${active.name} (Ctrl+Alt+D)`;
        this.debugItem.show();
      } else {
        this.debugItem.hide();
      }
    } else {
      this.runItem.hide();
      this.debugItem.hide();
    }

    if (anyRunning) {
      this.restartItem.tooltip = `Restart ${active.name}`;
      this.stopItem.tooltip = `Stop ${active.name} (Ctrl+Alt+S)`;
      this.restartItem.show();
      this.stopItem.show();
    } else {
      this.restartItem.hide();
      this.stopItem.hide();
    }

    if (active.kind === 'spring' || active.kind === 'command') {
      this.editItem.tooltip = `Configure ${active.name}`;
      this.editItem.show();
    } else {
      this.editItem.hide();
    }
  }

  private hideAll(): void {
    this.selectorItem.hide();
    this.profileItem.hide();
    this.runItem.hide();
    this.debugItem.hide();
    this.restartItem.hide();
    this.stopItem.hide();
    this.editItem.hide();
  }

  public dispose(): void {
    this.selectorItem.dispose();
    this.profileItem.dispose();
    this.runItem.dispose();
    this.debugItem.dispose();
    this.restartItem.dispose();
    this.stopItem.dispose();
    this.editItem.dispose();
  }
}
