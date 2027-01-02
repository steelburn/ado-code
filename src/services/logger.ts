import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';

export enum LogLevel {
  Info = 'INFO',
  Warn = 'WARN',
  Error = 'ERROR',
  Debug = 'DEBUG',
}

class Logger {
  private channel?: vscode.OutputChannel;
  /** Optional file mirror, enabled by setting ADO_CODE_LOG_FILE. The output
   *  channel only lives in the renderer, so this is the only way to capture
   *  activation and startup-timing lines from an automated run. */
  private fileSink?: string;
  /** Startup-timing mirror, always on. The output channel can only be read
   *  inside the running window, so a plain window reload would leave nothing to
   *  compare against — this file keeps the last sessions' milestones. */
  private perfSink?: string;
  private static readonly PERF_KEEP = 60;

  activate(context: vscode.ExtensionContext): void {
    this.channel = vscode.window.createOutputChannel('ADO Code');
    context.subscriptions.push(this.channel);
    const sink = process.env.ADO_CODE_LOG_FILE;
    if (sink) this.fileSink = sink;
    this.enablePerfSink(context);
    this.perf('Extension activated');
  }

  /** Open the startup-perf mirror under globalStorage, rotating it so the
   *  previous session's tail survives a reload for a before/after compare. */
  private enablePerfSink(context: vscode.ExtensionContext): void {
    try {
      const dir = context.globalStorageUri.fsPath;
      fs.mkdirSync(dir, { recursive: true });
      const sink = path.join(dir, 'startup-perf.log');
      if (fs.existsSync(sink)) {
        const lines = fs.readFileSync(sink, 'utf8').split('\n').filter(l => l.trim().length > 0);
        if (lines.length > Logger.PERF_KEEP) {
          fs.writeFileSync(sink, lines.slice(-Logger.PERF_KEEP).join('\n') + '\n');
        }
      }
      fs.appendFileSync(sink, `--- session ${new Date().toISOString()} ---\n`);
      this.perfSink = sink;
    } catch { /* diagnostics must never break activation */ }
  }

  private log(level: LogLevel, message: string, data?: unknown): void {
    if (!this.channel) return;
    const timestamp = new Date().toISOString();
    const prefix = `[${timestamp}] [${level}]`;
    this.channel.appendLine(`${prefix} ${message}`);
    const json = data === undefined
      ? undefined
      : (typeof data === 'string' ? data : JSON.stringify(data, null, 2));
    if (json !== undefined) this.channel.appendLine(json);
    if (this.fileSink) {
      // Diagnostics must never break the extension.
      try {
        fs.appendFileSync(this.fileSink, `${prefix} ${message}${json === undefined ? '' : ' ' + json}\n`);
      } catch { /* ignore */ }
    }
  }

  info(message: string, data?: unknown): void { this.log(LogLevel.Info, message, data); }
  warn(message: string, data?: unknown): void { this.log(LogLevel.Warn, message, data); }
  error(message: string, data?: unknown): void { this.log(LogLevel.Error, message, data); }

  /**
   * Log a startup milestone with the offset since this extension host process
   * started (Node's performance.now() origin) — the timeline a window reload is
   * actually measured on. Mirrored to the startup-perf file.
   */
  perf(message: string, data?: unknown): void {
    const line = `[+${performance.now().toFixed(0)}ms] ${message}`;
    this.log(LogLevel.Info, line, data);
    if (!this.perfSink) return;
    try {
      const json = data === undefined
        ? ''
        : ' ' + (typeof data === 'string' ? data : JSON.stringify(data));
      fs.appendFileSync(this.perfSink, `${new Date().toISOString()} ${line}${json}\n`);
    } catch { /* ignore */ }
  }
  debug(message: string, data?: unknown): void { this.log(LogLevel.Debug, message, data); }

  getChannel(): vscode.OutputChannel | undefined { return this.channel; }
}

export const logger = new Logger();
