/**
 * Project scaffolding, dependency checks and document exports.
 *
 * One entry per `WebviewToExtensionMessage` type in this domain; the provider
 * assembles every module into one total map (see ./types.ts).
 */
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { getSettings, getActiveOrg } from '../../config/settings';
import { checkProjectDependencies, runAutoInstalls, autoInstallWarnings } from '../projectDependencyProbe';
import { collectDocumentationExport } from '../documentation/exportDocumentation';
import { logger } from '../../services/logger';
import { planForTemplate } from '../../shared/projectDependencies';
import { promptAndSaveBinary } from '../saveBinary';
import { promptAndSaveSvg } from '../svgExport';
import { defineHandlers, type HostContext } from './types';

export function projectHandlers(host: HostContext) {
  return defineHandlers({
    saveBinary: async message => {
      await promptAndSaveBinary(message.request);
    },
    exportDocumentation: async message => {
      // Gathers disk-side sources only; rendering stays in the webview.
      const payload = await collectDocumentationExport(message.request);
      host.postMessage({
        type: 'documentationExportPayload',
        requestId: message.requestId,
        payload,
      });
      return;
    },
    saveSvg: async message => {
      await promptAndSaveSvg(message.content, message.defaultName);
    },
    dependencyCheck: async message => {
      // Wizard "Dependencies" step: probe host machine for the toolchain the
      // selected template needs. Never throws — a broken probe rides the
      // report's `error` field so the wizard degrades to a soft warning.
      logger.info('ChatViewProvider: dependencyCheck received');
      const report = await checkProjectDependencies(
        message.templateId,
        message.templateOptions ?? {},
        { gitInit: message.gitInit !== false },
      );
      host.postMessage({ type: 'dependencyCheckResult', requestId: message.requestId, report });
      return;
    },
    projectWizardCreate: async message => {
      logger.info('ChatViewProvider: projectWizardCreate received');
      const request = message.request;
      // The webview sends targetPath:'' ("host will resolve") — resolve it
      // to the open workspace folder (blank dirs included), or ask the
      // user to pick a folder when none is open.
      let targetPath =
        (request.targetPath || '').trim() ||
        vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ||
        '';
      if (!targetPath) {
        const picked = await vscode.window.showOpenDialog({
          canSelectFolders: true,
          canSelectFiles: false,
          canSelectMany: false,
          openLabel: 'Create project here',
          title: 'Select the folder where the new project will be created',
        });
        targetPath = picked?.[0]?.fsPath || '';
      }
      if (!targetPath) {
        host.postMessage({
          type: 'projectWizardCreated',
          success: false,
          path: '',
          error: 'No target folder selected — project not created.',
        });
        return;
      }
      const projectResult = await host.services.projectCreation.createProject({ ...request, targetPath });
      // Dependencies, autonomous half: the wizard already probed the
      // machine, so when the user left "install project dependencies"
      // ticked the host runs the template's package install itself
      // (npm/pip/composer/…). A failure becomes a warning, never a
      // creation failure — the scaffold is already on disk.
      if (projectResult.success && request.installDependencies) {
        if (!projectResult.warnings) projectResult.warnings = [];
        const projectWarnings: string[] = projectResult.warnings;
        try {
          const plan = planForTemplate(request.templateId, request.templateOptions as any, {
            gitInit: request.gitInit,
          });
          const outcomes = await runAutoInstalls(projectResult.path, plan.autoInstall, {
            fileExists: (rel: string) => fs.existsSync(path.join(projectResult.path, rel)),
          });
          projectWarnings.push(...autoInstallWarnings(outcomes));
        } catch (err) {
          projectWarnings.push(
            `Dependency install skipped: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
      // ADO integration: create a work item for the scaffolded project.
      // Non-fatal — the project is already on disk; failures become a note.
      let adoNote = '';
      if (projectResult.success && request.adoIntegration) {
        try {
          const active = getActiveOrg(host._context, getSettings());
          if (active.name && active.project && active.pat) {
            const wi = await host.services.ado.createWorkItem(
              active.project,
              request.adoWorkItemType || 'Task',
              {
                title: `Scaffold project: ${request.projectName}`,
                description: request.projectDescription || undefined,
                areaPath: request.adoAreaPath || undefined,
              }
            );
            adoNote = ` · work item #${wi.id} created`;
          } else {
            adoNote = ' · ADO integration skipped (no organization/PAT configured)';
          }
        } catch (err) {
          adoNote = ` · ADO integration failed: ${err instanceof Error ? err.message : String(err)}`;
        }
      }
      host.postMessage({
        type: 'projectWizardCreated',
        success: projectResult.success,
        path: projectResult.path,
        error: projectResult.error,
        warnings: projectResult.warnings,
        templateId: request.templateId,
        projectName: request.projectName,
        documents: projectResult.documents,
        postCreateSteps: projectResult.postCreateSteps,
      });
      if (projectResult.success && projectResult.warnings?.length) {
        // Post-create steps (Flutter's native runners) get their own
        // wizard step; the remaining notes (KRiSA coercions, skipped
        // arming) still ride a toast so they survive the wizard closing.
        void vscode.window.showWarningMessage(
          `ADO Code: documentation project created with ${projectResult.warnings.length} note(s) — ${projectResult.warnings
            .slice(0, 3)
            .join(' · ')}`
        );
      }
      if (projectResult.success) {
        vscode.window.showInformationMessage(
          `ADO Code: project "${request.projectName}" created at ${projectResult.path}${adoNote}`
        );
        // A freshly scaffolded monorepo should offer `/new-service` right
        // away; the gate lives in the config the webview already holds.
        host.postConfig();
      }
      return;
    },
  });
}
