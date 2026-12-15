import * as path from 'path';
import * as vscode from 'vscode';
import { parseSpringMainClass } from './discovery';
import { ProcessManager } from './processManager';
import { SpringRunnerConfig } from './types';

export class SpringCodeLensProvider implements vscode.CodeLensProvider {
  private readonly onDidChangeCodeLensesEmitter =
    new vscode.EventEmitter<void>();
  public readonly onDidChangeCodeLenses =
    this.onDidChangeCodeLensesEmitter.event;

  private springApps: SpringRunnerConfig[] = [];

  constructor(private readonly processManager: ProcessManager) {}

  public setSpringApps(apps: SpringRunnerConfig[]): void {
    this.springApps = apps;
    this.refresh();
  }

  public refresh(): void {
    this.onDidChangeCodeLensesEmitter.fire();
  }

  public provideCodeLenses(document: vscode.TextDocument): vscode.CodeLens[] {
    const enabled = vscode.workspace
      .getConfiguration('eclipseBootRunner')
      .get<boolean>('showCodeLens', true);
    if (!enabled) return [];

    const text = document.getText();
    const parsed = parseSpringMainClass(text, document.fileName);
    if (!parsed) return [];

    const docPath = path.resolve(document.uri.fsPath);
    const matched = this.springApps.find(
      (app) =>
        (app.filePath && path.resolve(app.filePath) === docPath) ||
        app.mainClass === parsed.mainClass
    );

    if (!matched) return [];

    // Locate @SpringBootApplication line (fallback to line 0)
    const matchIdx = text.search(/@SpringBootApplication\b/);
    const pos =
      matchIdx >= 0 ? document.positionAt(matchIdx) : new vscode.Position(0, 0);
    const range = new vscode.Range(pos.line, 0, pos.line, 0);

    const runtime = this.processManager.getState(matched.id);
    const isRunning = runtime.status !== 'stopped';
    const lenses: vscode.CodeLens[] = [];

    if (!isRunning) {
      lenses.push(
        new vscode.CodeLens(range, {
          title: `$(play) Run ${matched.name}`,
          command: 'eclipseBootRunner.runItem',
          arguments: [matched.id],
          tooltip: `Run ${matched.mainClass}`,
        }),
        new vscode.CodeLens(range, {
          title: '$(debug-alt) Debug',
          command: 'eclipseBootRunner.debugItem',
          arguments: [matched.id],
          tooltip: `Debug ${matched.mainClass}`,
        })
      );
    } else {
      const port = runtime.detectedPort ?? matched.port;
      if (port) {
        lenses.push(
          new vscode.CodeLens(range, {
            title: `$(globe) :${port}`,
            command: 'eclipseBootRunner.openBrowser',
            arguments: [matched.id],
            tooltip: `Open http://localhost:${port}`,
          })
        );
      }
      lenses.push(
        new vscode.CodeLens(range, {
          title: '$(debug-restart) Restart',
          command: 'eclipseBootRunner.restartItem',
          arguments: [matched.id],
        }),
        new vscode.CodeLens(range, {
          title: '$(debug-stop) Stop',
          command: 'eclipseBootRunner.stopItem',
          arguments: [matched.id],
        })
      );
    }

    const profileLabel =
      matched.profiles.length > 0
        ? `$(layers) [${matched.profiles.join(',')}]`
        : '$(layers) Profile';
    lenses.push(
      new vscode.CodeLens(range, {
        title: profileLabel,
        command: 'eclipseBootRunner.switchProfile',
        arguments: [matched.id],
        tooltip: 'Switch Spring Boot active profile(s)',
      }),
      new vscode.CodeLens(range, {
        title: '$(gear) Configure',
        command: 'eclipseBootRunner.editItem',
        arguments: [matched.id],
        tooltip: 'Open Run/Debug Configuration',
      })
    );

    return lenses;
  }
}
