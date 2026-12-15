import { ChildProcess, execFile, spawn } from 'child_process';
import * as vscode from 'vscode';
import {
  buildJavaDebugConfiguration,
  buildJdwpAttachDebugConfiguration,
  buildSpringRunExecution,
  detectListeningPortFromLine,
  isJdwpListeningLine,
  isSpringStartedLine,
} from './commandBuilder';
import {
  AnyRunnerConfig,
  LaunchRunnerConfig,
  RunStatus,
  RuntimeEntry,
  SpringRunnerConfig,
} from './types';

interface ManagedTerminal {
  terminal: vscode.Terminal;
  writeEmitter: vscode.EventEmitter<string>;
  clear: () => void;
  writeLine: (text: string) => void;
  writeRaw: (text: string) => void;
  isDisposed: boolean;
}

interface ActiveExecution {
  config: AnyRunnerConfig;
  mode: 'run' | 'debug';
  child?: ChildProcess;
  debugSession?: vscode.DebugSession;
  lastMode: 'run' | 'debug';
}

function quoteShellArg(arg: string, platform: NodeJS.Platform): string {
  if (!arg) return '""';
  if (!/[\s"&|<>^()%!]/.test(arg)) {
    return arg;
  }
  if (platform === 'win32') {
    return `"${arg.replace(/"/g, '\\"')}"`;
  }
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

function killProcessTree(child: ChildProcess): Promise<void> {
  return new Promise((resolve) => {
    const pid = child.pid;
    if (!pid || child.killed || child.exitCode !== null) {
      resolve();
      return;
    }

    const done = () => resolve();
    child.once('exit', done);

    if (process.platform === 'win32') {
      execFile('taskkill', ['/PID', String(pid), '/T', '/F'], () => {
        setTimeout(done, 300);
      });
    } else {
      try {
        process.kill(-pid, 'SIGTERM');
      } catch {
        try {
          child.kill('SIGTERM');
        } catch {
          // ignore
        }
      }
      setTimeout(() => {
        if (child.exitCode === null) {
          try {
            process.kill(-pid, 'SIGKILL');
          } catch {
            try {
              child.kill('SIGKILL');
            } catch {
              // ignore
            }
          }
        }
        resolve();
      }, 1500);
    }
  });
}

export class ProcessManager implements vscode.Disposable {
  private readonly states = new Map<string, RuntimeEntry>();
  private readonly executions = new Map<string, ActiveExecution>();
  private readonly terminals = new Map<string, ManagedTerminal>();
  private readonly disposables: vscode.Disposable[] = [];

  private readonly onDidChangeStateEmitter = new vscode.EventEmitter<void>();
  public readonly onDidChangeState = this.onDidChangeStateEmitter.event;

  constructor() {
    this.disposables.push(
      vscode.debug.onDidStartDebugSession((session) => {
        const runnerId = session.configuration?.__eclipseRunnerId as
          | string
          | undefined;
        if (!runnerId) return;

        const exec = this.executions.get(runnerId);
        if (exec) {
          exec.debugSession = session;
        }
        const prev = this.states.get(runnerId);
        this.states.set(runnerId, {
          ...prev,
          id: runnerId,
          status: 'debugging',
          debugSessionId: session.id,
          startedAt: prev?.startedAt ?? Date.now(),
        });
        this.onDidChangeStateEmitter.fire();
      }),

      vscode.debug.onDidTerminateDebugSession((session) => {
        const runnerId = session.configuration?.__eclipseRunnerId as
          | string
          | undefined;
        if (!runnerId) return;

        const exec = this.executions.get(runnerId);
        if (exec && exec.debugSession?.id === session.id) {
          exec.debugSession = undefined;
          // If there is no child process running alongside, mark stopped
          if (!exec.child || exec.child.exitCode !== null) {
            this.executions.delete(runnerId);
            this.states.set(runnerId, {
              id: runnerId,
              status: 'stopped',
              lastExitCode: 0,
            });
            this.onDidChangeStateEmitter.fire();
          }
        }
      }),

      vscode.window.onDidCloseTerminal((closed) => {
        for (const [id, term] of this.terminals.entries()) {
          if (term.terminal === closed) {
            term.isDisposed = true;
            this.terminals.delete(id);
            break;
          }
        }
      })
    );
  }

  public getState(id: string): RuntimeEntry {
    return (
      this.states.get(id) ?? {
        id,
        status: 'stopped',
      }
    );
  }

  public getAllStates(): RuntimeEntry[] {
    return Array.from(this.states.values());
  }

  public isRunning(id: string): boolean {
    const status = this.getState(id).status;
    return status !== 'stopped';
  }

  public anyRunning(): boolean {
    for (const entry of this.states.values()) {
      if (entry.status !== 'stopped') {
        return true;
      }
    }
    return false;
  }

  public getFirstRunningId(): string | undefined {
    for (const entry of this.states.values()) {
      if (entry.status !== 'stopped') {
        return entry.id;
      }
    }
    return undefined;
  }

  public showTerminal(id: string): void {
    const term = this.terminals.get(id);
    if (term && !term.isDisposed) {
      term.terminal.show(false);
    }
  }

  public async run(config: AnyRunnerConfig): Promise<void> {
    if (config.kind === 'launch') {
      await this.startLaunchConfig(config, true);
      return;
    }

    if (this.isRunning(config.id)) {
      await this.stop(config.id);
    }

    await this.spawnRunnerProcess(config, 'run');
  }

  public async debug(config: AnyRunnerConfig): Promise<void> {
    if (config.kind === 'launch') {
      await this.startLaunchConfig(config, false);
      return;
    }

    if (config.kind !== 'spring') {
      await this.run(config);
      return;
    }

    if (this.isRunning(config.id)) {
      await this.stop(config.id);
    }

    const settings = vscode.workspace.getConfiguration('eclipseBootRunner');
    const debugMode = settings.get<'auto' | 'java-debugger' | 'jdwp-attach'>(
      'defaultDebugMode',
      'auto'
    );
    const hasJavaDebugger = Boolean(
      vscode.extensions.getExtension('vscjava.vscode-java-debug')
    );

    if (
      debugMode === 'java-debugger' ||
      (debugMode === 'auto' && hasJavaDebugger)
    ) {
      if (!hasJavaDebugger) {
        vscode.window.showWarningMessage(
          'Java Debugger (vscjava.vscode-java-debug) is not installed. Falling back to JDWP process launch.'
        );
      } else {
        await this.startJavaDebugSession(config);
        return;
      }
    }

    const jdwpPort =
      config.jdwpPort ?? settings.get<number>('defaultJdwpPort', 5005);
    await this.spawnRunnerProcess(config, 'debug', jdwpPort);
  }

  public async stop(id: string): Promise<void> {
    const exec = this.executions.get(id);
    const term = this.terminals.get(id);

    if (exec?.debugSession) {
      await vscode.debug.stopDebugging(exec.debugSession);
    }

    if (exec?.child) {
      term?.writeLine('\r\n\x1b[33m[Boot Runner] Stopping process...\x1b[0m');
      await killProcessTree(exec.child);
    }

    this.executions.delete(id);
    this.states.set(id, {
      id,
      status: 'stopped',
      lastExitCode: 0,
    });
    this.onDidChangeStateEmitter.fire();
  }

  public async restart(config: AnyRunnerConfig): Promise<void> {
    const exec = this.executions.get(config.id);
    const mode = exec?.lastMode ?? 'run';
    await this.stop(config.id);
    if (mode === 'debug') {
      await this.debug(config);
    } else {
      await this.run(config);
    }
  }

  public async stopAll(): Promise<void> {
    const ids = Array.from(this.executions.keys());
    await Promise.all(ids.map((id) => this.stop(id)));
  }

  private getOrCreateTerminal(
    id: string,
    title: string,
    clearBeforeRun: boolean
  ): ManagedTerminal {
    const existing = this.terminals.get(id);
    if (existing && !existing.isDisposed) {
      if (clearBeforeRun) {
        existing.clear();
      }
      return existing;
    }

    const writeEmitter = new vscode.EventEmitter<string>();
    const pty: vscode.Pseudoterminal = {
      onDidWrite: writeEmitter.event,
      open: () => {
        // Ready to stream output
      },
      close: () => {
        // If user closes the terminal tab, stop running child process
        const active = this.executions.get(id);
        if (active?.child && active.child.exitCode === null) {
          void this.stop(id);
        }
      },
      handleInput: (data: string) => {
        // Support Ctrl+C inside the docked terminal tab
        if (data === '\x03') {
          void this.stop(id);
        }
      },
    };

    const terminal = vscode.window.createTerminal({
      name: `Boot: ${title}`,
      pty,
      iconPath: new vscode.ThemeIcon('rocket'),
    });

    const managed: ManagedTerminal = {
      terminal,
      writeEmitter,
      isDisposed: false,
      clear: () => writeEmitter.fire('\x1b[2J\x1b[3J\x1b[H'),
      writeLine: (text: string) =>
        writeEmitter.fire(`${text.replace(/\r?\n/g, '\r\n')}\r\n`),
      writeRaw: (text: string) =>
        writeEmitter.fire(text.replace(/\r?\n/g, '\r\n')),
    };

    this.terminals.set(id, managed);
    return managed;
  }

  private async startLaunchConfig(
    config: LaunchRunnerConfig,
    noDebug: boolean
  ): Promise<void> {
    const folder = vscode.workspace.workspaceFolders?.find(
      (f) => f.uri.fsPath === config.workspaceFolderPath
    );

    this.states.set(config.id, {
      id: config.id,
      status: noDebug ? 'running' : 'debugging',
      startedAt: Date.now(),
    });
    this.executions.set(config.id, {
      config,
      mode: noDebug ? 'run' : 'debug',
      lastMode: noDebug ? 'run' : 'debug',
    });
    this.onDidChangeStateEmitter.fire();

    const started = await vscode.debug.startDebugging(folder, config.launchName, {
      noDebug,
    });

    if (!started) {
      this.executions.delete(config.id);
      this.states.set(config.id, { id: config.id, status: 'stopped' });
      this.onDidChangeStateEmitter.fire();
      return;
    }

    const active = vscode.debug.activeDebugSession;
    if (active) {
      const exec = this.executions.get(config.id);
      if (exec) exec.debugSession = active;
      const disposeListener = vscode.debug.onDidTerminateDebugSession((s) => {
        if (s.id === active.id) {
          disposeListener.dispose();
          this.executions.delete(config.id);
          this.states.set(config.id, { id: config.id, status: 'stopped' });
          this.onDidChangeStateEmitter.fire();
        }
      });
    }
  }

  private async startJavaDebugSession(config: SpringRunnerConfig): Promise<void> {
    const folder = vscode.workspace.getWorkspaceFolder(
      vscode.Uri.file(config.moduleDir)
    );
    const debugConfig = {
      ...buildJavaDebugConfiguration(config),
      __eclipseRunnerId: config.id,
    };

    this.executions.set(config.id, {
      config,
      mode: 'debug',
      lastMode: 'debug',
    });
    this.states.set(config.id, {
      id: config.id,
      status: 'debugging',
      startedAt: Date.now(),
    });
    this.onDidChangeStateEmitter.fire();

    const ok = await vscode.debug.startDebugging(
      folder,
      debugConfig as vscode.DebugConfiguration
    );

    if (!ok) {
      this.executions.delete(config.id);
      this.states.set(config.id, {
        id: config.id,
        status: 'stopped',
      });
      this.onDidChangeStateEmitter.fire();
    }
  }

  private async spawnRunnerProcess(
    config: Exclude<AnyRunnerConfig, LaunchRunnerConfig>,
    mode: 'run' | 'debug',
    jdwpPort?: number
  ): Promise<void> {
    const clearBeforeRun = config.clearBeforeRun ?? true;
    const term = this.getOrCreateTerminal(config.id, config.name, clearBeforeRun);
    term.terminal.show(true);

    let executable: string;
    let args: string[];
    let cwd: string;
    let env: Record<string, string>;
    let displayCommand: string;
    let useShell = false;

    if (config.kind === 'spring') {
      const built = buildSpringRunExecution(config, {
        jdwpPort: mode === 'debug' ? jdwpPort : undefined,
      });
      executable = built.executable;
      args = built.args;
      cwd = built.cwd;
      env = built.env;
      displayCommand = built.displayCommand;
      if (process.platform === 'win32') {
        useShell = true;
      }
    } else {
      executable = config.command;
      args = [];
      cwd = config.cwd;
      env = { ...config.env };
      displayCommand = config.command;
      useShell = true;
    }

    term.writeLine(
      `\x1b[36m[Boot Runner]\x1b[0m ${mode === 'debug' ? 'Debugging' : 'Running'} \x1b[1m${config.name}\x1b[0m`
    );
    term.writeLine(`\x1b[90m$ (${cwd}) ${displayCommand}\x1b[0m\r\n`);

    const mergedEnv = { ...process.env, ...env };

    let child: ChildProcess;
    if (useShell && config.kind === 'spring') {
      const cmdLine = [
        quoteShellArg(executable, process.platform),
        ...args.map((a) => quoteShellArg(a, process.platform)),
      ].join(' ');
      child = spawn(cmdLine, {
        cwd,
        env: mergedEnv,
        shell: true,
        detached: process.platform !== 'win32',
      });
    } else {
      child = spawn(executable, args, {
        cwd,
        env: mergedEnv,
        shell: useShell,
        detached: process.platform !== 'win32',
      });
    }

    this.executions.set(config.id, {
      config,
      mode,
      child,
      lastMode: mode,
    });
    this.states.set(config.id, {
      id: config.id,
      status: config.kind === 'spring' ? 'starting' : 'running',
      pid: child.pid,
      detectedPort: config.kind === 'spring' ? config.port : undefined,
      startedAt: Date.now(),
    });
    this.onDidChangeStateEmitter.fire();

    let attachedJdwp = false;
    let openedBrowser = false;
    let lineBuffer = '';

    const handleChunk = (chunk: Buffer) => {
      const text = chunk.toString('utf8');
      term.writeRaw(text);

      lineBuffer += text;
      const lines = lineBuffer.split(/\r?\n/);
      lineBuffer = lines.pop() ?? '';

      for (const line of lines) {
        if (config.kind !== 'spring') continue;

        const port = detectListeningPortFromLine(line);
        if (port !== undefined) {
          const prev = this.states.get(config.id);
          this.states.set(config.id, {
            ...prev,
            id: config.id,
            status: mode === 'debug' ? 'debugging' : 'running',
            detectedPort: port,
          });
          this.onDidChangeStateEmitter.fire();

          if (config.autoOpenBrowser && !openedBrowser) {
            openedBrowser = true;
            void vscode.env.openExternal(
              vscode.Uri.parse(`http://localhost:${port}`)
            );
          }
        }

        if (isSpringStartedLine(line)) {
          const prev = this.states.get(config.id);
          if (prev && prev.status === 'starting') {
            this.states.set(config.id, {
              ...prev,
              status: mode === 'debug' ? 'debugging' : 'running',
            });
            this.onDidChangeStateEmitter.fire();
          }
        }

        if (mode === 'debug' && jdwpPort && !attachedJdwp && isJdwpListeningLine(line)) {
          attachedJdwp = true;
          const hasJavaDebugger = Boolean(
            vscode.extensions.getExtension('vscjava.vscode-java-debug')
          );
          if (hasJavaDebugger) {
            const folder = vscode.workspace.getWorkspaceFolder(
              vscode.Uri.file(config.moduleDir)
            );
            const attachCfg = {
              ...buildJdwpAttachDebugConfiguration(
                config.name,
                jdwpPort,
                config.projectName
              ),
              __eclipseRunnerId: config.id,
            };
            void vscode.debug.startDebugging(
              folder,
              attachCfg as vscode.DebugConfiguration
            );
          } else {
            term.writeLine(
              `\x1b[33m[Boot Runner] JDWP debugger ready on localhost:${jdwpPort} (install Java Debugger to auto-attach).\x1b[0m`
            );
          }
        }
      }
    };

    child.stdout?.on('data', handleChunk);
    child.stderr?.on('data', handleChunk);

    child.on('error', (err) => {
      term.writeLine(`\r\n\x1b[31m[Boot Runner] Failed to start: ${err.message}\x1b[0m`);
      this.executions.delete(config.id);
      this.states.set(config.id, {
        id: config.id,
        status: 'stopped',
        lastExitCode: -1,
      });
      this.onDidChangeStateEmitter.fire();
    });

    child.on('exit', (code) => {
      term.writeLine(
        `\r\n\x1b[90m[Boot Runner] Process exited with code ${code ?? 'null'}.\x1b[0m`
      );
      const currentExec = this.executions.get(config.id);
      if (currentExec?.child === child) {
        this.executions.delete(config.id);
        this.states.set(config.id, {
          id: config.id,
          status: 'stopped',
          lastExitCode: code,
        });
        this.onDidChangeStateEmitter.fire();
      }
    });
  }

  public dispose(): void {
    void this.stopAll();
    for (const d of this.disposables) {
      d.dispose();
    }
    for (const term of this.terminals.values()) {
      term.terminal.dispose();
    }
    this.terminals.clear();
    this.onDidChangeStateEmitter.dispose();
  }
}
