/**
 * Skill catalog, execution, detail, and installation from disk or the registry.
 *
 * One entry per `WebviewToExtensionMessage` type in this domain; the provider
 * assembles every module into one total map (see ./types.ts).
 */
import * as vscode from 'vscode';
import { capSkillContent, readSkillBudget } from '../../shared/skillBudget';
import { extractSkillArchive, findSkillMd, findSkillJson, collectFiles, cleanupTempDir } from '../../shared/extractSkillArchive';
import { logger } from '../../services/logger';
import { parseSkillMd, skillFromParsedMd, slugify } from '../../shared/parseSkillMd';
import { defineHandlers, type HostContext } from './types';

export function skillHandlers(host: HostContext) {
  return defineHandlers({
    getSkillCatalog: async _message => {
      host.postMessage({
        type: 'skillCatalog',
        skills: host.services.skills.getAllSkills(),
      });
    },
    installSkill: async message => {
      const installResult = host.services.skills.installSkill(message.skill);
      host.postMessage({
        type: 'skillInstalled',
        skillId: message.skillId,
        success: installResult,
      });
      return;
    },
    uninstallSkill: async message => {
      const uninstallResult = host.services.skills.uninstallSkill(message.skillId);
      host.postMessage({
        type: 'skillUninstalled',
        skillId: message.skillId,
        success: uninstallResult,
      });
      return;
    },
    enableSkill: async message => {
      host.services.skills.enableSkill(message.skillId);
      host.postMessage({
        type: 'skillEnabled',
        skillId: message.skillId,
        enabled: true,
      });
    },
    disableSkill: async message => {
      host.services.skills.disableSkill(message.skillId);
      host.postMessage({
        type: 'skillEnabled',
        skillId: message.skillId,
        enabled: false,
      });
    },
    executeSkill: async message => {
      // Inject the skill's prompt as a user message into the chat
      const skill = host.services.skills.getSkill(message.request.skillId);
      if (skill && skill.enabled) {
        const rawPrompt = skill.prompt || skill.knowledge || '';
        const skillCap = capSkillContent(rawPrompt, { maxChars: readSkillBudget(), skillName: skill.name });
        const prompt = skillCap.content;
        if (prompt) {
          // Build the content with skill context
          const skillContent = `[Skill: ${skill.name}]\n\n${prompt}`;
          await host.handleUserMessage(skillContent);
        } else {
          host.postMessage({
            type: 'error',
            message: `Skill "${skill.name}" has no prompt or knowledge content to execute.`,
          });
        }
      } else if (skill && !skill.enabled) {
        host.postMessage({
          type: 'error',
          message: `Skill "${skill.name}" is disabled. Enable it first.`,
        });
      } else {
        host.postMessage({
          type: 'error',
          message: `Skill "${message.request.skillId}" not found.`,
        });
      }
      return;
    },
    getSkillDetail: async message => {
      const skill = host.services.skills.getSkill(message.skillId);
      host.postMessage({
        type: 'skillDetail',
        skill: skill || null,
      });
      return;
    },
    importSkillFromDisk: async _message => {
      // Open file picker for .json, .md, .tar.gz, .tgz, .zip skill files
      const uris = await vscode.window.showOpenDialog({
        canSelectFiles: true,
        canSelectFolders: false,
        canSelectMany: false,
        filters: {
          'Skill Files': ['json', 'md', 'tar.gz', 'tgz', 'zip'],
          'JSON Skills': ['json'],
          'SKILL.md': ['md'],
          'Skill Archives': ['tar.gz', 'tgz', 'zip'],
        },
        title: 'Import Skill',
      });
      if (!uris || uris.length === 0) {
        host.postMessage({ type: 'skillImportResult', success: false, error: 'No file selected' });
        return;
      }

      const filePath = uris[0].fsPath;
      const ext = filePath.toLowerCase();

      try {
        let importedSkill: any = null;

        if (ext.endsWith('.json')) {
          // ── JSON skill file ─────────────────────────────
          const raw = await vscode.workspace.fs.readFile(uris[0]);
          const text = Buffer.from(raw).toString('utf-8');
          const parsed = JSON.parse(text);
          if (!parsed.id || !parsed.name || !parsed.description) {
            host.postMessage({
              type: 'skillImportResult',
              success: false,
              error: 'Invalid skill file: missing required fields (id, name, description)',
            });
            return;
          }
          importedSkill = {
            id: parsed.id,
            name: parsed.name,
            description: parsed.description,
            version: parsed.version || '1.0.0',
            author: parsed.author || 'Custom',
            category: parsed.category || 'custom',
            tags: parsed.tags || [],
            icon: parsed.icon || '🧩',
            prompt: parsed.prompt,
            toolChain: parsed.toolChain,
            knowledge: parsed.knowledge,
            installed: true,
            enabled: true,
            builtin: false,
            source: 'local' as const,
            config: parsed.config,
          };

        } else if (ext.endsWith('.md')) {
          // ── SKILL.md file ───────────────────────────────
          const raw = await vscode.workspace.fs.readFile(uris[0]);
          const text = Buffer.from(raw).toString('utf-8');
          const parsed = parseSkillMd(text);
          const partial = skillFromParsedMd(parsed);
          importedSkill = {
            ...partial,
            installed: true,
            enabled: true,
            builtin: false,
            source: 'local' as const,
          };

        } else if (ext.endsWith('.tar.gz') || ext.endsWith('.tgz') || ext.endsWith('.zip')) {
          // ── Archive (.tar.gz / .tgz / .zip) ─────────────
          const { dir } = await extractSkillArchive(filePath);
          let extractedSkill: any = null;

          // Try SKILL.md first, then .json
          const skillMdPath = findSkillMd(dir);
          if (skillMdPath) {
            const raw = await vscode.workspace.fs.readFile(vscode.Uri.file(skillMdPath));
            const text = Buffer.from(raw).toString('utf-8');
            const parsed = parseSkillMd(text);
            const partial = skillFromParsedMd(parsed);
            extractedSkill = {
              ...partial,
              installed: true,
              enabled: true,
              builtin: false,
              source: 'local' as const,
            };
          } else {
            const jsonPath = findSkillJson(dir);
            if (jsonPath) {
              const raw = await vscode.workspace.fs.readFile(vscode.Uri.file(jsonPath));
              const text = Buffer.from(raw).toString('utf-8');
              const parsed = JSON.parse(text);
              extractedSkill = {
                id: parsed.id || slugify(parsed.name || 'imported'),
                name: parsed.name || 'Imported Skill',
                description: parsed.description || 'No description',
                version: parsed.version || '1.0.0',
                author: parsed.author || 'Custom',
                category: parsed.category || 'custom',
                tags: parsed.tags || [],
                icon: parsed.icon || '🧩',
                prompt: parsed.prompt,
                toolChain: parsed.toolChain,
                knowledge: parsed.knowledge,
                installed: true,
                enabled: true,
                builtin: false,
                source: 'local' as const,
                config: parsed.config,
              };
            }
          }

          // Collect included files for reference
          const files = collectFiles(dir);
          if (extractedSkill && files.length > 0) {
            extractedSkill._archiveFiles = files;
            extractedSkill._archiveDir = dir;
          } else {
            cleanupTempDir(dir);
          }

          importedSkill = extractedSkill;

        } else {
          host.postMessage({
            type: 'skillImportResult',
            success: false,
            error: `Unsupported file type: ${ext}. Use .json, .md, .tar.gz, .tgz, or .zip`,
          });
          return;
        }

        if (!importedSkill) {
          host.postMessage({
            type: 'skillImportResult',
            success: false,
            error: 'Could not find a valid skill definition in the file or archive',
          });
          return;
        }

        const ok = host.services.skills.installSkill(importedSkill);
        if (ok) {
          host.postMessage({ type: 'skillImportResult', success: true, skill: importedSkill });
          // Refresh the catalog
          host.postMessage({
            type: 'skillCatalog',
            skills: host.services.skills.getAllSkills(),
          });
        } else {
          host.postMessage({
            type: 'skillImportResult',
            success: false,
            error: `Skill "${importedSkill.id}" already exists`,
          });
        }
      } catch (err: any) {
        host.postMessage({
          type: 'skillImportResult',
          success: false,
          error: `Failed to import: ${err.message || String(err)}`,
        });
      }
      return;
    },
    getRegistrySkills: async _message => {
      try {
        const results =
          await host.services.skillRegistry.fetchAllRegistries();
        const registrySkills =
          await host.services.skillRegistry.entriesToSkills(results);
        // Mark already-installed ones
        const installedIds = new Set(
          host.services.skills.getAllSkills().map((s) => s.id),
        );
        const skills = registrySkills.map((s) => ({
          ...s,
          installed: installedIds.has(s.id),
          enabled: installedIds.has(s.id),
        }));
        host.postMessage({ type: 'registrySkills', skills });
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        logger.warn(`ChatViewProvider: getRegistrySkills failed: ${msg}`);
        host.postMessage({ type: 'registrySkills', skills: [] });
      }
      return;
    },
    installRegistrySkill: async message => {
      try {
        const entry = message.entry;
        const sources = host.services.skillRegistry.getRegistryUrls();
        const sourceLabel = sources[0]?.label || 'Registry';
        const skill = await host.services.skillRegistry.downloadSkill(
          entry,
          sourceLabel,
        );
        if (!skill) {
          host.postMessage({
            type: 'registryInstallResult',
            success: false,
            error: 'Failed to download skill from registry',
          });
          return;
        }
        skill.installed = true;
        skill.enabled = true;
        const ok = host.services.skills.installSkill(skill);
        if (ok) {
          host.postMessage({
            type: 'registryInstallResult',
            success: true,
            skill,
          });
          // Refresh the catalog
          host.postMessage({
            type: 'skillCatalog',
            skills: host.services.skills.getAllSkills(),
          });
        } else {
          host.postMessage({
            type: 'registryInstallResult',
            success: false,
            error: `Skill "${skill.id}" already exists`,
          });
        }
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        host.postMessage({
          type: 'registryInstallResult',
          success: false,
          error: msg,
        });
      }
      return;
    },
  });
}
